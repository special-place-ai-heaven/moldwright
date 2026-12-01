import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-codex-bridge-sql-'))

const { afterAll, beforeAll, describe, expect, it } = await import('vitest')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
const { createLocalMcpServer } = await import('ai-sdk-provider-codex-cli')
const { codexMcpConfig } = await import('./providers.js')
const { BRIDGE_SERVER_NAME } = await import('./types.js')
const { dbTools } = await import('../tools/builtin/db.js')
const { sharedDbTools } = await import('../tools/builtin/shared-db.js')
const { getAgentDb } = await import('../db/agentDb.js')
type RunContext = Parameters<typeof dbTools>[0]

const scratch = mkdtempSync(resolve(tmpdir(), 'rerun-codex-bridge-sql-files-'))
const AGENT = 'bridged'
const UNAUTHORIZED = 401

type LocalServer = Awaited<ReturnType<typeof createLocalMcpServer>>
type BridgeServer = { name: string; tools: Parameters<typeof createLocalMcpServer>[0]['tools'] }

let local: LocalServer
let client: InstanceType<typeof Client>

async function call(name: string, args: Record<string, unknown>): Promise<string> {
    const result = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[] }
    return result.content.map(part => part.text ?? '').join('')
}

async function engineRows(sql: string): Promise<Record<string, unknown>[]> {
    return (await (await getAgentDb(AGENT)).execute(sql)).rows.map(r => ({ ...r }))
}

beforeAll(async () => {
    const ctx = { agent: { id: AGENT, config: { name: AGENT } } } as unknown as RunContext
    const bridge = codexMcpConfig({ ...dbTools(ctx), ...sharedDbTools(ctx) })[BRIDGE_SERVER_NAME] as unknown as BridgeServer
    local = await createLocalMcpServer({ name: bridge.name, tools: bridge.tools })
    client = new Client({ name: 'sandboxed-script', version: '1.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(local.config.url), { requestInit: { headers: { authorization: `Bearer ${local.config.bearerToken}` } } }))
    const engine = await getAgentDb(AGENT)
    await engine.execute('CREATE TABLE IF NOT EXISTS _rerun_views (v TEXT)')
    await engine.execute("INSERT INTO _rerun_views VALUES ('orig')")
})

afterAll(async () => {
    await client?.close()
    await local?.stop()
})

describe('tool SQL reached through the tool bridge', () => {
    it('tool SQL reached through the tool bridge gets the same refusals', async () => {
        const target = resolve(scratch, 'written.txt')
        expect(await call('db_execute', { sql: `SELECT writefile('${target}', 'x')` })).toMatch(/^Execution failed: /)
        expect(await call('db_execute', { sql: `SELECT 1 AS [a'b], writefile('${target}', 'x'), 'c' AS [d'e]` })).toMatch(/^Execution failed: /)
        expect(await call('db_query', { sql: `SELECT 1 AS [a'b], writefile('${target}', 'x'), 'c' AS [d'e]` })).toMatch(/^Query failed: /)
        expect(existsSync(target)).toBe(false)

        expect(await call('db_query', { sql: "SELECT * FROM '_rerun_views'" })).toMatch(/^Query failed: /)
        expect(await call('db_execute', { sql: "UPDATE '_rerun_views' SET v = 'tampered'" })).toMatch(/^Execution failed: /)
        expect(await engineRows('SELECT v FROM _rerun_views')).toEqual([{ v: 'orig' }])

        const attached = resolve(scratch, 'attached.db')
        expect(await call('db_execute', { sql: `ATTACH DATABASE '${attached}' AS other` })).toMatch(/^Execution failed: /)
        expect(existsSync(attached)).toBe(false)
        expect(await call('db_execute', { sql: 'PRAGMA journal_mode = DELETE' })).toMatch(/^Execution failed: /)
        expect(await call('db_query', { sql: 'SELECT * FROM pragma_database_list' })).toMatch(/^Query failed: /)

        expect(await call('db_execute', { sql: 'CREATE TABLE watched (x)' })).toMatch(/^OK/)
        expect(await call('db_execute', { sql: "CREATE TRIGGER watched_delete AFTER DELETE ON watched BEGIN UPDATE _rerun_views SET v = 'tampered'; END" })).toMatch(/^Execution failed: /)
        expect(await engineRows("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'")).toEqual([{ n: 0 }])

        expect(await call('shared_db_execute', { sql: `SELECT writefile('${target}', 'x')` })).toMatch(/^Execution failed: /)
        expect(await call('shared_db_query', { sql: `SELECT 1 AS [a'b], writefile('${target}', 'x'), 'c' AS [d'e]` })).toMatch(/^Query failed: /)
        expect(existsSync(target)).toBe(false)
    })

    it('query tools reached through the tool bridge cannot write', async () => {
        await call('db_execute', { sql: 'CREATE TABLE notes (body TEXT)' })
        expect(await call('db_query', { sql: "WITH x AS (SELECT 1) INSERT INTO notes VALUES ('written')" })).toMatch(/^Query failed: /)
        expect(await engineRows('SELECT count(*) AS n FROM notes')).toEqual([{ n: 0 }])
    })

    it('a request without the bridge token is rejected', async () => {
        const response = await fetch(local.config.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'db_execute', arguments: { sql: 'CREATE TABLE unauthorised (x)' } } }),
        })
        expect(response.status).toBe(UNAUTHORIZED)
        expect(await engineRows("SELECT count(*) AS n FROM sqlite_master WHERE name = 'unauthorised'")).toEqual([{ n: 0 }])
    })
})

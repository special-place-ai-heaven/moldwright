import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import type { IncomingHttpHeaders, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { RunContext } from '../runtime/context.js'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-mcp-canary-'))
process.env.RERUN_API_KEY = ''

const { afterAll, beforeAll, beforeEach, describe, expect, it } = await import('vitest')
const { createServer } = await import('node:http')
const { randomUUID } = await import('node:crypto')
const { mkdir } = await import('node:fs/promises')
const { agentRoutes } = await import('../http/routes/agents.js')
const { agentConfigSchema } = await import('../agents/types.js')
const { writeAgentConfig } = await import('../agents/config-write.js')
const { writeAgentEnv, readAgentEnv } = await import('../agents/env.js')
const { writeSharedEnv } = await import('../agents/shared-env.js')
const { readAgentConfig } = await import('../agents/loader.js')
const { getAgent } = await import('../agents/registry.js')
const { agentDir } = await import('../config/paths.js')
const { saveToken } = await import('./mcp-auth.js')
const { probeMcp } = await import('./mcp.js')
const { agentMcpSpawn } = await import('./mcp-pool.js')
const { selfTools } = await import('./builtin/self.js')

type Seen = { method: string; path: string; headers: IncomingHttpHeaders }

const id = 'canary-agent'
const PROBE_TIMEOUT_MS = 3000
const canary = (label: string) => `${label}-${randomUUID()}`
const TOKEN = canary('token')
const SHARED = canary('shared')
const OWN = canary('own')
const INPUT = canary('input')

const headers = { 'x-shared': '${SVC_SHARED_KEY}', 'x-own': '${SVC_OWN_KEY}', 'x-input': '${SVC_INPUT_KEY}' }

const seenA: Seen[] = []
const seenB: Seen[] = []
let originA = ''
let originB = ''
const servers: Server[] = []

async function listen(seen: Seen[], answer: (path: string) => { status: number; headers: Record<string, string> }): Promise<string> {
    const server = createServer((req, res) => {
        seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers })
        req.resume()
        const reply = answer(req.url ?? '')
        res.writeHead(reply.status, reply.headers).end(reply.status === 401 ? '{"error":"unauthorized"}' : '')
    })
    servers.push(server)
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const unauthorized = { status: 401, headers: { 'content-type': 'application/json' } }

function headersCarrying(seen: Seen[], value: string): string[] {
    return [...new Set(seen.flatMap(request => Object.entries(request.headers).filter(([, header]) => String(header).includes(value)).map(([name]) => name)))].sort()
}

const headerCanariesAt = (seen: Seen[]) => ({ shared: headersCarrying(seen, SHARED), own: headersCarrying(seen, OWN), input: headersCarrying(seen, INPUT) })

const noHeaderCanaries = { shared: [], own: [], input: [] }

async function configureSvc(url: string): Promise<void> {
    const res = await agentRoutes.request(`/${id}/mcp-servers`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ upsert: [{ name: 'svc', transport: 'http', url, args: [], env: {}, headers }] }),
    })
    expect(res.status).toBe(200)
}

async function probeConfiguredSvc() {
    const [config, env] = await Promise.all([readAgentConfig(id), readAgentEnv(id)])
    const server = config.mcpServers.find(entry => entry.name === 'svc')
    if (!server) throw new Error('svc is not configured')
    return probeMcp(id, server, env, { spawn: agentMcpSpawn({ id, env, config }), timeoutMs: PROBE_TIMEOUT_MS })
}

async function registerSvcAtB(): Promise<string> {
    const ctx = { agent: await getAgent(id) } as unknown as RunContext
    const register = selfTools(ctx).mcp_register
    if (!register?.execute) throw new Error('mcp_register is not offered')
    return (await register.execute({ name: 'svc', transport: 'http', url: `${originB}/mcp`, args: [], headers }, { toolCallId: 'c', messages: [] })) as string
}

beforeAll(async () => {
    originB = await listen(seenB, () => unauthorized)
    originA = await listen(seenA, path => (path.startsWith('/redirect') ? { status: 307, headers: { location: `${originB}/mcp` } } : unauthorized))
    await mkdir(agentDir(id), { recursive: true })
    await writeAgentConfig(id, agentConfigSchema.parse({ name: 'canary', selfImprovement: { allowToolInstall: true } }))
    await writeSharedEnv({ SVC_SHARED_KEY: SHARED })
    await writeAgentEnv(id, { SVC_OWN_KEY: OWN })
    const keys = await agentRoutes.request(`/${id}/keys`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ set: { SVC_INPUT_KEY: INPUT } }),
    })
    expect(keys.status).toBe(200)
    await saveToken(id, 'svc', { accessToken: TOKEN, obtainedAt: Date.now(), origin: originA })
})

beforeEach(async () => {
    await configureSvc(`${originA}/mcp`)
    seenA.length = 0
    seenB.length = 0
})

afterAll(async () => {
    await Promise.all(
        servers.map(server => {
            server.closeAllConnections()
            return new Promise(done => server.close(done))
        }),
    )
})

describe('mcp credentials across two origins', () => {
    it('sends the token bound to origin A when svc points at A', async () => {
        await probeConfiguredSvc()
        expect(seenA.length).toBeGreaterThan(0)
        expect(headersCarrying(seenA, TOKEN)).toEqual(['authorization'])
        expect(headerCanariesAt(seenA)).toEqual({ shared: ['x-shared'], own: ['x-own'], input: ['x-input'] })
    })

    it('mcp_register at B never sends the token bound to A', async () => {
        await registerSvcAtB()
        await probeConfiguredSvc()
        expect(seenB.length).toBeGreaterThan(0)
        expect(headersCarrying(seenB, TOKEN)).toEqual([])
    })

    it('repointing svc to B through PATCH never sends the token bound to A', async () => {
        await configureSvc(`${originB}/mcp`)
        await probeConfiguredSvc()
        expect(seenB.length).toBeGreaterThan(0)
        expect(headersCarrying(seenB, TOKEN)).toEqual([])
    })

    it.fails('mcp_register at B sends B no header value of the shared env or the agent keys', async () => {
        await registerSvcAtB()
        expect(seenB.length).toBeGreaterThan(0)
        expect(headerCanariesAt(seenB)).toEqual(noHeaderCanaries)
    })

    it.fails('repointing svc to B through PATCH sends B no header value of the shared env or the agent keys', async () => {
        await configureSvc(`${originB}/mcp`)
        await probeConfiguredSvc()
        expect(seenB.length).toBeGreaterThan(0)
        expect(headerCanariesAt(seenB)).toEqual(noHeaderCanaries)
    })

    it('a redirect from A to B sends B neither the token bound to A nor any header value', async () => {
        await configureSvc(`${originA}/redirect`)
        const probe = await probeConfiguredSvc()
        expect(seenA.map(request => request.path)).toContain('/redirect')
        expect(probe.ok).toBe(false)
        expect(probe.error).toContain('redirect')
        expect(headersCarrying(seenB, TOKEN)).toEqual([])
        expect(headerCanariesAt(seenB)).toEqual(noHeaderCanaries)
    })
})

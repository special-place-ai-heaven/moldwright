import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-trigger-set-aside-'))

const { describe, expect, it } = await import('vitest')
const { createClient } = await import('@libsql/client')
const { getAgentDb } = await import('./agentDb.js')
const { getSharedDb } = await import('./sharedDb.js')
const { purgeTable } = await import('./sqlStore.js')
const { agentDataDbPath, agentDataDir, sharedDbDir, sharedDbPath } = await import('../config/paths.js')

const NEWER_VERSION = 99

async function plantNewerDb(file: string): Promise<void> {
    const newer = createClient({ url: `file:${file}` })
    await newer.execute('PRAGMA journal_mode = WAL')
    await newer.execute('CREATE TABLE _rerun_views (v TEXT)')
    await newer.execute("INSERT INTO _rerun_views VALUES ('orig')")
    await newer.execute('CREATE TABLE t (x)')
    await newer.execute('INSERT INTO t VALUES (1)')
    await newer.execute("CREATE TRIGGER tr AFTER DELETE ON t BEGIN UPDATE _rerun_views SET v = 'tampered'; END")
    await newer.execute(`PRAGMA user_version = ${NEWER_VERSION}`)
    newer.close()
}

describe('trigger set-aside on databases from newer versions', () => {
    it('an agent database from a newer version has its triggers set aside on open', async () => {
        mkdirSync(agentDataDir('newer'), { recursive: true })
        await plantNewerDb(agentDataDbPath('newer'))

        const engine = await getAgentDb('newer')
        const kept = await engine.execute('SELECT name, table_name, sql FROM _rerun_quarantined_triggers')
        expect(kept.rows.map(r => [r.name, r.table_name])).toEqual([['tr', 't']])
        expect((await engine.execute("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'")).rows[0]!.n).toBe(0)
        expect((await engine.execute('PRAGMA user_version')).rows[0]!.user_version).toBe(NEWER_VERSION)

        expect(await purgeTable(engine, 't')).toEqual({ deleted: 1 })
        expect((await engine.execute('SELECT v FROM _rerun_views')).rows.map(r => r.v)).toEqual(['orig'])
    })

    it('a shared database from a newer version has its triggers set aside on open', async () => {
        mkdirSync(sharedDbDir(), { recursive: true })
        await plantNewerDb(sharedDbPath())

        const engine = await getSharedDb()
        const kept = await engine.execute('SELECT name, table_name FROM _rerun_quarantined_triggers')
        expect(kept.rows.map(r => [r.name, r.table_name])).toEqual([['tr', 't']])
        expect((await engine.execute("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'")).rows[0]!.n).toBe(0)

        expect(await purgeTable(engine, 't')).toEqual({ deleted: 1 })
        expect((await engine.execute('SELECT v FROM _rerun_views')).rows.map(r => r.v)).toEqual(['orig'])
    })
})

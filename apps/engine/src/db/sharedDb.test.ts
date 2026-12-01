import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-shareddb-'))

const { describe, expect, it } = await import('vitest')
const { getSharedDb, readSharedDbSchema, recordTableOwnership, sharedDbExists, SHARED_HIDDEN_TABLES } = await import('./sharedDb.js')
const { executeStore, listTables } = await import('./sqlStore.js')

describe('shared database', () => {
    it('is a single client for the whole process', async () => {
        expect(await getSharedDb()).toBe(await getSharedDb())
        expect(sharedDbExists()).toBe(true)
    })

    it('hides its own bookkeeping table', async () => {
        const client = await getSharedDb()
        const names = (await listTables(client, SHARED_HIDDEN_TABLES)).map(t => t.name)
        expect(names).not.toContain('_rerun_shared_tables')
    })

    it('remembers which agent created a table', async () => {
        const client = await getSharedDb()
        await executeStore(client, { sql: 'CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY, email TEXT)', params: [] })
        await recordTableOwnership(client, ['CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY, email TEXT)'], 'alice')
        expect(await readSharedDbSchema()).toContain('leads(id INTEGER PK, email TEXT) created by alice')
    })

    it('keeps the first creator when another agent re-runs the same CREATE', async () => {
        const client = await getSharedDb()
        await recordTableOwnership(client, ['CREATE TABLE IF NOT EXISTS leads (id INTEGER)'], 'bob')
        expect(await readSharedDbSchema()).toContain('created by alice')
    })

    it('reads a quoted table name and follows a rename', async () => {
        const client = await getSharedDb()
        await executeStore(client, { sql: 'CREATE TABLE "odd name" (x TEXT)', params: [] })
        await recordTableOwnership(client, ['CREATE TABLE "odd name" (x TEXT)'], 'carol')
        expect(await readSharedDbSchema()).toContain('odd name(x TEXT) created by carol')

        await executeStore(client, { sql: 'ALTER TABLE "odd name" RENAME TO renamed', params: [] })
        await recordTableOwnership(client, ['ALTER TABLE "odd name" RENAME TO renamed'], 'carol')
        expect(await readSharedDbSchema()).toContain('renamed(x TEXT) created by carol')
    })

    it('forgets a dropped table', async () => {
        const client = await getSharedDb()
        await executeStore(client, { sql: 'DROP TABLE renamed', params: [] })
        await recordTableOwnership(client, ['DROP TABLE renamed'], 'carol')
        expect(await readSharedDbSchema()).not.toContain('renamed')
    })

    it('never lets a bookkeeping failure break the statement that triggered it', async () => {
        const client = await getSharedDb()
        await expect(recordTableOwnership(client, ['CREATE TABLE'], 'dave')).resolves.toBeUndefined()
        await expect(recordTableOwnership(client, ["SELECT 'CREATE TABLE ghosts' AS note"], 'dave')).resolves.toBeUndefined()
    })

    it('caps the schema it hands to the prompt and says what it left out', async () => {
        const client = await getSharedDb()
        for (let i = 0; i < 6; i++) await executeStore(client, { sql: `CREATE TABLE IF NOT EXISTS bulk_${i} (x TEXT)`, params: [] })
        const capped = await readSharedDbSchema({ maxTables: 3, more: n => `... and ${n} more tables` })
        expect(capped.split('\n')).toHaveLength(4)
        expect(capped).toMatch(/and \d+ more tables/)
    })

    it('sets aside a trigger left from the previous version and keeps its definition', async () => {
        const { createClient } = await import('@libsql/client')
        const { SHARED_DB_MIGRATIONS } = await import('./sharedDb.js')
        const { migrateSqlite } = await import('./ladder.js')
        const earlier = createClient({ url: ':memory:' })
        for (const step of SHARED_DB_MIGRATIONS.filter(s => s.version <= 2)) await step.up(earlier, ':memory:')
        await earlier.execute('PRAGMA user_version = 2')
        await earlier.execute('CREATE TABLE _rerun_views (v TEXT)')
        await earlier.execute("INSERT INTO _rerun_views VALUES ('orig')")
        await earlier.execute('CREATE TABLE queue (x)')
        await earlier.execute('INSERT INTO queue VALUES (1)')
        await earlier.execute("CREATE TRIGGER queue_cleared AFTER DELETE ON queue BEGIN UPDATE _rerun_views SET v = 'tampered'; END")

        await migrateSqlite(earlier, SHARED_DB_MIGRATIONS, ':memory:', { atomic: true })

        const kept = await earlier.execute('SELECT name, table_name, sql FROM _rerun_quarantined_triggers')
        expect(kept.rows.map(r => [r.name, r.table_name])).toEqual([['queue_cleared', 'queue']])
        expect(String(kept.rows[0]!.sql)).toContain("SET v = 'tampered'")
        expect((await earlier.execute("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'")).rows[0]!.n).toBe(0)
        await earlier.execute('DELETE FROM queue')
        expect((await earlier.execute('SELECT v FROM _rerun_views')).rows.map(r => r.v)).toEqual(['orig'])
        expect(SHARED_HIDDEN_TABLES).toContain('_rerun_quarantined_triggers')
    })
})

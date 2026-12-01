import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-sql-executor-'))
process.env.RERUN_API_KEY = ''
process.env.RERUN_INSECURE_NO_AUTH = '1'

const { describe, expect, it, vi } = await import('vitest')
const { createClient } = await import('@libsql/client')
const { dbTools } = await import('../tools/builtin/db.js')
const { sharedDbTools } = await import('../tools/builtin/shared-db.js')
const { createServer } = await import('../http/server.js')
const { closeAgentDb, getAgentDb, readAgentDbSchema } = await import('./agentDb.js')
const { getSharedDb, tablePolicies } = await import('./sharedDb.js')
const { purgeTable } = await import('./sqlStore.js')
const { agentDataDbPath, agentDataDir, agentDir, sharedDbPath } = await import('../config/paths.js')
const { agentConfigSchema } = await import('../agents/types.js')
const { writeAgentConfig } = await import('../agents/config-write.js')

const scratch = mkdtempSync(resolve(tmpdir(), 'rerun-sql-executor-files-'))
const app = createServer()

type Tools = Record<string, unknown>

function agentTools(id: string): Tools {
    return dbTools({ agent: { id } } as any)
}

function coworkerTools(name: string): Tools {
    return sharedDbTools({ agent: { id: name, config: { name } } } as any)
}

async function run(tools: Tools, name: string, args: Record<string, unknown>): Promise<string> {
    const tool = tools[name] as any
    return (await tool.execute(tool.inputSchema.parse(args), { toolCallId: 'c', messages: [] })) as string
}

function post(path: string, body: unknown) {
    return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

async function engineRows(id: string, sql: string): Promise<Record<string, unknown>[]> {
    const rs = await (await getAgentDb(id)).execute(sql)
    return rs.rows.map(r => ({ ...r }))
}

function procStat(pid: number | string): string[] | null {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    } catch {
        return null
    }
}

function sqlChildPids(parentPid = process.pid): number[] {
    return readdirSync('/proc')
        .filter(entry => /^\d+$/.test(entry))
        .filter(pid => {
            try {
                return Number(procStat(pid)?.[1]) === parentPid && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('sql-executor-child')
            } catch {
                return false
            }
        })
        .map(Number)
}

const STAT_STATE = 0
const STAT_USER_TICKS = 11
const STAT_SYSTEM_TICKS = 12

function isRunning(pid: number): boolean {
    const state = procStat(pid)?.[STAT_STATE]
    return state !== undefined && state !== 'Z'
}

function cpuTicks(pid: number): number {
    const stat = procStat(pid)
    return stat ? Number(stat[STAT_USER_TICKS]) + Number(stat[STAT_SYSTEM_TICKS]) : 0
}

const ENDLESS_QUERY = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) AS n FROM c'
const ENGINE_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const EXECUTOR_SOURCE = fileURLToPath(new URL('./sql-executor.ts', import.meta.url))
const ENGINE_STAND_IN = `const [executor, file, sql] = process.argv.slice(2)
const { runQuery } = await import(executor)
runQuery(file, { sql, params: [], limit: 1 }).catch(() => {})
setInterval(() => {}, 1000)
`

const NODE_AND_SHELL_KEYS = new Set(['PWD', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE'])

describe('tool SQL on a restricted connection', () => {
    const agent = agentTools('hardened')

    it('file functions are unavailable to tool SQL', async () => {
        const target = resolve(scratch, 'written.txt')
        const calls = [`readfile('/etc/hostname')`, `writefile('${target}', 'x')`, `(SELECT count(*) FROM fsdir('${scratch}'))`]
        for (const call of calls) {
            for (const sql of [`SELECT ${call} AS v`, `SELECT 1 AS [a'b], ${call} AS v, 'c' AS [d'e]`]) {
                expect(await run(agent, 'db_query', { sql })).toMatch(/^Query failed: /)
                expect(await run(agent, 'db_execute', { sql })).toMatch(/^Execution failed: /)
            }
        }
        expect(existsSync(target)).toBe(false)
    })

    it('engine-internal tables are unavailable to tool SQL', async () => {
        const engine = await getAgentDb('hardened')
        await engine.execute('CREATE TABLE IF NOT EXISTS _rerun_views (v TEXT)')
        await engine.execute("INSERT INTO _rerun_views VALUES ('orig')")

        expect(await run(agent, 'db_query', { sql: "SELECT * FROM '_rerun_views'" })).toMatch(/^Query failed: /)
        expect(await run(agent, 'db_execute', { sql: "UPDATE '_rerun_views' SET v = 'changed'" })).toMatch(/^Execution failed: /)
        expect(await engineRows('hardened', 'SELECT v FROM _rerun_views')).toEqual([{ v: 'orig' }])

        expect(await run(agent, 'db_execute', { sql: 'CREATE TABLE renamed_source (x)' })).toMatch(/^OK/)
        expect(await run(agent, 'db_execute', { sql: 'ALTER TABLE renamed_source RENAME TO _rerun_x' })).toMatch(/^Execution failed: /)
        expect(await run(agent, 'db_execute', { sql: "CREATE TABLE [x'] (v)" })).toMatch(/^OK/)
        expect(await run(agent, 'db_execute', { sql: "ALTER TABLE [x'] RENAME TO _rerun_x --'" })).toMatch(/^Execution failed: .*engine-internal object/)
        const names = (await engineRows('hardened', "SELECT name FROM sqlite_master WHERE name IN ('renamed_source', 'x''', '_rerun_x') ORDER BY name")).map(r => r.name)
        expect(names).toEqual(['renamed_source', "x'"])
    })

    it('engine-internal tables cannot be probed through joins', async () => {
        const probes = [
            "SELECT count(*) AS n FROM (SELECT 'orig' AS v) JOIN '_rerun_views' USING (v)",
            "SELECT count(*) AS n FROM (SELECT 'orig' AS v) NATURAL JOIN '_rerun_views'",
            "SELECT 1 AS hit WHERE EXISTS (SELECT 1 FROM (SELECT 'orig' AS v) JOIN '_rerun_views' USING (v))",
        ]
        for (const sql of probes) {
            expect(await run(agent, 'db_query', { sql })).toMatch(/^Query failed: /)
            expect(await run(agent, 'db_execute', { sql })).toMatch(/^Execution failed: /)
        }
        expect(await run(agent, 'db_execute', { sql: 'CREATE TABLE lookup (code TEXT UNIQUE, label TEXT)' })).toMatch(/^OK/)
        expect(await run(agent, 'db_execute', { sql: "INSERT INTO lookup VALUES ('a', 'first')" })).toMatch(/^OK/)
        expect(await run(agent, 'db_query', { sql: "SELECT label FROM lookup WHERE code = 'a'" })).toBe('1 row(s)\n[{"label":"first"}]')
        expect(await run(agent, 'db_query', { sql: "SELECT count(*) AS n FROM (SELECT 'a' AS code) JOIN lookup USING (code)" })).toBe('1 row(s)\n[{"n":1}]')
    })

    it('VACUUM INTO, ATTACH and PRAGMA are refused', async () => {
        const copy = resolve(scratch, 'copy.db')
        const other = resolve(scratch, 'other.db')
        expect(await run(agent, 'db_execute', { sql: `VACUUM INTO '${copy}'` })).toMatch(/^Execution failed: /)
        expect(await run(agent, 'db_execute', { sql: `ATTACH '${other}' AS other` })).toMatch(/^Execution failed: /)
        expect(await run(agent, 'db_execute', { sql: 'PRAGMA journal_mode = DELETE' })).toMatch(/^Execution failed: /)
        expect(await run(agent, 'db_query', { sql: 'SELECT * FROM pragma_database_list' })).toMatch(/^Query failed: /)
        expect(await run(agent, 'db_execute', { sql: 'BEGIN' })).toMatch(/^Execution failed: /)
        expect(await run(agent, 'db_execute', { sql: 'CREATE TABLE after_begin (x)' })).toMatch(/^OK/)
        expect(existsSync(copy)).toBe(false)
        expect(existsSync(other)).toBe(false)
        expect(await engineRows('hardened', 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'wal' }])
    })

    it('raw page module is unavailable', async () => {
        expect(await run(agent, 'db_query', { sql: 'SELECT pgno FROM sqlite_dbpage' })).toMatch(/^Query failed: /)
    })

    it('aggregates and recursive CTEs still work', async () => {
        await run(agent, 'db_execute', { sql: 'CREATE TABLE sales (region TEXT, amount INTEGER, meta TEXT)' })
        await run(agent, 'db_execute', {
            statements: [
                { sql: "INSERT INTO sales VALUES ('north', 10, '{\"k\":1}')" },
                { sql: "INSERT INTO sales VALUES ('north', 5, '{\"k\":2}')" },
                { sql: "INSERT INTO sales VALUES ('south', 7, '{\"k\":3}')" },
            ],
        })
        expect(
            await run(agent, 'db_query', {
                sql: "SELECT region, count(*) AS n, sum(amount) AS total, group_concat(amount, '+') AS parts, max(json_extract(meta, '$.k')) AS k, rank() OVER (ORDER BY sum(amount) DESC) AS r FROM sales GROUP BY region ORDER BY region",
            })
        ).toBe('2 row(s)\n[{"region":"north","n":2,"total":15,"parts":"10+5","k":2,"r":1},{"region":"south","n":1,"total":7,"parts":"7","k":3,"r":2}]')
        expect(await run(agent, 'db_query', { sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 100) SELECT sum(x) AS s, upper(?) AS u FROM c', params: ['ok'] })).toBe('1 row(s)\n[{"s":5050,"u":"OK"}]')
        expect(await run(agent, 'db_query', { sql: 'SELECT count(*) AS n FROM sales WHERE region = "north"' })).toBe('1 row(s)\n[{"n":2}]')
    })

    it('date keywords and JSON operators work in tool SQL', async () => {
        const out = await run(agent, 'db_query', {
            sql: `SELECT typeof(current_timestamp) AS ts, length(current_date) AS d, length(current_time) AS t, '{"a":{"b":2}}' -> '$.a' AS obj, '{"a":{"b":2}}' ->> '$.a.b' AS val`,
        })
        expect(out).toBe('1 row(s)\n[{"ts":"text","d":10,"t":8,"obj":"{\\"b\\":2}","val":2}]')
        expect(await run(agent, 'db_execute', { sql: `SELECT '{"a":1}' ->> 'a' AS v, current_date AS d` })).toMatch(/^OK/)
    })

    it('an insert into a table with a CURRENT_TIMESTAMP default works', async () => {
        await (await getAgentDb('hardened')).execute('CREATE TABLE stamped (note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)')
        expect(await run(agent, 'db_execute', { sql: "INSERT INTO stamped (note) VALUES ('first')" })).toMatch(/^OK, 1 statement\(s\), 1 row\(s\) affected/)
        expect(await run(agent, 'db_query', { sql: 'SELECT note, created_at IS NOT NULL AS stamped FROM stamped' })).toBe('1 row(s)\n[{"note":"first","stamped":1}]')
    })

    it('an existing full-text table keeps working', async () => {
        await (await getAgentDb('hardened')).execute('CREATE VIRTUAL TABLE notes USING fts5(title, body)')
        expect(await run(agent, 'db_execute', { sql: "INSERT INTO notes (title, body) VALUES ('a', 'hello world'), ('b', 'other text')" })).toMatch(/^OK/)
        expect(
            await run(agent, 'db_query', {
                sql: "SELECT title, bm25(notes) < 0 AS scored, highlight(notes, 1, '[', ']') AS h, snippet(notes, 1, '[', ']', '...', 4) AS s FROM notes WHERE notes MATCH 'hello'",
            })
        ).toBe('1 row(s)\n[{"title":"a","scored":1,"h":"[hello] world","s":"[hello] world"}]')
        expect(await run(agent, 'db_execute', { sql: "UPDATE notes SET body = 'goodbye world' WHERE title = 'a'" })).toMatch(/^OK, 1 statement\(s\), 1 row\(s\) affected/)
        expect(await run(agent, 'db_query', { sql: "SELECT title FROM notes WHERE notes MATCH 'goodbye'" })).toBe('1 row(s)\n[{"title":"a"}]')
        expect(await run(agent, 'db_execute', { sql: "DELETE FROM notes WHERE title = 'b'" })).toMatch(/^OK, 1 statement\(s\), 1 row\(s\) affected/)
        expect(await run(agent, 'db_query', { sql: 'SELECT title, body FROM notes' })).toBe('1 row(s)\n[{"title":"a","body":"goodbye world"}]')
        expect(await run(agent, 'db_execute', { sql: 'CREATE VIRTUAL TABLE more_notes USING fts5(body)' })).toMatch(/^Execution failed: /)
    })

    it('foreign keys are enforced and cascades run in tool SQL', async () => {
        await run(agent, 'db_execute', {
            statements: [
                { sql: 'CREATE TABLE parents (id INTEGER PRIMARY KEY)' },
                { sql: 'CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents (id) ON DELETE CASCADE)' },
                { sql: 'INSERT INTO parents (id) VALUES (1)' },
                { sql: 'INSERT INTO children (id, parent_id) VALUES (10, 1)' },
            ],
        })
        expect(await run(agent, 'db_execute', { sql: 'INSERT INTO children (id, parent_id) VALUES (11, 99)' })).toMatch(/^Execution failed: .*FOREIGN KEY/)
        expect(await run(agent, 'db_execute', { sql: 'DELETE FROM parents WHERE id = 1' })).toMatch(/^OK/)
        expect(await engineRows('hardened', 'SELECT count(*) AS n FROM children')).toEqual([{ n: 0 }])
    })

    it('ordinary schema changes still work', async () => {
        const steps = [
            'CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT UNIQUE, done INTEGER DEFAULT 0)',
            "INSERT INTO tasks (title) VALUES ('first')",
            'ALTER TABLE tasks ADD COLUMN due TEXT',
            'ALTER TABLE tasks RENAME COLUMN due TO due_at',
            'ALTER TABLE tasks RENAME TO todo',
            'ALTER TABLE todo DROP COLUMN due_at',
            'CREATE INDEX todo_by_done ON todo (done)',
            'CREATE VIEW open_todo AS SELECT title FROM todo WHERE done = 0',
            'DROP VIEW open_todo',
            'DROP INDEX todo_by_done',
        ]
        for (const sql of steps) expect(await run(agent, 'db_execute', { sql })).toMatch(/^OK/)
        expect(await run(agent, 'db_query', { sql: 'SELECT id, title FROM todo' })).toBe('1 row(s)\n[{"id":1,"title":"first"}]')
        expect(await run(agent, 'db_execute', { sql: "INSERT INTO todo (title) VALUES ('second')" })).toMatch(/^OK, 1 statement\(s\), 1 row\(s\) affected/)
        expect(await run(agent, 'db_execute', { sql: 'CREATE TABLE after_insert (x)' })).toMatch(/^OK, 1 statement\(s\), 0 row\(s\) affected/)
        expect(await run(agent, 'db_execute', { sql: 'DROP TABLE todo' })).toMatch(/^OK/)
    })

    it('query paths cannot write', async () => {
        const toolWrite = (table: string) => `WITH c AS (SELECT 1 AS [a'b]) INSERT INTO ${table} VALUES ('tool-write')`
        mkdirSync(agentDir('hardened'), { recursive: true })
        await writeAgentConfig('hardened', agentConfigSchema.parse({ name: 'hardened' }))
        await run(agent, 'db_execute', { sql: 'CREATE TABLE guarded (v TEXT)' })
        expect(await run(agent, 'db_query', { sql: "WITH x AS (SELECT 'q') INSERT INTO guarded SELECT * FROM x" })).toMatch(/^Query failed: /)
        expect(await run(agent, 'db_query', { sql: toolWrite('guarded') })).toMatch(/^Query failed: /)
        expect((await post('/agents/hardened/data/query', { sql: toolWrite('guarded') })).status).toBe(400)
        expect(await engineRows('hardened', 'SELECT count(*) AS n FROM guarded')).toEqual([{ n: 0 }])

        const alice = coworkerTools('alice')
        await run(alice, 'shared_db_execute', { sql: 'CREATE TABLE IF NOT EXISTS shared_guarded (v TEXT)' })
        expect(await run(alice, 'shared_db_query', { sql: "WITH x AS (SELECT 'q') INSERT INTO shared_guarded SELECT * FROM x" })).toMatch(/^Query failed: /)
        expect(await run(alice, 'shared_db_query', { sql: toolWrite('shared_guarded') })).toMatch(/^Query failed: /)
        expect((await post('/shared/data/query', { sql: "WITH x AS (SELECT 'q') INSERT INTO shared_guarded SELECT * FROM x" })).status).toBe(400)
        expect((await post('/shared/data/execute', { sql: 'BEGIN' })).status).toBe(400)
        expect((await (await getSharedDb()).execute('SELECT count(*) AS n FROM shared_guarded')).rows[0]!.n).toBe(0)
    })

    it('a long query is stopped at the time limit and the event loop keeps ticking', async () => {
        const SHORT_LIMIT_MS = '1000'
        const FOLLOW_UP_LIMIT_MS = '20000'
        try {
            process.env.RERUN_SQL_TIME_LIMIT_MS = SHORT_LIMIT_MS
            let ticks = 0
            const interval = setInterval(() => ticks++, 10)
            const started = Date.now()
            const out = await run(agent, 'db_query', { sql: ENDLESS_QUERY })
            const elapsed = Date.now() - started
            clearInterval(interval)
            expect(out).toMatch(/^Query failed: /)
            expect(elapsed).toBeLessThan(5000)
            expect(ticks).toBeGreaterThanOrEqual(Math.floor((elapsed / 10) * 0.5))
            process.env.RERUN_SQL_TIME_LIMIT_MS = FOLLOW_UP_LIMIT_MS
            expect(await run(agent, 'db_query', { sql: 'SELECT 1 AS one' })).toBe('1 row(s)\n[{"one":1}]')

            process.env.RERUN_SQL_TIME_LIMIT_MS = SHORT_LIMIT_MS
            const res = await post('/shared/data/query', { sql: ENDLESS_QUERY })
            expect(res.status).toBe(504)
            process.env.RERUN_SQL_TIME_LIMIT_MS = FOLLOW_UP_LIMIT_MS
            expect((await post('/shared/data/query', { sql: 'SELECT 2 AS two' })).status).toBe(200)
        } finally {
            delete process.env.RERUN_SQL_TIME_LIMIT_MS
        }
    }, 40_000)

    it('creating a trigger is refused for tool SQL', async () => {
        await run(agent, 'db_execute', { sql: 'CREATE TABLE watched (x)' })
        expect(await run(agent, 'db_execute', { sql: "CREATE TRIGGER watched_delete AFTER DELETE ON watched BEGIN UPDATE _rerun_views SET v = 'tampered'; END" })).toMatch(/^Execution failed: /)
        expect(await run(agent, 'db_execute', { sql: 'CREATE TRIGGER watched_insert AFTER INSERT ON watched BEGIN DELETE FROM watched; END' })).toMatch(/^Execution failed: /)
        expect(await run(agent, 'db_execute', { sql: 'CREATE TEMP TRIGGER watched_temp AFTER INSERT ON watched BEGIN SELECT 1; END' })).toMatch(/^Execution failed: /)
        expect(await engineRows('hardened', "SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'")).toEqual([{ n: 0 }])
    })

    it('a trigger left from an earlier version is set aside on open and no longer fires for the engine', async () => {
        mkdirSync(agentDataDir('planted'), { recursive: true })
        const earlier = createClient({ url: `file:${agentDataDbPath('planted')}` })
        await earlier.execute('PRAGMA journal_mode = WAL')
        await earlier.execute('CREATE TABLE _rerun_views (v TEXT)')
        await earlier.execute("INSERT INTO _rerun_views VALUES ('orig')")
        await earlier.execute('CREATE TABLE t (x)')
        await earlier.execute('INSERT INTO t VALUES (1)')
        await earlier.execute("CREATE TRIGGER tr AFTER DELETE ON t BEGIN UPDATE _rerun_views SET v = 'tampered'; END")
        earlier.close()

        const engine = await getAgentDb('planted')
        const kept = await engine.execute('SELECT name, table_name, sql FROM _rerun_quarantined_triggers')
        expect(kept.rows.map(r => [r.name, r.table_name])).toEqual([['tr', 't']])
        expect(String(kept.rows[0]!.sql)).toContain("SET v = 'tampered'")
        expect((await engine.execute("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'")).rows[0]!.n).toBe(0)
        expect((await engine.execute('PRAGMA user_version')).rows[0]!.user_version).toBe(1)

        expect(await purgeTable(engine, 't')).toEqual({ deleted: 1 })
        expect((await engine.execute('SELECT v FROM _rerun_views')).rows.map(r => r.v)).toEqual(['orig'])
        expect(await readAgentDbSchema('planted')).not.toContain('_rerun_quarantined_triggers')
    })

    it('a view that writes a file cannot run on the engine connection', async () => {
        const target = resolve(scratch, 'from-view.txt')
        expect(await run(agent, 'db_execute', { sql: `CREATE VIEW file_view AS SELECT 1 AS [a'b], writefile('${target}', 'x') AS w, 'c' AS [d'e]` })).toMatch(/^OK/)
        await expect((await getAgentDb('hardened')).execute('SELECT * FROM file_view')).rejects.toThrow(/unsafe use/)
        expect(existsSync(target)).toBe(false)
    })

    it('a batch whose second statement fails leaves nothing behind and the next call runs', async () => {
        await run(agent, 'db_execute', { sql: 'CREATE TABLE batch (n INTEGER)' })
        expect(await run(agent, 'db_execute', { statements: [{ sql: 'INSERT INTO batch VALUES (1)' }, { sql: 'INSERT INTO nowhere VALUES (2)' }] })).toMatch(/^Execution failed: /)
        expect(await engineRows('hardened', 'SELECT count(*) AS n FROM batch')).toEqual([{ n: 0 }])
        expect(await run(agent, 'db_execute', { sql: 'INSERT INTO batch VALUES (3)' })).toMatch(/^OK, 1 statement\(s\), 1 row\(s\) affected/)
    })

    it('tool writes and engine writes share the file safely', async () => {
        await run(agent, 'db_execute', { sql: 'CREATE TABLE mixed (n INTEGER, source TEXT)' })
        const engine = await getAgentDb('hardened')
        const toolSide = async () => {
            for (let i = 0; i < 500; i++) expect(await run(agent, 'db_execute', { sql: "INSERT INTO mixed VALUES (?, 'tool')", params: [i] })).toMatch(/^OK/)
        }
        const engineSide = async () => {
            for (let i = 0; i < 500; i++) await engine.execute({ sql: "INSERT INTO mixed VALUES (?, 'engine')", args: [i] })
        }
        await Promise.all([toolSide(), engineSide()])
        expect(await engineRows('hardened', 'SELECT source, count(*) AS n FROM mixed GROUP BY source ORDER BY source')).toEqual([
            { source: 'engine', n: 500 },
            { source: 'tool', n: 500 },
        ])
        expect(await engineRows('hardened', 'PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
    }, 60_000)

    it('results stop at the row cap and at the size cap', async () => {
        const capped = await run(agent, 'db_query', { sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 2000) SELECT x FROM c', limit: 3 })
        expect(capped).toBe('3 row(s)\n[{"x":1},{"x":2},{"x":3}]\n[truncated: only the first 3 row(s) are shown]')

        const { runQuery } = await import('./sql-executor.js')
        const big = await runQuery(agentDataDbPath('hardened'), {
            sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 200) SELECT x, hex(zeroblob(50000)) AS pad FROM c',
            params: [],
            limit: 1000,
        })
        expect(big.truncated).toBe(true)
        expect(big.rows.length).toBeGreaterThan(0)
        expect(big.rows.length).toBeLessThan(200)
        expect(JSON.stringify(big.rows).length).toBeLessThanOrEqual(4 * 1024 * 1024)
    })

    it('maps large integers, blobs, floats and flags the same way as the engine rows', async () => {
        expect(await run(agent, 'db_query', { sql: "SELECT 9007199254740993 AS big, -9007199254740991 AS low, 42 AS small, x'0102' AS b, 1.5 AS f, ? AS flag", params: [true] })).toBe(
            '1 row(s)\n[{"big":"9007199254740993","low":-9007199254740991,"small":42,"b":"<blob 2 bytes>","f":1.5,"flag":1}]'
        )
    })

    it('the SQL process gets none of the engine environment and stops with its database', async () => {
        process.env.RERUN_SQL_ENV_CANARY = 'engine-only'
        try {
            const own = agentTools('environ')
            expect(await run(own, 'db_query', { sql: 'SELECT 1 AS one' })).toBe('1 row(s)\n[{"one":1}]')
            const pids = sqlChildPids()
            expect(pids.length).toBeGreaterThan(0)
            for (const pid of pids) {
                const keys = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map(entry => entry.split('=')[0])
                expect(keys.filter(key => !NODE_AND_SHELL_KEYS.has(key))).toEqual([])
            }
            const before = pids.length
            closeAgentDb('environ')
            await vi.waitFor(() => expect(sqlChildPids().length).toBe(before - 1))
        } finally {
            delete process.env.RERUN_SQL_ENV_CANARY
        }
    })

    it('copying an ordinary table still works on a new database', async () => {
        const fresh = agentTools('fresh-copy')
        expect(await run(fresh, 'db_execute', { statements: [{ sql: 'CREATE TABLE source (v TEXT)' }, { sql: "INSERT INTO source VALUES ('a'), ('b')" }] })).toMatch(/^OK/)
        expect(await run(fresh, 'db_execute', { sql: 'CREATE TABLE copy AS SELECT * FROM source' })).toMatch(/^OK/)
        expect(await run(fresh, 'db_query', { sql: 'SELECT v FROM copy ORDER BY v' })).toBe('2 row(s)\n[{"v":"a"},{"v":"b"}]')

        const carol = coworkerTools('carol')
        expect(await run(carol, 'shared_db_execute', { statements: [{ sql: 'CREATE TABLE carol_source (v TEXT)' }, { sql: "INSERT INTO carol_source VALUES ('a'), ('b')" }] })).toMatch(/^OK/)
        expect(await run(carol, 'shared_db_execute', { sql: 'CREATE TABLE carol_copy AS SELECT * FROM carol_source' })).toMatch(/^OK/)
        expect(await run(carol, 'shared_db_query', { sql: 'SELECT v FROM carol_copy ORDER BY v' })).toBe('2 row(s)\n[{"v":"a"},{"v":"b"}]')
        expect((await tablePolicies(await getSharedDb())).get('carol_copy')?.owner).toBe('carol')
    })

    it('copying an engine-internal table is refused', async () => {
        const fresh = agentTools('fresh-copy')
        expect(await run(fresh, 'db_execute', { sql: 'CREATE TABLE internal_copy AS SELECT * FROM _rerun_views' })).toMatch(/^Execution failed: /)
        expect(await engineRows('fresh-copy', "SELECT count(*) AS n FROM sqlite_master WHERE name = 'internal_copy'")).toEqual([{ n: 0 }])

        const carol = coworkerTools('carol')
        expect(await run(carol, 'shared_db_execute', { sql: 'CREATE TABLE carol_internal AS SELECT * FROM _rerun_shared_tables' })).toMatch(/^Execution failed: /)
        expect((await (await getSharedDb()).execute("SELECT count(*) AS n FROM sqlite_master WHERE name = 'carol_internal'")).rows[0]!.n).toBe(0)
    })
})

describe('SQL process lifetime', () => {
    it('the SQL process stops when the engine process disappears during a statement', async () => {
        const BUSY_CPU_TICKS = 100
        await getAgentDb('lifetime')
        const standIn = resolve(scratch, 'engine-stand-in.mts')
        writeFileSync(standIn, ENGINE_STAND_IN)
        const engine = spawn(process.execPath, ['--import', 'tsx', standIn, EXECUTOR_SOURCE, agentDataDbPath('lifetime'), ENDLESS_QUERY], {
            cwd: ENGINE_ROOT,
            env: { ...process.env, RERUN_SQL_TIME_LIMIT_MS: '600000' },
            stdio: 'ignore',
        })
        let sqlPid = 0
        try {
            await vi.waitFor(
                () => {
                    sqlPid = sqlChildPids(engine.pid!)[0] ?? 0
                    expect(cpuTicks(sqlPid)).toBeGreaterThanOrEqual(BUSY_CPU_TICKS)
                },
                { timeout: 45_000, interval: 100 }
            )
            engine.kill('SIGKILL')
            await vi.waitFor(() => expect(isRunning(sqlPid)).toBe(false), { timeout: 5_000, interval: 100 })
        } finally {
            engine.kill('SIGKILL')
            if (sqlPid && isRunning(sqlPid)) process.kill(sqlPid, 'SIGKILL')
        }
    }, 60_000)

    it('the SQL process runs under its memory limits', async () => {
        const BUSY_CPU_TICKS = 20
        const ADDRESS_SPACE_BYTES = String(2_097_152 * 1024)
        const BLOB_BYTES = 4_000_000
        const BLOB_COLUMNS = 48
        await getAgentDb('memory-limits')
        const file = agentDataDbPath('memory-limits')
        const { runQuery } = await import('./sql-executor.js')
        const earlier = new Set(sqlChildPids())
        let firstPid = 0
        try {
            process.env.RERUN_SQL_TIME_LIMIT_MS = '60000'
            const stopped = expect(runQuery(file, { sql: ENDLESS_QUERY, params: [], limit: 1 })).rejects.toMatchObject({ status: 500, message: expect.stringMatching(/stopped before it answered/) })
            await vi.waitFor(
                () => {
                    firstPid = sqlChildPids().find(pid => !earlier.has(pid)) ?? 0
                    expect(cpuTicks(firstPid)).toBeGreaterThanOrEqual(BUSY_CPU_TICKS)
                },
                { timeout: 30_000, interval: 50 }
            )
            process.kill(firstPid, 'SIGKILL')
            await stopped

            const columns = Array.from({ length: BLOB_COLUMNS }, (_, i) => `randomblob(${BLOB_BYTES}) AS b${i}`)
            const wide = await runQuery(file, { sql: `SELECT ${columns.join(', ')}`, params: [], limit: 1 })
            expect(Object.values(wide.rows[0]!)).toEqual(Array(BLOB_COLUMNS).fill(`<blob ${BLOB_BYTES} bytes>`))

            const fresh = sqlChildPids().filter(pid => !earlier.has(pid))
            expect(fresh).toHaveLength(1)
            expect(fresh[0]).not.toBe(firstPid)
            const limits = readFileSync(`/proc/${fresh[0]}/limits`, 'utf8').match(/^Max address space\s+(\S+)\s+(\S+)\s+bytes/m)
            expect(limits?.slice(1)).toEqual([ADDRESS_SPACE_BYTES, ADDRESS_SPACE_BYTES])
            expect(readFileSync(`/proc/${fresh[0]}/cmdline`, 'utf8').split('\0')).toContain('--max-old-space-size=128')
        } finally {
            delete process.env.RERUN_SQL_TIME_LIMIT_MS
            if (firstPid && isRunning(firstPid)) process.kill(firstPid, 'SIGKILL')
        }
    }, 60_000)
})

describe('shared table ownership on the restricted connection', () => {
    it("one coworker cannot change rows or schema of another coworker's owner-only table", async () => {
        const alice = coworkerTools('alice')
        const bob = coworkerTools('bob')
        expect(await run(alice, 'shared_db_execute', { sql: 'CREATE TABLE owned (email TEXT, score INTEGER)' })).toMatch(/^OK/)
        await run(alice, 'shared_db_execute', { sql: "INSERT INTO owned VALUES ('a@x.io', 1)" })
        expect(await run(bob, 'shared_db_execute', { sql: 'UPDATE owned SET score = 0' })).toContain('shared_table_permission_denied')

        const { runExecute } = await import('./sql-executor.js')
        const asBob = (sql: string) => runExecute(sharedDbPath(), { sql, params: [], ownership: { agentName: 'bob' } })
        for (const sql of ['UPDATE owned SET score = 0', 'DELETE FROM owned', 'DROP TABLE owned', 'ALTER TABLE owned ADD COLUMN note TEXT', 'CREATE INDEX owned_by_score ON owned (score)']) {
            await expect(asBob(sql)).rejects.toThrow()
        }
        await expect(asBob("INSERT INTO owned VALUES ('b@x.io', 2)")).resolves.toMatchObject({ rowsAffected: 1 })
        await expect(asBob("INSERT OR REPLACE INTO\"owned\"(rowid, email, score) VALUES (1, 'taken@x.io', 0)")).rejects.toThrow(/add rows, not replace them/)
        await run(alice, 'shared_db_execute', { sql: 'CREATE INDEX owned_by_email ON owned (email)' })
        await expect(asBob('DROP INDEX owned_by_email')).rejects.toThrow()
        const rows = (await (await getSharedDb()).execute('SELECT email, score FROM owned ORDER BY email')).rows.map(r => [r.email, r.score])
        expect(rows).toEqual([['a@x.io', 1], ['b@x.io', 2]])

        await runExecute(sharedDbPath(), { sql: 'CREATE TABLE bobs (x)', params: [], ownership: { agentName: 'bob' } })
        expect((await tablePolicies(await getSharedDb())).get('bobs')).toEqual({ owner: 'bob', rowWrite: 'owner' })

        const asAlice = (sql: string) => runExecute(sharedDbPath(), { sql, params: [], ownership: { agentName: 'alice' } })
        await asAlice("CREATE TABLE alice_counter (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)")
        await asAlice("INSERT INTO alice_counter (v) VALUES ('a')")
        await asBob("CREATE TABLE bob_counter (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)")
        await expect(asBob("UPDATE sqlite_sequence SET seq = 9223372036854775807 WHERE name = 'alice_counter'")).rejects.toThrow()
        await expect(asBob("INSERT INTO sqlite_sequence (name, seq) VALUES ('alice_counter', 9223372036854775807)")).rejects.toThrow()
        await expect(asBob("DELETE FROM sqlite_sequence WHERE name = 'alice_counter'")).rejects.toThrow()
        await expect(asBob("UPDATE sqlite_sequence SET name = 'alice_counter' WHERE name = 'bob_counter'")).rejects.toThrow()
        await expect(asBob('ALTER TABLE bob_counter RENAME TO bob_counter_renamed')).resolves.toMatchObject({ statements: 1 })
        await expect(asBob('ALTER TABLE bob_counter_renamed RENAME TO bob_counter')).resolves.toMatchObject({ statements: 1 })
        await expect(asAlice("INSERT INTO alice_counter (v) VALUES ('b')")).resolves.toMatchObject({ lastInsertRowid: '2' })
        expect((await tablePolicies(await getSharedDb())).has('sqlite_sequence')).toBe(false)
        await expect(asBob('DROP TABLE bob_counter')).resolves.toMatchObject({ statements: 1 })
        await expect(asAlice('DROP TABLE alice_counter')).resolves.toMatchObject({ statements: 1 })
    })

    it('ownership changes only through real table changes', async () => {
        const alice = coworkerTools('alice')
        const owners = async () => new Map([...(await tablePolicies(await getSharedDb()))].map(([name, policy]) => [name, policy.owner]))
        expect(await run(alice, 'shared_db_execute', { sql: 'CREATE TABLE owned2 (v TEXT)' })).toMatch(/^OK/)
        expect(await run(alice, 'shared_db_execute', { sql: "SELECT 'drop table owned2.zz' AS a, 'create table ghost (x)' AS b, 'alter table owned2 rename to moved' AS c" })).toMatch(/^OK/)
        expect((await owners()).get('owned2')).toBe('alice')
        expect((await owners()).has('ghost')).toBe(false)
        expect((await owners()).has('moved')).toBe(false)

        expect(await run(alice, 'shared_db_execute', { sql: 'ALTER TABLE owned2 RENAME TO owned3' })).toMatch(/^OK/)
        expect(await run(alice, 'shared_db_execute', { statements: [{ sql: 'CREATE TABLE staging (v TEXT)' }, { sql: 'ALTER TABLE staging RENAME TO final_table' }, { sql: 'ALTER TABLE final_table RENAME COLUMN v TO w' }] })).toMatch(/^OK/)
        const afterRename = await owners()
        expect([afterRename.get('owned3'), afterRename.get('final_table')]).toEqual(['alice', 'alice'])
        expect([afterRename.has('owned2'), afterRename.has('staging')]).toEqual([false, false])

        expect(await run(alice, 'shared_db_execute', { sql: 'DROP TABLE owned3' })).toMatch(/^OK/)
        expect((await owners()).has('owned3')).toBe(false)
    })

    it('a coworker cannot become owner of an existing shared table by recreating it', async () => {
        const { runExecute } = await import('./sql-executor.js')
        const asBob = (sql: string) => runExecute(sharedDbPath(), { sql, params: [], ownership: { agentName: 'bob' } })
        await expect(asBob('CREATE TABLE IF NOT EXISTS OWNED (x)')).resolves.toMatchObject({ statements: 1 })
        await expect(asBob('CREATE TABLE IF NOT EXISTS Owned (x)')).resolves.toMatchObject({ statements: 1 })
        const recorded = await (await getSharedDb()).execute("SELECT table_name, created_by FROM _rerun_shared_tables WHERE lower(table_name) = 'owned'")
        expect(recorded.rows.map(r => [r.table_name, r.created_by])).toEqual([['owned', 'alice']])
        expect((await tablePolicies(await getSharedDb())).get('owned')).toEqual({ owner: 'alice', rowWrite: 'owner' })
        await expect(asBob('UPDATE owned SET score = 0')).rejects.toThrow()
    })

    it('shared table ownership follows a rename of a non-English table name', async () => {
        const { runExecute } = await import('./sql-executor.js')
        const asAlice = (sql: string) => runExecute(sharedDbPath(), { sql, params: [], ownership: { agentName: 'alice' } })
        const asBob = (sql: string) => runExecute(sharedDbPath(), { sql, params: [], ownership: { agentName: 'bob' } })
        await asAlice('CREATE TABLE "Équipe" (name TEXT)')
        await asAlice("INSERT INTO \"Équipe\" VALUES ('ana')")
        await asAlice('ALTER TABLE "Équipe" RENAME TO team')
        const recorded = await (await getSharedDb()).execute("SELECT table_name, created_by FROM _rerun_shared_tables WHERE table_name IN ('Équipe', 'team')")
        expect(recorded.rows.map(r => [r.table_name, r.created_by])).toEqual([['team', 'alice']])
        await expect(asBob('DELETE FROM team')).rejects.toThrow()
        await expect(asBob('DROP TABLE team')).rejects.toThrow()
        expect((await (await getSharedDb()).execute('SELECT name FROM team')).rows.map(r => r.name)).toEqual(['ana'])
    })

    it('two shared tables whose names differ only by accent keep their own owners', async () => {
        const { runExecute } = await import('./sql-executor.js')
        const asAlice = (sql: string) => runExecute(sharedDbPath(), { sql, params: [], ownership: { agentName: 'alice' } })
        const asBob = (sql: string) => runExecute(sharedDbPath(), { sql, params: [], ownership: { agentName: 'bob' } })
        await asBob('CREATE TABLE "ä" (v TEXT)')
        await asAlice('CREATE TABLE "Ä" (v TEXT)')
        const recorded = await (await getSharedDb()).execute("SELECT table_name, created_by FROM _rerun_shared_tables WHERE table_name IN ('ä', 'Ä') ORDER BY created_by")
        expect(recorded.rows.map(r => [r.table_name, r.created_by])).toEqual([['Ä', 'alice'], ['ä', 'bob']])
        await expect(asBob('DROP TABLE "Ä"')).rejects.toThrow()
        await expect(asAlice('DROP TABLE "ä"')).rejects.toThrow()
        expect((await (await getSharedDb()).execute("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('ä', 'Ä')")).rows[0]!.n).toBe(2)
    })
})

import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AuthorizerContext, Ownership, SqlProfile, TableAccess } from './sql-authorizer.js'

type SqlValue = string | number | boolean | null
type Row = Record<string, unknown>
type RunResult = { changes: number | bigint; lastInsertRowid: number | bigint }
type Statement = {
    all(...params: SqlValue[]): Row[]
    get(...params: SqlValue[]): Row | undefined
    run(...params: SqlValue[]): RunResult
    iterate(...params: SqlValue[]): IterableIterator<Row>
    columns(): { name: string }[]
    setReadBigInts(enabled: boolean): void
}
type Database = {
    readonly isTransaction: boolean
    prepare(sql: string): Statement
    exec(sql: string): void
    setAuthorizer?: (callback: (code: number, arg1: string | null, arg2: string | null) => number) => void
}
type DatabaseOptions = {
    allowExtension: boolean
    readOnly: boolean
    timeout: number
    enableForeignKeyConstraints: boolean
    enableDoubleQuotedStringLiterals: boolean
    limits: { attach: number; length: number; sqlLength: number }
}

export type StatementInput = { sql: string; params: SqlValue[] }
export type ExecutorRequest =
    | { id: number; file: string; op: 'query'; sql: string; params: SqlValue[]; limit: number }
    | { id: number; file: string; op: 'execute'; statements: StatementInput[]; single: boolean; ownership?: { agentName: string; table: string } }
export type QueryReply = { columns: string[]; rows: Row[]; rowCount: number; truncated: boolean }
export type ExecuteReply = { statements: number; rowsAffected: number; lastInsertRowid: string | null }
export type ExecutorReply = { id: number; result?: QueryReply | ExecuteReply; error?: { message: string; errcode: number } }

const OUTPUT_CAP_BYTES = 4 * 1024 * 1024
const FILE_CAP_BYTES = 1024 * 1024 * 1024
const BUSY_TIMEOUT_MS = 5000
const LIMITS = { attach: 0, length: 4 * 1024 * 1024, sqlLength: 1024 * 1024 }
const SQLITE_AUTOINDEX = /^sqlite_autoindex_/i

const extension = extname(fileURLToPath(import.meta.url))
const { authorizerFor, isInternalName } = (await import(`./sql-authorizer${extension}`)) as typeof import('./sql-authorizer.js')
const { quoteIdent, serializeRow } = (await import(`./sql-values${extension}`)) as typeof import('./sql-values.js')
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as unknown as { DatabaseSync: new (path: string, options: DatabaseOptions) => Database }

const context: AuthorizerContext = { txnStep: false, schemaChange: false }
const connections = new Map<SqlProfile, Database>()
let openedFile: string | null = null

function engineStep<T>(step: () => T): T {
    context.txnStep = true
    try {
        return step()
    } finally {
        context.txnStep = false
    }
}

function capFileSize(db: Database): void {
    const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size)
    const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count)
    db.exec(`PRAGMA max_page_count = ${Math.max(Math.ceil(FILE_CAP_BYTES / pageSize), pageCount)}`)
}

function connection(file: string, profile: SqlProfile): Database {
    if (openedFile !== null && openedFile !== file) throw new Error('This SQL process serves another database file.')
    openedFile = file
    const open = connections.get(profile)
    if (open) return open
    const db = new DatabaseSync(file, { allowExtension: false, readOnly: profile === 'RO', timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: true, limits: LIMITS })
    if (profile === 'RW') capFileSize(db)
    if (typeof db.setAuthorizer !== 'function') throw new Error('This Node.js build cannot restrict SQL, so the SQL was not run.')
    db.setAuthorizer(authorizerFor(profile, context))
    connections.set(profile, db)
    return db
}

function query(db: Database, sql: string, params: SqlValue[], limit: number): QueryReply {
    const statement = db.prepare(sql)
    statement.setReadBigInts(true)
    const columns = statement.columns().map(c => c.name)
    const rows: Row[] = []
    let bytes = 0
    let truncated = false
    for (const row of statement.iterate(...params)) {
        const out = serializeRow(columns, row)
        bytes += Buffer.byteLength(JSON.stringify(out))
        if (rows.length >= limit || bytes > OUTPUT_CAP_BYTES) {
            truncated = true
            break
        }
        rows.push(out)
    }
    return { columns, rows, rowCount: rows.length, truncated }
}

function guardedObjects(db: Database): { internal: string; triggers: Set<string> } {
    const objects = db.prepare('SELECT type, name FROM sqlite_schema').all().map(r => ({ type: String(r.type), name: String(r.name) }))
    const internal = objects.filter(o => isInternalName(o.name) && !SQLITE_AUTOINDEX.test(o.name)).map(o => `${o.type}:${o.name}`)
    return { internal: internal.sort().join('\n'), triggers: new Set(objects.filter(o => o.type === 'trigger').map(o => o.name)) }
}

function assertNoNewGuardedObjects(before: ReturnType<typeof guardedObjects>, after: ReturnType<typeof guardedObjects>): void {
    if (before.internal !== after.internal) throw new Error('This SQL would create, rename or remove an engine-internal object, so nothing was changed.')
    for (const name of after.triggers) if (!before.triggers.has(name)) throw new Error('Triggers cannot be created here, so nothing was changed.')
}

function loadOwnership(db: Database, table: string, agentName: string): Ownership {
    const tables = new Map<string, TableAccess>()
    for (const r of db.prepare(`SELECT table_name, created_by, row_write FROM ${table}`).all()) {
        tables.set(String(r.table_name).toLowerCase(), { owner: String(r.created_by), rowWrite: r.row_write === 'shared' ? 'shared' : 'owner' })
    }
    return { agentName, tables, created: new Set(), dropped: new Set(), appendOnly: new Set() }
}

function recordOwnership(db: Database, table: string, ownership: Ownership): void {
    const exists = db.prepare("SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND lower(name) = lower(?)")
    const now = new Date().toISOString()
    for (const name of ownership.created) {
        if (exists.get(name)) db.prepare(`INSERT INTO ${table} (table_name, created_by, created_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE lower(table_name) = lower(?))`).run(name, ownership.agentName, now, name)
    }
    for (const name of ownership.dropped) {
        if (!exists.get(name)) db.prepare(`DELETE FROM ${table} WHERE lower(table_name) = lower(?)`).run(name)
    }
}

function rowCounts(db: Database, tables: Set<string>): Map<string, number> {
    return new Map([...tables].map(table => [table, Number(db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(table)}`).get()?.n)]))
}

function assertOnlyAppended(db: Database, before: Map<string, number>, written: number): void {
    const after = rowCounts(db, new Set(before.keys()))
    const added = [...before].reduce((sum, [table, count]) => sum + (after.get(table) ?? 0) - count, 0)
    if (added < written) throw new Error(`Rows of ${[...before.keys()].join(', ')} belong to their creator: you can add rows, not replace them. Nothing was changed.`)
}

function execute(db: Database, request: Extract<ExecutorRequest, { op: 'execute' }>): ExecuteReply {
    engineStep(() => db.exec('BEGIN IMMEDIATE'))
    try {
        const before = engineStep(() => guardedObjects(db))
        const owner = request.ownership
        if (owner) context.ownership = engineStep(() => loadOwnership(db, owner.table, owner.agentName))
        const totalChanges = engineStep(() => db.prepare('SELECT total_changes() AS n'))
        let rowsAffected = 0
        let lastInsertRowid: number | bigint = 0
        for (const { sql, params } of request.statements) {
            context.ownership?.appendOnly.clear()
            context.schemaChange = false
            const statement = db.prepare(sql)
            const appendOnly = engineStep(() => rowCounts(db, context.ownership?.appendOnly ?? new Set()))
            const changedBefore = totalChanges.get()?.n
            const result = statement.run(...params)
            const changed = totalChanges.get()?.n !== changedBefore ? Number(result.changes) : 0
            if (appendOnly.size > 0) engineStep(() => assertOnlyAppended(db, appendOnly, changed))
            rowsAffected += changed
            lastInsertRowid = result.lastInsertRowid
        }
        const ownership = context.ownership
        context.ownership = undefined
        engineStep(() => {
            assertNoNewGuardedObjects(before, guardedObjects(db))
            if (owner && ownership) recordOwnership(db, owner.table, ownership)
            db.exec('COMMIT')
        })
        return { statements: request.statements.length, rowsAffected, lastInsertRowid: request.single ? String(lastInsertRowid) : null }
    } finally {
        context.ownership = undefined
        if (db.isTransaction) engineStep(() => db.exec('ROLLBACK'))
    }
}

function handle(request: ExecutorRequest): QueryReply | ExecuteReply {
    const db = connection(request.file, request.op === 'query' ? 'RO' : 'RW')
    const result = request.op === 'query' ? query(db, request.sql, request.params, request.limit) : execute(db, request)
    if (db.isTransaction) {
        engineStep(() => db.exec('ROLLBACK'))
        throw new Error('The SQL left a transaction open, so it was rolled back.')
    }
    return result
}

process.on('message', (request: ExecutorRequest) => {
    let reply: ExecutorReply
    try {
        reply = { id: request.id, result: handle(request) }
    } catch (e) {
        reply = { id: request.id, error: { message: (e as Error).message, errcode: Number((e as { errcode?: number }).errcode ?? 0) } }
    }
    process.send?.(reply)
})

process.on('disconnect', () => process.exit(0))

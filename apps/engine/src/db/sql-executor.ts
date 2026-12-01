import { spawn, type ChildProcess } from 'node:child_process'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HttpError } from '../lib/errors.js'
import { withKeyedLock } from '../lib/lock.js'
import { META_TABLE } from './sharedDb.js'
import { assertNoAttach, assertReadOnlySql, type SqlParam } from './sqlStore.js'
import type { ExecuteReply, ExecutorReply, ExecutorRequest, QueryReply, StatementInput } from './sql-executor-child.js'

export type QueryResult = QueryReply
export type ExecuteResult = ExecuteReply
export type QueryInput = { sql: string; params: SqlParam[]; limit: number }
export type ExecuteInput = { sql?: string; params: SqlParam[]; statements?: StatementInput[]; ownership?: { agentName: string } }

type Executor = { child: ChildProcess; busy: boolean }
type Request = Omit<Extract<ExecutorRequest, { op: 'query' }>, 'id' | 'file'> | Omit<Extract<ExecutorRequest, { op: 'execute' }>, 'id' | 'file'>

const SELF = fileURLToPath(import.meta.url)
const CHILD_ENTRY = fileURLToPath(new URL(`./sql-executor-child${extname(SELF)}`, import.meta.url))
const MAX_CHILDREN = 8
const DEFAULT_TIME_LIMIT_MS = 10_000
const SPAWN_SCRIPT =
    'ulimit -v 2097152; if command -v setpriv >/dev/null 2>&1; then exec setpriv --pdeathsig KILL -- "$0" --max-old-space-size=128 "$1"; fi; exec "$0" --max-old-space-size=128 "$1"'
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
const PRIMARY_CODE = 0xff

const executors = new Map<string, Executor>()
const waiting: (() => void)[] = []
let running = 0
let nextId = 0

function timeLimitMs(): number {
    return Number(process.env.RERUN_SQL_TIME_LIMIT_MS) || DEFAULT_TIME_LIMIT_MS
}

async function takeSlot(): Promise<void> {
    if (running < MAX_CHILDREN) {
        running++
        return
    }
    await new Promise<void>(resolve => waiting.push(resolve))
}

function releaseSlot(): void {
    const next = waiting.shift()
    if (next) next()
    else running--
}

export function stopExecutor(file: string): void {
    const executor = executors.get(file)
    if (!executor) return
    executors.delete(file)
    executor.child.kill('SIGKILL')
}

function stopOneIdle(): void {
    const idle = [...executors.entries()].find(([, executor]) => !executor.busy)
    if (idle) stopExecutor(idle[0])
}

function executorFor(file: string): Executor {
    const existing = executors.get(file)
    if (existing) return existing
    if (executors.size >= MAX_CHILDREN) stopOneIdle()
    const child = spawn('/bin/sh', ['-c', SPAWN_SCRIPT, process.execPath, CHILD_ENTRY], { env: {}, cwd: '/', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    const executor: Executor = { child, busy: false }
    child.on('error', () => stopExecutor(file))
    child.on('exit', () => {
        if (executors.get(file) === executor) executors.delete(file)
    })
    child.unref()
    child.channel?.unref()
    executors.set(file, executor)
    return executor
}

function replyError({ message, errcode }: { message: string; errcode: number }): HttpError {
    const code = errcode & PRIMARY_CODE
    return new HttpError(code === SQLITE_BUSY || code === SQLITE_LOCKED ? 503 : 400, message)
}

function send<T>(file: string, executor: Executor, request: Request): Promise<T> {
    const { child } = executor
    const id = ++nextId
    const limit = timeLimitMs()
    return new Promise<T>((resolve, reject) => {
        let settled = false
        const settle = (finish: () => void) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            child.off('message', onMessage)
            child.off('exit', onExit)
            executor.busy = false
            child.channel?.unref()
            finish()
        }
        const onMessage = (reply: ExecutorReply) => {
            if (reply.id !== id) return
            settle(() => (reply.error ? reject(replyError(reply.error)) : resolve(reply.result as T)))
        }
        const onExit = () => settle(() => reject(new HttpError(500, 'The SQL process stopped before it answered, most likely out of memory.')))
        const timer = setTimeout(() => {
            settle(() => reject(new HttpError(504, `The SQL ran longer than ${limit / 1000} s and was stopped.`)))
            stopExecutor(file)
        }, limit)
        executor.busy = true
        child.channel?.ref()
        child.on('message', onMessage)
        child.once('exit', onExit)
        child.send({ ...request, id, file } satisfies ExecutorRequest, error => {
            if (error) onExit()
        })
    })
}

function call<T>(file: string, request: Request): Promise<T> {
    return withKeyedLock(`sql-executor:${file}`, async () => {
        await takeSlot()
        try {
            return await send<T>(file, executorFor(file), request)
        } finally {
            releaseSlot()
        }
    })
}

export async function runQuery(file: string, { sql, params, limit }: QueryInput): Promise<QueryResult> {
    assertReadOnlySql(sql)
    return call<QueryResult>(file, { op: 'query', sql, params, limit })
}

export async function runExecute(file: string, { sql, params, statements, ownership }: ExecuteInput): Promise<ExecuteResult> {
    if (sql && statements && statements.length > 0) {
        throw new Error('Pass either sql or statements, not both: nothing was run. Put every statement in statements, in the order they must run.')
    }
    if (!sql && !statements?.length) throw new Error('Provide either sql or statements.')
    const batch = statements?.length ? statements : [{ sql: sql!, params }]
    for (const statement of batch) assertNoAttach(statement.sql)
    return call<ExecuteResult>(file, {
        op: 'execute',
        statements: batch,
        single: !statements?.length,
        ownership: ownership && { agentName: ownership.agentName, table: META_TABLE },
    })
}

export function queryResultText({ rows, truncated }: QueryResult): string {
    const note = truncated ? `\n[truncated: only the first ${rows.length} row(s) are shown]` : ''
    return `${rows.length} row(s)\n${JSON.stringify(rows)}${note}`
}

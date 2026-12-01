import { existsSync } from 'node:fs'
import { lstat, mkdir, rename, symlink } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import type { Client } from '@libsql/client'
import { agentDataDir, agentDataDbPath, agentDbDir } from '../config/paths.js'
import { logger } from '../lib/logger.js'
import { checkpointStore, closeStore, formatSchema, listTables, openStore } from './sqlStore.js'
import { VIEWS_TABLE, viewNamesByTable } from './tableViews.js'

const storeKey = (id: string) => `agent:${id}`

export const AGENT_HIDDEN_TABLES = [VIEWS_TABLE]

const JOURNAL_SUFFIXES = ['-wal', '-shm', '-journal'] as const

async function refuseLinkedDbFiles(id: string): Promise<void> {
    const paths = ['', ...JOURNAL_SUFFIXES].map(suffix => `${agentDataDbPath(id)}${suffix}`)
    const entries = await Promise.all(paths.map(async path => ({ path, info: await lstat(path).catch(() => null) })))
    const linked = entries.filter(({ info }) => info && !info.isFile())
    if (linked.length) throw new Error(`agent database: ${linked[0]!.path} is not a regular file`)
}

export async function getAgentDb(id: string): Promise<Client> {
    await refuseLinkedDbFiles(id)
    return openStore(storeKey(id), agentDataDbPath(id), agentDbDir(id))
}

async function renameIfPresent(from: string, to: string): Promise<void> {
    await rename(from, to).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err
    })
}

export async function moveAgentDbOutOfDataFolder(id: string): Promise<void> {
    const legacy = resolve(agentDataDir(id), 'agent.db')
    const target = agentDataDbPath(id)
    if (!(await lstat(legacy).catch(() => null))?.isFile()) return
    if (existsSync(target)) {
        logger.warn({ agentId: id }, 'agent database: both the data folder and the db folder hold one, left as they are')
        return
    }
    await mkdir(agentDbDir(id), { recursive: true })
    for (const suffix of [...JOURNAL_SUFFIXES, '']) await renameIfPresent(`${legacy}${suffix}`, `${target}${suffix}`)
    await symlink(relative(agentDataDir(id), target), legacy)
}

export function agentDbExists(id: string): boolean {
    return existsSync(agentDataDbPath(id))
}

export async function checkpointAgentDb(id: string): Promise<void> {
    if (!agentDbExists(id)) return
    try {
        await checkpointStore(await getAgentDb(id))
    } catch {}
}

export function closeAgentDb(id: string): void {
    closeStore(storeKey(id))
}

export async function listAgentDbTables(id: string) {
    if (!agentDbExists(id)) return []
    return listTables(await getAgentDb(id), AGENT_HIDDEN_TABLES)
}

export async function readAgentDbSchema(id: string): Promise<string> {
    if (!agentDbExists(id)) return ''
    const client = await getAgentDb(id)
    const [tables, views] = await Promise.all([listTables(client, AGENT_HIDDEN_TABLES), viewNamesByTable(client)])
    return formatSchema(tables, { annotate: name => viewsNote(views.get(name)) })
}

function viewsNote(views: string[] | undefined): string {
    return views?.length ? ` views: ${views.join(', ')}` : ''
}

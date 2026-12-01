import { existsSync } from 'node:fs'
import type { Client } from '@libsql/client'
import { agentDataDir, agentDataDbPath } from '../config/paths.js'
import { migrateSqlite, type SqliteMigration } from './ladder.js'
import { stopExecutor } from './sql-executor.js'
import { checkpointStore, closeStore, formatSchema, listTables, openStore } from './sqlStore.js'
import { VIEWS_TABLE, viewNamesByTable } from './tableViews.js'
import { QUARANTINED_TRIGGERS_TABLE, quarantineTriggers, setAsideTriggersOnOpen } from './triggerQuarantine.js'

const storeKey = (id: string) => `agent:${id}`

export const AGENT_HIDDEN_TABLES = [VIEWS_TABLE, QUARANTINED_TRIGGERS_TABLE]

export const AGENT_DB_MIGRATIONS: SqliteMigration[] = [{ version: 1, id: 'quarantine-triggers', up: quarantineTriggers }]

const ready = new Map<string, Promise<Client>>()

export function getAgentDb(id: string): Promise<Client> {
    const cached = ready.get(id)
    if (cached) return cached
    const opening = openStore(storeKey(id), agentDataDbPath(id), agentDataDir(id)).then(async client => {
        await setAsideTriggersOnOpen(client, agentDataDbPath(id))
        await migrateSqlite(client, AGENT_DB_MIGRATIONS, agentDataDbPath(id), { atomic: true })
        return client
    })
    ready.set(id, opening)
    opening.catch(() => {
        if (ready.get(id) === opening) ready.delete(id)
    })
    return opening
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
    ready.delete(id)
    closeStore(storeKey(id))
    stopExecutor(agentDataDbPath(id))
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

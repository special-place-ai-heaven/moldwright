import type { Client } from '@libsql/client'
import { logger } from '../lib/logger.js'
import type { MigrationClient } from './ladder.js'
import { quoteIdent } from './sql-values.js'

export const QUARANTINED_TRIGGERS_TABLE = '_rerun_quarantined_triggers'

export async function quarantineTriggers(client: MigrationClient, file: string): Promise<void> {
    await client.execute(`CREATE TABLE IF NOT EXISTS ${QUARANTINED_TRIGGERS_TABLE} (name TEXT NOT NULL, table_name TEXT NOT NULL, sql TEXT, quarantined_at TEXT NOT NULL)`)
    const triggers = await client.execute("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger'")
    const now = new Date().toISOString()
    for (const trigger of triggers.rows) await client.execute(`DROP TRIGGER ${quoteIdent(String(trigger.name))}`)
    for (const trigger of triggers.rows) {
        await client.execute({ sql: `INSERT INTO ${QUARANTINED_TRIGGERS_TABLE} (name, table_name, sql, quarantined_at) VALUES (?, ?, ?, ?)`, args: [trigger.name, trigger.tbl_name, trigger.sql, now] })
    }
    logger.info({ file, count: triggers.rows.length }, 'triggers set aside')
}

export async function setAsideTriggersOnOpen(client: Client, file: string): Promise<void> {
    const tx = await client.transaction('write')
    try {
        await quarantineTriggers(tx, file)
        await tx.commit()
    } catch (e) {
        await tx.rollback().catch(() => {})
        throw e
    } finally {
        tx.close()
    }
}

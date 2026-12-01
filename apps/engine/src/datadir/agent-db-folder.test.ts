import { existsSync, mkdtempSync, readlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const dataDir = mkdtempSync(resolve(tmpdir(), 'rerun-agent-db-folder-'))
process.env.RERUN_DATA_DIR = dataDir

const { describe, expect, it } = await import('vitest')
const { mkdir, readFile, writeFile } = await import('node:fs/promises')
const { DATA_DIR_MIGRATIONS } = await import('./migrations.js')

const agentRoot = (id: string) => resolve(dataDir, 'agents', id)
const step = () => DATA_DIR_MIGRATIONS.filter(candidate => candidate.id === 'agent-db-folder')[0]

async function seed(id: string, files: Record<string, string>): Promise<void> {
    await mkdir(resolve(agentRoot(id), 'data'), { recursive: true })
    await Promise.all(Object.entries(files).map(([name, content]) => writeFile(resolve(agentRoot(id), 'data', name), content)))
}

describe('agent-db-folder data-dir step', () => {
    it('moves each private database and its journal files to a folder of its own, leaves a link for an older engine, and is a no-op the second time', async () => {
        await seed('a1', { 'agent.db': 'db of a1', 'agent.db-wal': 'wal of a1', 'agent.db-shm': 'shm of a1', 'system.db': 'system of a1' })
        await seed('a2', { 'agent.db': 'db of a2', 'agent.db-journal': 'journal of a2' })

        await step()!.up()
        await step()!.up()

        expect(await readFile(resolve(agentRoot('a1'), 'db', 'agent.db'), 'utf8')).toBe('db of a1')
        expect(await readFile(resolve(agentRoot('a1'), 'db', 'agent.db-wal'), 'utf8')).toBe('wal of a1')
        expect(await readFile(resolve(agentRoot('a1'), 'db', 'agent.db-shm'), 'utf8')).toBe('shm of a1')
        expect(await readFile(resolve(agentRoot('a2'), 'db', 'agent.db-journal'), 'utf8')).toBe('journal of a2')
        expect(readlinkSync(resolve(agentRoot('a1'), 'data', 'agent.db'))).toBe('../db/agent.db')
        expect(await readFile(resolve(agentRoot('a1'), 'data', 'agent.db'), 'utf8')).toBe('db of a1')
        expect(['agent.db-wal', 'agent.db-shm'].filter(name => existsSync(resolve(agentRoot('a1'), 'data', name)))).toEqual([])
        expect(await readFile(resolve(agentRoot('a1'), 'data', 'system.db'), 'utf8')).toBe('system of a1')
    })

    it('leaves both files as they are when the new folder already holds a database', async () => {
        await seed('a3', { 'agent.db': 'old copy' })
        await mkdir(resolve(agentRoot('a3'), 'db'), { recursive: true })
        await writeFile(resolve(agentRoot('a3'), 'db', 'agent.db'), 'new copy')

        await step()!.up()

        expect(await readFile(resolve(agentRoot('a3'), 'data', 'agent.db'), 'utf8')).toBe('old copy')
        expect(await readFile(resolve(agentRoot('a3'), 'db', 'agent.db'), 'utf8')).toBe('new copy')
    })
})

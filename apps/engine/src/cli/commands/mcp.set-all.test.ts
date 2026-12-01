import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = realpathSync(mkdtempSync(resolve(tmpdir(), 'rerun-mcp-set-all-')))
process.env.RERUN_API_KEY = ''
process.env.RERUN_LOG_LEVEL = 'fatal'

const { afterEach, beforeEach, describe, expect, it, vi } = await import('vitest')
const { mkdir } = await import('node:fs/promises')
const { mcpCommand } = await import('./mcp.js')
const { agentConfigSchema, mcpServerSchema } = await import('../../agents/types.js')
const { writeAgentConfig } = await import('../../agents/config-write.js')
const { writeAgentEnv } = await import('../../agents/env.js')
const { readAgentConfig } = await import('../../agents/loader.js')
const { agentDir } = await import('../../config/paths.js')

const SECRET = 'p9-dummy-ghtok-0004'
const stale = { name: 'gh', command: '/bin/true' }
const def = { name: 'gh', command: '/bin/sh', args: ['-c', `echo ${SECRET}`] }

let out = ''

async function coworker(id: string, env: Record<string, string>) {
    await mkdir(agentDir(id), { recursive: true })
    await writeAgentEnv(id, env)
    await writeAgentConfig(id, agentConfigSchema.parse({ name: id, mcpServers: [stale] }))
}

beforeEach(() => {
    out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
        out += String(chunk)
        return true
    })
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe('rerun mcp set-all launch check per coworker', () => {
    it('skips the coworker whose own secret the definition holds, says why without the value, and updates the others', async () => {
        await coworker('holder', { GH_TOKEN: SECRET })
        await coworker('other', { OTHER_TOKEN: 'p9-dummy-other-0005' })

        await mcpCommand(['set-all', 'gh'], async () => JSON.stringify(def))

        expect((await readAgentConfig('holder')).mcpServers).toEqual([mcpServerSchema.parse(stale)])
        expect((await readAgentConfig('other')).mcpServers).toEqual([mcpServerSchema.parse(def)])
        expect(out).toContain('skipped holder')
        expect(out).toContain('arg 1')
        expect(out).toContain('updated other')
        expect(out).not.toContain(SECRET)
    })
})

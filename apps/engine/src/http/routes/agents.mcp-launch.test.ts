import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = realpathSync(mkdtempSync(resolve(tmpdir(), 'rerun-mcp-launch-route-')))
process.env.RERUN_API_KEY = ''
process.env.RERUN_LOG_LEVEL = 'fatal'

const { describe, expect, it } = await import('vitest')
const { mkdir } = await import('node:fs/promises')
const { agentRoutes } = await import('./agents.js')
const { agentConfigSchema } = await import('../../agents/types.js')
const { writeAgentConfig } = await import('../../agents/config-write.js')
const { writeAgentEnv } = await import('../../agents/env.js')
const { allowAgent } = await import('../../agents/everos-allowlist.js')
const { agentDir } = await import('../../config/paths.js')

const id = 'launchrouteagent'
const SECRET = 'p9-dummy-ghtok-0002'
const HTTP_OK = 200

describe('GET /agents/:id/mcp-servers/status launch check', () => {
    it('reports a stdio server whose args hold an agent secret as refused before spawn, naming the field only', async () => {
        await mkdir(agentDir(id), { recursive: true })
        await writeAgentEnv(id, { GH_TOKEN: SECRET })
        await writeAgentConfig(id, agentConfigSchema.parse({ name: 'launch', mcpServers: [{ name: 'leaky', command: '/bin/sh', args: ['-c', `echo ${SECRET}`] }] }))
        await allowAgent(id, 'create')

        const res = await agentRoutes.request(`/${id}/mcp-servers/status`)

        expect(res.status).toBe(HTTP_OK)
        const { servers } = (await res.json()) as { servers: Array<{ name: string; status: string; code?: string; error?: string }> }
        expect(servers).toHaveLength(1)
        expect(servers[0]).toMatchObject({ name: 'leaky', status: 'config_error', code: 'launch_refused_secret' })
        expect(servers[0]!.error).toContain('arg 1')
        expect(JSON.stringify(servers)).not.toContain(SECRET)
    })
})

import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = realpathSync(mkdtempSync(resolve(tmpdir(), 'rerun-mcp-write-route-')))
process.env.RERUN_API_KEY = ''
process.env.RERUN_LOG_LEVEL = 'fatal'

const { beforeAll, beforeEach, describe, expect, it } = await import('vitest')
const { mkdir } = await import('node:fs/promises')
const { agentRoutes } = await import('./agents.js')
const { agentConfigSchema } = await import('../../agents/types.js')
const { writeAgentConfig } = await import('../../agents/config-write.js')
const { writeAgentEnv } = await import('../../agents/env.js')
const { readAgentConfig, loadAgentFromDisk } = await import('../../agents/loader.js')
const { allowAgent } = await import('../../agents/everos-allowlist.js')
const { preparedMcpServers } = await import('../../tools/mcp-pool.js')
const { loadToken, saveToken } = await import('../../tools/mcp-auth.js')
const { agentDir } = await import('../../config/paths.js')

const id = 'mcpwriteagent'
const SECRET = 'p9-dummy-ghtok-0003'
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400

const leakyArg = { name: 'leaky', command: '/bin/sh', args: ['-c', `echo ${SECRET}`] }
const leakyUrlArg = { name: 'creds', command: '/bin/sh', args: ['-c', 'curl https://user:pw@example.com/x'] }
const leakyUrl = { name: 'leakyurl', url: `https://example.com/mcp?q=${SECRET}` }
const good = { name: 'good', command: '/bin/sh', args: ['-c', 'echo hi'] }
const unsetEnvRef = { name: 'later', command: '/bin/sh', args: ['-c', 'echo hi'], env: { LINEAR_API_KEY: '${LINEAR_API_KEY}' } }

const patch = (body: unknown) => agentRoutes.request(`/${id}/mcp-servers`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const enable = (name: string) => agentRoutes.request(`/${id}/mcp-servers/${name}/enable`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ acceptUnpinned: true }) })
const storedNames = async () => (await readAgentConfig(id)).mcpServers.map(server => server.name).sort()
const seed = (mcpServers: unknown[]) => writeAgentConfig(id, agentConfigSchema.parse({ name: 'write', mcpServers }))

beforeAll(async () => {
    await mkdir(agentDir(id), { recursive: true })
    await writeAgentEnv(id, { GH_TOKEN: SECRET })
    await allowAgent(id, 'create')
})

beforeEach(async () => {
    await seed([])
})

describe('MCP config writers refuse a server whose launch would carry a secret', () => {
    it('PATCH stores the good upserts and refuses only the bad ones with 400, naming server and field and never the value', async () => {
        await seed([{ name: 'gone', command: '/bin/true' }])

        const res = await patch({ upsert: [leakyArg, leakyUrlArg, leakyUrl, good, unsetEnvRef], remove: ['gone'] })

        expect(res.status).toBe(HTTP_BAD_REQUEST)
        const body = (await res.json()) as { error: string; code?: string }
        expect(body.code).toBe('launch_refused_secret')
        expect(body.error).toContain('"leaky"')
        expect(body.error).toContain('arg 1')
        expect(body.error).toContain('"creds"')
        expect(body.error).toContain('"leakyurl"')
        expect(body.error).toContain('url')
        expect(body.error).not.toContain('"good"')
        expect(JSON.stringify(body)).not.toContain(SECRET)
        expect(await storedNames()).toEqual(['gone', 'good', 'later'])
    })

    it('PATCH renaming a working server to a refused entry keeps the old server and its sign-in', async () => {
        await seed([{ name: 'linear', url: 'https://example.com/mcp' }])
        await saveToken(id, 'linear', { accessToken: 'linear-access', obtainedAt: 1, origin: 'https://example.com' })

        const res = await patch({ remove: ['linear'], upsert: [{ name: 'linear2', url: `https://example.com/mcp?q=${SECRET}` }] })

        expect(res.status).toBe(HTTP_BAD_REQUEST)
        const body = (await res.json()) as { error: string; code?: string }
        expect(body.code).toBe('launch_refused_secret')
        expect(body.error).toContain('"linear2"')
        expect(body.error).toContain('url')
        expect(JSON.stringify(body)).not.toContain(SECRET)
        expect((await readAgentConfig(id)).mcpServers).toMatchObject([{ name: 'linear', url: 'https://example.com/mcp' }])
        expect(await loadToken(id, 'linear')).not.toBeNull()
    })

    it('PATCH renaming a server to an accepted entry removes the old name', async () => {
        await seed([{ name: 'gone', command: '/bin/true' }])

        const res = await patch({ remove: ['gone'], upsert: [good] })

        expect(res.status).toBe(HTTP_OK)
        expect(await storedNames()).toEqual(['good'])
    })

    it('PATCH of a good server succeeds while a bad server is already stored, and the stored row stays', async () => {
        await seed([leakyArg])

        const res = await patch({ upsert: [good] })

        expect(res.status).toBe(HTTP_OK)
        expect(await storedNames()).toEqual(['good', 'leaky'])
    })

    it('enable of a stored disabled server whose args hold a secret is refused and the row stays disabled', async () => {
        await seed([{ ...leakyArg, disabledReason: 'stdio_runtime_unpinned' }])

        const res = await enable('leaky')

        expect(res.status).toBe(HTTP_BAD_REQUEST)
        const body = (await res.json()) as { error: string; code?: string }
        expect(body.code).toBe('launch_refused_secret')
        expect(body.error).toContain('arg 1')
        expect(JSON.stringify(body)).not.toContain(SECRET)
        expect((await readAgentConfig(id)).mcpServers).toMatchObject([{ name: 'leaky', disabledReason: 'stdio_runtime_unpinned' }])
    })

    it('a stored bad row does not stop the good server on the same agent from launching', async () => {
        await seed([leakyArg, good])

        const prepared = await preparedMcpServers(await loadAgentFromDisk(id))

        expect(prepared.map(server => server.name)).toEqual(['good'])
    })
})

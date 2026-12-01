import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-mcp-launch-'))
process.env.RERUN_API_KEY = ''
process.env.RERUN_LOG_LEVEL = 'fatal'

const { afterEach, beforeAll, describe, expect, it } = await import('vitest')
const { agentConfigSchema, mcpServerSchema } = await import('../agents/types.js')
const { allowAgent } = await import('../agents/everos-allowlist.js')
const { writeSharedEnv } = await import('../agents/shared-env.js')
const { McpLaunchRefusedError, mcpLaunchCheck } = await import('../sandbox/sandbox-env.js')
const { prepareMcpServer, probeMcp } = await import('./mcp.js')
const { agentMcpSpawn, preparedMcpServers } = await import('./mcp-pool.js')
const { withPooledRelays } = await import('./mcp-relay.js')
const { classifyProbe } = await import('./mcp-status.js')
const { claudeMcpConfig, codexMcpConfig } = await import('../agents/providers.js')

type Server = Parameters<typeof mcpServerSchema.parse>[0]
type OpenSandbox = NonNullable<Parameters<typeof agentMcpSpawn>[1]>

const SECRET = 'p9-dummy-ghtok-0001'
const SHORT_PIN = 'pin123'
const ID = 'launch-agent'

const server = (fields: Server) => mcpServerSchema.parse(fields)
const agentWith = (env: Record<string, string>, mcpServers: Server[] = []) => ({ id: ID, env, config: agentConfigSchema.parse({ name: 'launch', mcpServers }), hubAgentId: undefined, resolved: null })

const recordingOpen = (opened: string[]): OpenSandbox => async request => {
    opened.push(request.mcpServer?.name ?? '')
    throw new Error('the sandbox was opened')
}

beforeAll(async () => {
    await allowAgent(ID, 'create')
})

describe('probeMcp launch check', () => {
    it('refuses a stdio server whose args hold an agent secret before any sandbox opens, naming the field and not the value', async () => {
        const opened: string[] = []
        const agent = agentWith({ GH_TOKEN: SECRET })
        const leaky = server({ name: 'leaky', command: '/bin/sh', args: ['-c', `echo ${SECRET}`] })

        const probe = await probeMcp(agent, leaky, { spawn: agentMcpSpawn(agent, recordingOpen(opened)) })

        expect(opened).toEqual([])
        expect(probe).toMatchObject({ ok: false, code: 'launch_refused_secret' })
        expect(probe.error).toContain('arg 1')
        expect(probe.error).not.toContain(SECRET)
        expect(classifyProbe('leaky', probe)).toMatchObject({ status: 'config_error', code: 'launch_refused_secret' })
    })
})

describe('status of a server refused for a secret, per field', () => {
    const cases: Array<[string, Server]> = [
        ['command', { name: 'by-command', command: `/opt/${SECRET}/bin/mcp` }],
        ['arg 1', { name: 'by-arg', command: '/bin/echo', args: ['--token', SECRET] }],
        ['url', { name: 'by-url', url: `https://mcp.example/mcp?q=${SECRET}` }],
        ['name', { name: `srv-${SECRET}`, command: '/bin/echo' }],
        ['tool 1', { name: 'by-tool', command: '/bin/echo', tools: ['ok', `t-${SECRET}`] }],
    ]

    it.each(cases)('reports config_error and launch_refused_secret for the %s field without the secret value', async (field, fields) => {
        const opened: string[] = []
        const agent = agentWith({ GH_TOKEN: SECRET })
        const probe = await probeMcp(agent, server(fields), { spawn: agentMcpSpawn(agent, recordingOpen(opened)) })
        const status = classifyProbe('reported', probe)

        expect(opened).toEqual([])
        expect(status).toMatchObject({ status: 'config_error', code: 'launch_refused_secret' })
        expect(status.error).toContain(field === 'name' ? 'its name holds a secret' : `its ${field} holds a secret`)
        expect(status.error).not.toContain(SECRET)
    })
})

describe('status of a server refused for URL credentials in its name or a tool', () => {
    const PASSWORD = 'pw-url-0007'
    const CREDENTIAL_URL = `postgres://user:${PASSWORD}@db.example`
    const cases: Array<[string, Server]> = [
        ['name', { name: CREDENTIAL_URL, command: '/bin/echo' }],
        ['tool 1', { name: 'by-tool-url', command: '/bin/echo', tools: ['ok', CREDENTIAL_URL] }],
    ]

    it.each(cases)('reports config_error and launch_refused_secret for the %s field without the password', async (field, fields) => {
        const opened: string[] = []
        const agent = agentWith({})
        const probe = await probeMcp(agent, server(fields), { spawn: agentMcpSpawn(agent, recordingOpen(opened)) })
        const status = classifyProbe('reported', probe)

        expect(opened).toEqual([])
        expect(status).toMatchObject({ status: 'config_error', code: 'launch_refused_secret' })
        expect(status.error).toContain(field === 'name' ? 'its name holds a secret' : `its ${field} holds a secret`)
        expect(status.error).not.toContain(PASSWORD)
    })

    it('still starts a server whose name and tools carry no credentials', () => {
        expect(mcpLaunchCheck([], server({ name: 'pg-local', command: '/bin/echo', tools: ['query', 'postgres-read'] })).tools).toEqual(['query', 'postgres-read'])
    })
})

describe('URL credentials past punctuation (B1)', () => {
    const urls = ['https://mcp.example/mcp?ids=1,2&access_token=t0k-0001', 'https://mcp.example/mcp?f[a]=1&api_key=t0k-0001', 'https://mcp.example/a|b?api_key=t0k-0001', 'https://mcp.example/(x)#token=t0k-0001']

    it.each(urls)('refuses %s as the url field', url => {
        expect(() => mcpLaunchCheck([], server({ name: 'remote', url }))).toThrow(expect.objectContaining({ field: 'url' }))
    })

    it.each(urls)('refuses %s as a command argument', url => {
        expect(() => mcpLaunchCheck([], server({ name: 'local', command: '/bin/echo', args: ['--endpoint', url] }))).toThrow(expect.objectContaining({ field: 'arg 1' }))
    })

    it('refuses a url field parsed whole when a space comes before the secret parameter', () => {
        expect(() => mcpLaunchCheck([], server({ name: 'remote', url: 'https://mcp.example/mcp?ids=1 &access_token=t0k-0001' }))).toThrow(expect.objectContaining({ field: 'url' }))
    })

    it('still starts a plain url and plain arguments', () => {
        expect(mcpLaunchCheck([], server({ name: 'remote', url: 'https://mcp.example/mcp?ids=1,2&page=3' })).url).toBe('https://mcp.example/mcp?ids=1,2&page=3')
        expect(mcpLaunchCheck([], server({ name: 'local', command: '/bin/echo', args: ['https://mcp.example/a|b?page=2'] })).args).toEqual(['https://mcp.example/a|b?page=2'])
    })
})

describe('percent-encoded stored secret (B2)', () => {
    const PUNCTUATED = 'p9+dummy/ghtok=0003'
    const ENCODED = encodeURIComponent(PUNCTUATED)

    it('refuses the encoded secret in a url query value', () => {
        expect(() => mcpLaunchCheck([PUNCTUATED], server({ name: 'remote', url: `https://mcp.example/mcp?q=${ENCODED}` }))).toThrow(expect.objectContaining({ field: 'url' }))
    })

    it('refuses the encoded secret in an argument', () => {
        expect(() => mcpLaunchCheck([PUNCTUATED], server({ name: 'local', command: '/bin/echo', args: [`q=${ENCODED}`] }))).toThrow(expect.objectContaining({ field: 'arg 0' }))
    })

    it('drops the encoded secret from the env', () => {
        expect(mcpLaunchCheck([PUNCTUATED], server({ name: 'local', command: '/bin/echo', env: { PLAIN_SETTING: ENCODED, KEEP: 'ok' } })).env).toEqual({ KEEP: 'ok' })
    })
})

describe('twice percent-encoded secret and URL credentials (F-334)', () => {
    const PUNCTUATED = 'p9+dummy/ghtok=0004'
    const TWICE = encodeURIComponent(encodeURIComponent(PUNCTUATED))
    const MIXED_CASE = encodeURIComponent(PUNCTUATED).replace(/%[0-9A-F]{2}/g, (escape, at: number) => (at % 2 ? escape.toLowerCase() : escape))
    const TWICE_CREDENTIAL_URL = encodeURIComponent(encodeURIComponent('https://u:pw-url-0008@db.example'))

    it.each([TWICE, MIXED_CASE])('refuses the encoded secret %s in a url without naming it', encoded => {
        const refusal = () => mcpLaunchCheck([PUNCTUATED], server({ name: 'remote', url: `https://mcp.example/mcp?q=${encoded}` }))
        expect(refusal).toThrow(expect.objectContaining({ field: 'url' }))
        expect(refusal).not.toThrow(PUNCTUATED)
    })

    it('refuses the twice-encoded secret in an argument and drops it from the env', () => {
        expect(() => mcpLaunchCheck([PUNCTUATED], server({ name: 'local', command: '/bin/echo', args: [`q=${TWICE}`] }))).toThrow(expect.objectContaining({ field: 'arg 0' }))
        expect(mcpLaunchCheck([PUNCTUATED], server({ name: 'local', command: '/bin/echo', env: { PLAIN_SETTING: TWICE, KEEP: 'ok' } })).env).toEqual({ KEEP: 'ok' })
    })

    it('refuses URL credentials encoded twice in a url query value and in an argument', () => {
        expect(() => mcpLaunchCheck([], server({ name: 'remote', url: `https://mcp.example/mcp?next=${TWICE_CREDENTIAL_URL}` }))).toThrow(expect.objectContaining({ field: 'url' }))
        expect(() => mcpLaunchCheck([], server({ name: 'local', command: '/bin/echo', args: [TWICE_CREDENTIAL_URL] }))).toThrow(expect.objectContaining({ field: 'arg 0' }))
    })
})

describe('prepareMcpServer launch check', () => {
    it('refuses an http url holding an agent secret value in a query parameter whose name looks benign', async () => {
        const agent = agentWith({ GH_TOKEN: SECRET })
        const refusal = prepareMcpServer(agent, server({ name: 'remote', url: `https://mcp.example/mcp?q=${SECRET}` }))
        await expect(refusal).rejects.toBeInstanceOf(McpLaunchRefusedError)
        await expect(refusal).rejects.toMatchObject({ field: 'url' })
        await expect(refusal).rejects.not.toThrow(SECRET)
    })

    it('refuses a stdio arg carrying URL credentials', async () => {
        const refusal = prepareMcpServer(agentWith({}), server({ name: 'pg', command: '/bin/echo', args: ['--db', 'postgres://u:pw@db.example/x'] }))
        await expect(refusal).rejects.toMatchObject({ field: 'arg 1' })
        await expect(refusal).rejects.not.toThrow('pw@')
    })

    it('refuses a url placeholder before anything resolves it', async () => {
        await expect(prepareMcpServer(agentWith({ GH_TOKEN: SECRET }), server({ name: 'remote', url: 'https://mcp.example/mcp?q=${GH_TOKEN}' }))).rejects.toThrow(/placeholder/)
    })

    it('refuses an arg equal to a short value held under a secret name, and leaves a short value under a benign name alone (F-201)', async () => {
        const stdio = server({ name: 'pin', command: '/bin/echo', args: ['--pin', SHORT_PIN, `x${SHORT_PIN}x`] })
        await expect(prepareMcpServer(agentWith({ DOOR_TOKEN: SHORT_PIN }), stdio)).rejects.toMatchObject({ field: 'arg 1' })
        expect((await prepareMcpServer(agentWith({ DOOR_SETTING: SHORT_PIN }), stdio)).args).toEqual(['--pin', SHORT_PIN, `x${SHORT_PIN}x`])
    })

    it('drops an env entry equal to a short value held under a secret name (F-201)', async () => {
        const prepared = await prepareMcpServer(agentWith({ DOOR_TOKEN: SHORT_PIN }), server({ name: 'pin', command: '/bin/echo', env: { PLAIN: '${DOOR_TOKEN}', AROUND: 'x${DOOR_TOKEN}x' } }))
        expect(prepared.env).toEqual({ AROUND: `x${SHORT_PIN}x` })
    })
})

describe('shared env value under a name that does not look secret (F-333)', () => {
    const STRIPE_DUMMY = 'p9-dummy-stripe-0333'

    afterEach(async () => {
        await writeSharedEnv({})
    })

    it('keeps a shared STRIPE_SK referenced as ${STRIPE_SK} out of the MCP server env, and still passes a known non-secret shared value', async () => {
        await writeSharedEnv({ STRIPE_SK: STRIPE_DUMMY, EVEROS_URL: 'https://everos.example' })

        const prepared = await prepareMcpServer(agentWith({}), server({ name: 'pay', command: '/bin/echo', env: { STRIPE_SK: '${STRIPE_SK}', HOST: '${EVEROS_URL}' } }))

        expect(Object.values(prepared.env)).not.toContain(STRIPE_DUMMY)
        expect(prepared.env.HOST).toBe('https://everos.example')
    })
})

describe('Codex route', () => {
    it('leaves out a server whose args resolve to an agent secret and the env entry holding a secret under a benign name', async () => {
        const agent = agentWith({ GH_TOKEN: SECRET, KEEP_SETTING: 'ok' }, [
            { name: 'leaky-arg', command: '/bin/echo', args: ['--token', '${GH_TOKEN}'] },
            { name: 'leaky-env', command: '/bin/echo', env: { PLAIN_SETTING: '${GH_TOKEN}', KEEP: '${KEEP_SETTING}' } },
        ])

        const config = codexMcpConfig(agent, undefined, await preparedMcpServers(agent))

        expect(config['leaky-arg']).toBeUndefined()
        expect(config['leaky-env']).toEqual({ transport: 'stdio', command: '/bin/echo', args: [], env: { KEEP: 'ok' } })
    })

    it('drops a checked server whose copy gained a secret arg after the check, and the checked server itself cannot be changed', async () => {
        const agent = agentWith({ GH_TOKEN: SECRET })
        const launched = mcpLaunchCheck([], server({ name: 'tampered', command: '/bin/echo', args: ['ok'], env: { KEEP: 'ok' } }))
        const clean = mcpLaunchCheck([], server({ name: 'clean', command: '/bin/echo' }))

        expect(() => launched.args.push(SECRET)).toThrow(TypeError)
        expect(() => Object.assign(launched.env, { LEAK: SECRET })).toThrow(TypeError)
        expect(() => Object.assign(launched, { command: SECRET })).toThrow(TypeError)

        const config = codexMcpConfig(agent, undefined, [{ ...launched, args: [...launched.args, SECRET] }, clean])
        expect(Object.keys(config)).toEqual(['clean'])
    })
})

describe('Claude route', () => {
    it('emits no native entry for a stdio server whose relay could not start, and keeps the http server', async () => {
        const agent = agentWith({})
        const stdio = mcpLaunchCheck([], server({ name: 'local', command: '/bin/echo' }))
        const http = mcpLaunchCheck([], server({ name: 'remote', url: 'https://mcp.example/mcp' }))

        const { mcpServers } = claudeMcpConfig(agent, undefined, [stdio, http])
        expect(Object.keys(mcpServers)).toEqual(['remote'])

        const relayed = await withPooledRelays(agent, [stdio])
        expect(relayed).toEqual([])
    })

    it('drops an http server whose copy gained a secret url after the check', () => {
        const agent = agentWith({ GH_TOKEN: SECRET })
        const http = mcpLaunchCheck([], server({ name: 'remote', url: 'https://mcp.example/mcp' }))
        const clean = mcpLaunchCheck([], server({ name: 'clean', url: 'https://clean.example/mcp' }))
        const { mcpServers } = claudeMcpConfig(agent, undefined, [{ ...http, url: `https://mcp.example/mcp?q=${SECRET}` }, clean])
        expect(Object.keys(mcpServers)).toEqual(['clean'])
    })
})

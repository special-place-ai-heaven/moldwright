import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import type { IncomingHttpHeaders, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { RunContext } from '../runtime/context.js'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-mcp-canary-'))
process.env.RERUN_API_KEY = ''

const { afterAll, beforeAll, beforeEach, describe, expect, it } = await import('vitest')
const { createServer } = await import('node:http')
const { randomUUID } = await import('node:crypto')
const { mkdir } = await import('node:fs/promises')
const { agentRoutes } = await import('../http/routes/agents.js')
const { agentConfigSchema } = await import('../agents/types.js')
const { writeAgentConfig } = await import('../agents/config-write.js')
const { writeAgentEnv, readAgentEnv } = await import('../agents/env.js')
const { writeSharedEnv } = await import('../agents/shared-env.js')
const { readAgentConfig } = await import('../agents/loader.js')
const { getAgent } = await import('../agents/registry.js')
const { agentDir, configPath } = await import('../config/paths.js')
const { writeFileAtomic } = await import('../lib/atomic-write.js')
const { saveToken } = await import('./mcp-auth.js')
const { probeMcp } = await import('./mcp.js')
const { agentMcpSpawn } = await import('./mcp-pool.js')
const { selfTools } = await import('./builtin/self.js')

type Seen = { method: string; path: string; headers: IncomingHttpHeaders }

const id = 'canary-agent'
const PROBE_TIMEOUT_MS = 3000
const canary = (label: string) => `${label}-${randomUUID()}`
const TOKEN = canary('token')
const SHARED = canary('shared')
const OWN = canary('own')
const INPUT = canary('input')

const hdrHeaders = { 'x-shared': '${SVC_SHARED_KEY}', 'x-own': '${SVC_OWN_KEY}', 'x-input': '${SVC_INPUT_KEY}' }
const headerCanaries = [
    ['x-shared', SHARED],
    ['x-own', OWN],
    ['x-input', INPUT],
] as const
const redirects = [302, 307, 308] as const

const seenA: Seen[] = []
const seenB: Seen[] = []
let originA = ''
let originB = ''
const servers: Server[] = []
const unfinishedHooks = new Set<symbol>()

const recorded = (hook: () => Promise<void>) => async () => {
    const run = Symbol('hook run')
    unfinishedHooks.add(run)
    await hook()
    unfinishedHooks.delete(run)
}

async function listen(seen: Seen[], answer: (path: string) => { status: number; headers: Record<string, string> }): Promise<string> {
    const server = createServer((req, res) => {
        seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers })
        req.resume()
        const reply = answer(req.url ?? '')
        res.writeHead(reply.status, reply.headers).end(reply.status === 401 ? '{"error":"unauthorized"}' : '')
    })
    servers.push(server)
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const unauthorized = { status: 401, headers: { 'content-type': 'application/json' } }

function headersCarrying(seen: Seen[], value: string): string[] {
    return [...new Set(seen.flatMap(request => Object.entries(request.headers).filter(([, header]) => String(header).includes(value)).map(([name]) => name)))].sort()
}

const entry = (name: string, url: string, headers: Record<string, string> = {}) => ({ name, transport: 'http' as const, url, args: [], env: {}, headers })

const patchServer = (name: string, url: string, headers: Record<string, string> = {}) =>
    agentRoutes.request(`/${id}/mcp-servers`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ upsert: [entry(name, url, headers)] }),
    })

const saveTokenForA = () => saveToken(id, 'svc', { accessToken: TOKEN, obtainedAt: Date.now(), origin: originA })

async function probeSaved(name: string) {
    const [config, env] = await Promise.all([readAgentConfig(id), readAgentEnv(id)])
    const [server] = config.mcpServers.filter(saved => saved.name === name)
    if (!server) throw new Error(`${name} is not configured`)
    return probeMcp({ id, env }, server, { spawn: agentMcpSpawn({ id, env, config }), timeoutMs: PROBE_TIMEOUT_MS })
}

async function register(name: string, url: string, headers: Record<string, string> = {}): Promise<string> {
    const ctx = { agent: await getAgent(id) } as unknown as RunContext
    const mcpRegister = selfTools(ctx).mcp_register
    if (!mcpRegister?.execute) throw new Error('mcp_register is not offered')
    return (await mcpRegister.execute({ name, transport: 'http', url, args: [], headers }, { toolCallId: 'c', messages: [] })) as string
}

beforeAll(async () => {
    originB = await listen(seenB, () => unauthorized)
    originA = await listen(seenA, path => {
        const code = /^\/redirect-(\d+)$/.exec(path)?.[1]
        return code ? { status: Number(code), headers: { location: `${originB}/mcp` } } : unauthorized
    })
    await mkdir(agentDir(id), { recursive: true })
    await writeAgentConfig(id, agentConfigSchema.parse({ name: 'canary', selfImprovement: { allowToolInstall: true } }))
    await writeSharedEnv({ SVC_SHARED_KEY: SHARED })
    await writeAgentEnv(id, { SVC_OWN_KEY: OWN })
    const keys = await agentRoutes.request(`/${id}/keys`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ set: { SVC_INPUT_KEY: INPUT } }),
    })
    expect(keys.status).toBe(200)
})

async function seedConfig(mcpServers: ReturnType<typeof entry>[]): Promise<void> {
    const config = agentConfigSchema.parse({ name: 'canary', selfImprovement: { allowToolInstall: true }, mcpServers })
    await writeFileAtomic(configPath(id), JSON.stringify(config, null, 4), { mode: 0o600 })
}

beforeEach(
    recorded(async () => {
        await seedConfig([entry('svc', `${originA}/mcp`)])
        await saveTokenForA()
        seenA.length = 0
        seenB.length = 0
    }),
)

afterAll(async () => {
    await Promise.all(
        servers.map(server => {
            server.closeAllConnections()
            return new Promise(done => server.close(done))
        }),
    )
})

describe('the token bound to origin A', () => {
    it('reaches A when svc points at A', async () => {
        await probeSaved('svc')
        expect(headersCarrying(seenA, TOKEN)).toEqual(['authorization'])
    })

    it('never reaches B once PATCH repoints svc to B and the token is bound to A again', async () => {
        expect((await patchServer('svc', `${originB}/mcp`)).status).toBe(200)
        await saveTokenForA()
        await probeSaved('svc')
        expect(seenB.length).toBeGreaterThan(0)
        expect(headersCarrying(seenB, TOKEN)).toEqual([])
    })

    it('never reaches B when mcp_register saves svc at B and the token is bound to A again', async () => {
        await register('svc', `${originB}/mcp`)
        const registerRequests = seenB.length
        expect(registerRequests).toBeGreaterThan(0)
        await saveTokenForA()
        await probeSaved('svc')
        expect(seenB.length).toBeGreaterThan(registerRequests)
        expect(headersCarrying(seenB, TOKEN)).toEqual([])
    })

    it.each(redirects)('reaches A but never B when A answers %i with a Location at B', async code => {
        expect((await patchServer('svc', `${originA}/redirect-${code}`)).status).toBe(200)
        await saveTokenForA()
        const probe = await probeSaved('svc')
        expect(headersCarrying(seenA.filter(request => request.path === `/redirect-${code}`), TOKEN)).toEqual(['authorization'])
        expect(seenB).toEqual([])
        expect(probe.ok).toBe(false)
    })
})

describe('header values of the shared env and the agent keys', () => {
    beforeEach(
        recorded(async () => {
            await seedConfig([entry('svc', `${originA}/mcp`), entry('hdr', `${originA}/mcp`, hdrHeaders)])
        }),
    )

    describe('when mcp_register targets B', () => {
        let reply: unknown
        beforeEach(
            recorded(async () => {
                reply = undefined
                reply = await register('hdr', `${originB}/mcp`, hdrHeaders)
            }),
        )

        it('runs mcp_register to a reply', () => {
            expect(typeof reply).toBe('string')
        })

        it.fails.each(headerCanaries)('never send %s to B', (_name, value) => {
            expect(headersCarrying(seenB, value)).toEqual([])
        })
    })

    describe('when PATCH repoints hdr to B', () => {
        let probed = false
        beforeEach(
            recorded(async () => {
                probed = false
                await patchServer('hdr', `${originB}/mcp`, hdrHeaders)
                await probeSaved('hdr')
                probed = true
            }),
        )

        it('probes the saved hdr config', () => {
            expect(probed).toBe(true)
        })

        it.fails.each(headerCanaries)('never send %s to B', (_name, value) => {
            expect(headersCarrying(seenB, value)).toEqual([])
        })
    })

    afterAll(() => {
        expect(unfinishedHooks.size).toBe(0)
    })
})

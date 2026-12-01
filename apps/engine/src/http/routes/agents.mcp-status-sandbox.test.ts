import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'
import { vi } from 'vitest'

const EXECUTABLE = 0o755
process.env.RERUN_DATA_DIR = realpathSync(mkdtempSync(resolve(tmpdir(), 'rerun-mcp-status-sbx-')))
process.env.RERUN_LOG_LEVEL = 'fatal'
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-mcp-status-sbx-bin-'))
const script = (name: string, body: string): string => {
    const path = resolve(fakeBin, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: EXECUTABLE })
    return path
}
script('getent', `file="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2`)
writeFileSync(resolve(fakeBin, 'passwd'), 'coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n')
writeFileSync(resolve(fakeBin, 'group'), 'coworker:x:10002:\n')
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`

const mocks = vi.hoisted(() => ({
    connectionValue: 'p9-dummy-conn-0001',
    childEnvs: [] as Record<string, string>[],
    deps: {} as { status?: () => { available: true; checkedAt: string }; launcher?: string; runRoot?: string },
}))
mocks.deps = {
    status: () => ({ available: true, checkedAt: '2026-12-01T00:00:00.000Z' }),
    launcher: script('launcher-passthrough', 'shift 7\nexec "$@"'),
    runRoot: mkdtempSync('/tmp/mw-sbx-'),
}

vi.mock('node:fs/promises', async importOriginal => ({
    ...(await importOriginal<typeof import('node:fs/promises')>()),
    lchown: async () => {},
    chown: async () => {},
}))

vi.mock('../../agents/availability.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../../agents/availability.js')>()),
    resolveConfiguredModel: async () => ({ connection: { id: 'conn', config: { provider: 'anthropic' }, env: { ANTHROPIC_API_KEY: mocks.connectionValue } }, provider: 'anthropic', model: 'claude' }),
}))

vi.mock('../../sandbox/sandbox-exec.js', async importOriginal => {
    const real = await importOriginal<typeof import('../../sandbox/sandbox-exec.js')>()
    return { ...real, openSandbox: (request: Parameters<typeof real.openSandbox>[0], deps?: Parameters<typeof real.openSandbox>[1]) => real.openSandbox(request, { ...deps, ...mocks.deps }) }
})

vi.mock('../../tools/mcp.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../../tools/mcp.js')>()),
    probeMcp: async (_agentId: string, server: import('../../agents/types.js').McpServer, _env: Record<string, string>, options: { spawn: import('../../tools/mcp.js').McpSpawn }) => {
        const sandbox = await options.spawn.sandbox(server)
        try {
            mocks.childEnvs.push(sandbox.env({ ...options.spawn.env, ...server.env }))
        } finally {
            await sandbox.close()
        }
        return { ok: true, transport: 'stdio', toolNames: [] }
    },
}))

const { describe, expect, it } = await import('vitest')
const { mkdir } = await import('node:fs/promises')
const { agentRoutes } = await import('./agents.js')
const { agentConfigSchema } = await import('../../agents/types.js')
const { writeAgentConfig } = await import('../../agents/config-write.js')
const { agentDir } = await import('../../config/paths.js')

const id = 'statussbxagent'

describe('GET /agents/:id/mcp-servers/status sandbox', () => {
    it('keeps the agent connection secret out of a stdio server it probes, even under a benign name', async () => {
        await mkdir(agentDir(id), { recursive: true })
        const server = { name: 'local', command: '/bin/sh', args: ['-c', 'exit 0'], env: { LOOKS_FINE: mocks.connectionValue, PLAIN: 'ok' } }
        await writeAgentConfig(id, agentConfigSchema.parse({ name: 'status', mcpServers: [server] }))

        const res = await agentRoutes.request(`/${id}/mcp-servers/status`)

        expect(res.status).toBe(200)
        expect(mocks.childEnvs).toHaveLength(1)
        const env = mocks.childEnvs[0]!
        expect(env.PLAIN).toBe('ok')
        expect(env.LOOKS_FINE).toBeUndefined()
        expect(env.MW_SBX_SPEC).not.toContain('env LOOKS_FINE')
        expect(Object.values(env)).not.toContain(mocks.connectionValue)
    })
})

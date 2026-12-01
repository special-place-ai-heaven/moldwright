import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { vi } from 'vitest'

const sbx = vi.hoisted(() => {
    const root = `${process.env.TMPDIR ?? '/tmp'}/rerun-cli-sbx-${process.pid}`
    return { root, launcher: `${root}/bin/launcher`, runRoot: `${root}/run`, available: true, codex: [] as Array<Record<string, any>> }
})

vi.mock('./status.js', () => ({
    sandboxStatus: () => (sbx.available ? { available: true, checkedAt: '2026-12-01T00:00:00.000Z' } : { available: false, code: 'selftest_failed', reason: 'x', checkedAt: '2026-12-01T00:00:00.000Z' }),
}))

vi.mock('./sandbox-exec.js', async importOriginal => {
    const actual = await importOriginal<typeof import('./sandbox-exec.js')>()
    return { ...actual, openSandbox: (request: any, deps?: any) => actual.openSandbox(request, { launcher: sbx.launcher, runRoot: sbx.runRoot, ...deps }) }
})

vi.mock('../datadir/permissions.js', async importOriginal => ({ ...(await importOriginal<typeof import('../datadir/permissions.js')>()), prepareSandboxRoot: async () => true }))

vi.mock('node:fs/promises', async importOriginal => ({ ...(await importOriginal<typeof import('node:fs/promises')>()), chown: async () => {}, lchown: async () => {} }))

vi.mock('ai-sdk-provider-codex-cli', async importOriginal => {
    const actual = await importOriginal<typeof import('ai-sdk-provider-codex-cli')>()
    return {
        ...actual,
        createCodexExec: (options: any) => (sbx.codex.push(options.defaultSettings), actual.createCodexExec(options)),
        createCodexAppServer: (options: any) => (sbx.codex.push(options.defaultSettings), actual.createCodexAppServer(options)),
    }
})

const EXECUTABLE = 0o755
const dataDir = realpathSync(mkdtempSync(resolve(tmpdir(), 'rerun-cli-sbx-data-')))
process.env.RERUN_DATA_DIR = dataDir
process.env.RERUN_LOG_LEVEL = 'fatal'
const marks = resolve(sbx.root, 'marks')
for (const dir of [resolve(sbx.root, 'bin'), sbx.runRoot, marks]) mkdirSync(dir, { recursive: true })
const mark = (name: string) => resolve(marks, name)
const fakeCodex = resolve(sbx.root, 'bin', 'codex')
writeFileSync(fakeCodex, `#!/bin/sh\necho x >> "${mark('codex.spawns')}"\nexit 1\n`, { mode: EXECUTABLE })
process.env.RERUN_CODEX_PATH = fakeCodex
writeFileSync(
    sbx.launcher,
    [
        '#!/bin/sh',
        `M="${marks}"`,
        'echo x >> "$M/launcher.spawns"',
        'for a in "$@"; do printf "%s\\0" "$a"; done > "$M/argv"',
        'env -0 > "$M/env"',
        'case $(cat "$M/mode") in',
        "  refuse) echo 'mw-sbx: refused: spec: x' >&2; exit 125;;",
        "  bwrap) echo 'bwrap: Race condition binding dirfd' >&2; exit 1;;",
        "  fail) echo 'boom' >&2; exit 3;;",
        '  refresh) cat "$M/auth" > "$CODEX_HOME/auth.json"; echo "planted_key = true" >> "$CODEX_HOME/config.toml"; exit 0;;',
        '  *) exit 0;;',
        'esac',
        '',
    ].join('\n'),
    { mode: EXECUTABLE },
)

const { beforeAll, beforeEach, describe, expect, it } = await import('vitest')
const { generateText, tool } = await import('ai')
const { z } = await import('zod')
const { SANDBOX_UNAVAILABLE } = await import('@moldwright/contracts')
const { agentConfigSchema } = await import('../agents/types.js')
const { modelFor, resolveModel } = await import('../agents/providers.js')
const { visionTools } = await import('../tools/builtin/vision.js')
const { classifyProviderError } = await import('../runtime/provider-errors.js')
const { workspaceDir } = await import('../config/paths.js')

const AGENT_ID = 'cli-agent'
const CONNECTION_ID = 'codex-cnx'
const ACCOUNT = 'acct-1'
const T0 = '2026-12-01T10:00:00.000Z'
const T1 = '2026-12-01T11:00:00.000Z'
const config = agentConfigSchema.parse({ name: 'cli', tools: { shared: false } })
const codexConnection = { id: CONNECTION_ID, env: {}, config: { provider: 'codex' } }
const agentOn = (provider: 'claude' | 'codex') => ({ id: AGENT_ID, env: {}, config, resolved: { provider, model: provider === 'claude' ? 'opus' : 'gpt-5.5', connection: provider === 'codex' ? codexConnection : null } }) as any
const connectionHome = resolve(dataDir, 'connections', CONNECTION_ID, '.codex')
const connectionAuth = resolve(connectionHome, 'auth.json')
const projectedHome = resolve(dataDir, 'sbx-home', AGENT_ID, `codex-${CONNECTION_ID}`)
const wrapper = resolve(dataDir, 'engine-bin', 'codex')
const spawns = (name: string) => (existsSync(mark(name)) ? readFileSync(mark(name), 'utf8').split('\n').length - 1 : 0)
const argv = () => readFileSync(mark('argv'), 'utf8').split('\0').slice(0, -1)
const launcherEnv = () => Object.fromEntries(readFileSync(mark('env'), 'utf8').split('\0').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
const tokenNames = (env: Record<string, string>) => [...Object.keys(env), ...(env.MW_SBX_SPEC ?? '').split('\n').filter(line => line.startsWith('env ')).map(line => line.slice(4))].filter(name => /_(TOKEN|KEY|SECRET)$|API_KEY|^(OPENAI|ANTHROPIC)_/.test(name))
const mode = (value: string) => writeFileSync(mark('mode'), value)
const failure = (run: Promise<unknown>) => run.then(() => null, (err: unknown) => err as Error)
const auth = (accountId: string, lastRefresh: string, token: string, extra: Record<string, unknown> = {}) => JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: `id-${token}`, access_token: `access-${token}`, refresh_token: `refresh-${token}`, account_id: accountId }, last_refresh: lastRefresh, ...extra })
const vision = () => (visionTools({ agent: agentOn('claude'), sessionId: 's', logger: { warn() {} } } as never).vision_analyze as any).execute({ imagePath: 'shot.png', prompt: 'what is it' }, { toolCallId: 'v', messages: [] })
const claudeTurn = () => generateText({ model: resolveModel(agentOn('claude')).model, prompt: 'hi', maxRetries: 0 })
const codexOneShot = () => generateText({ model: modelFor(agentOn('codex')), prompt: 'hi', maxRetries: 0 })
const codexTurn = async () => {
    const resolved = resolveModel(agentOn('codex'))
    try {
        return await generateText({ model: resolved.model, prompt: 'hi', maxRetries: 0 })
    } finally {
        await resolved.close()
    }
}

beforeAll(async () => {
    const { allowAgent } = await import('../agents/everos-allowlist.js')
    await allowAgent(AGENT_ID, 'create')
    mkdirSync(workspaceDir(AGENT_ID), { recursive: true })
    mkdirSync(resolve(dataDir, 'sbx-home'), { recursive: true })
    mkdirSync(connectionHome, { recursive: true })
    writeFileSync(resolve(workspaceDir(AGENT_ID), 'shot.png'), 'png')
})

beforeEach(() => {
    sbx.available = true
    sbx.codex.length = 0
    mode('ok')
    for (const path of [connectionAuth, ...(existsSync(projectedHome) ? [resolve(projectedHome, 'auth.json')] : [])]) writeFileSync(path, auth(ACCOUNT, T0, 'old'), { mode: 0o600 })
})

describe('Claude runs and vision spawn only through the launcher (U2)', () => {
    it('a Claude run and a vision call both run the CLI as the launcher argv, in the workspace, with the sandbox env', async () => {
        vi.stubEnv('RERUN_HUB_TOKEN', 'hub-secret')
        try {
            await failure(claudeTurn())
            const run = argv()
            expect(run.slice(0, 3)).toEqual(['--', '/bin/sh', '-c'])
            expect(run[4]).toBe('mw-sbx')
            expect(run.slice(5, 7)).toEqual([launcherEnv().MW_SBX_SPEC!.split('\n').find(line => line.startsWith(`ro ${sbx.runRoot}/`))!.slice(3), ''])
            expect(run[7]).toMatch(/claude/)
            expect(run.slice(8)).toEqual(expect.arrayContaining(['--output-format', 'stream-json']))
            const env = launcherEnv()
            expect([env.HOME, env.MW_SBX_SPEC?.split('\n').at(-1), env.RERUN_HUB_TOKEN]).toEqual(['/tmp/home', `cwd ${workspaceDir(AGENT_ID)}`, undefined])
            expect(tokenNames(env)).toEqual([])
            const before = spawns('launcher.spawns')
            await vision()
            expect(spawns('launcher.spawns')).toBe(before + 1)
            expect(argv().slice(0, 3)).toEqual(['--', '/bin/sh', '-c'])
            expect(argv()[7]).toMatch(/claude/)
            expect(tokenNames(launcherEnv())).toEqual([])
        } finally {
            vi.unstubAllEnvs()
        }
    })

    it('with the sandbox unavailable, a Claude run fails as SANDBOX_UNAVAILABLE and vision answers the refusal, spawning nothing', async () => {
        sbx.available = false
        const before = spawns('launcher.spawns')
        const err = await failure(claudeTurn())
        expect(err?.message).toContain(`${SANDBOX_UNAVAILABLE}: the sandbox check failed`)
        expect(classifyProviderError('claude', err)).toBe('sandbox_unavailable')
        expect(await vision()).toEqual({ error: `${SANDBOX_UNAVAILABLE}: the sandbox check failed`, errorCode: 'sandbox_unavailable', sandboxReason: 'selftest_failed' })
        expect(spawns('launcher.spawns')).toBe(before)
    })

    it.each([
        ['refuse', true],
        ['bwrap', true],
        ['fail', false],
    ])('a Claude CLI launch that exits as %s is spawned once, and is SANDBOX_UNAVAILABLE only on a launcher refusal', async (exit, refused) => {
        mode(exit)
        const before = spawns('launcher.spawns')
        const err = await failure(claudeTurn())
        expect(spawns('launcher.spawns')).toBe(before + 1)
        expect(err?.message.includes(`${SANDBOX_UNAVAILABLE}: the sandbox launcher refused the command`)).toBe(refused)
    })
})

describe('Codex exec and app-server spawn only through the engine wrapper (C3)', () => {
    it('exec and app-server settings carry the wrapper and a CODEX_HOME under sbx-home, never the connection home', async () => {
        await failure(codexOneShot())
        const bridged = { ping: tool({ description: 'ping', inputSchema: z.object({}), execute: async () => 'pong' }) }
        const resolved = resolveModel(agentOn('codex'), undefined, bridged)
        await failure(generateText({ model: resolved.model, prompt: 'hi', maxRetries: 0 }))
        await resolved.close()
        expect(sbx.codex).toHaveLength(2)
        for (const settings of sbx.codex) {
            expect(settings.codexPath).toBe(wrapper)
            expect(settings.env.CODEX_HOME).toBe(projectedHome)
        }
        const env = launcherEnv()
        const appServerArgv = argv()
        const unconnected = agentOn('codex')
        await failure(generateText({ model: modelFor({ ...unconnected, resolved: { ...unconnected.resolved, connection: null } }), prompt: 'hi', maxRetries: 0 }))
        expect(sbx.codex[2]!.env.CODEX_HOME).toBe(resolve(dataDir, 'sbx-home', AGENT_ID, 'codex-rerun'))
        expect(spawns('codex.spawns')).toBe(0)
        expect(env.CODEX_HOME).toBe(projectedHome)
        expect(env.MW_SBX_SPEC!.split('\n')).toContain(`rw ${projectedHome}`)
        expect(env.MW_SBX_SPEC).not.toContain(connectionHome)
        expect(appServerArgv.slice(7, 9)).toEqual([fakeCodex, 'app-server'])
        const bridge = sbx.codex[1]!.mcpServers.rerun
        expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        expect(appServerArgv.slice(5, 7)).toEqual([env.MW_SBX_SPEC!.split('\n').find(line => line.startsWith(`ro ${sbx.runRoot}/`))!.slice(3), new URL(bridge.url).port])
        expect(Object.keys(env).filter(name => name.startsWith('SBX_'))).toEqual([])
        expect(env.RERUN_HUB_TOKEN).toBeUndefined()
        expect(tokenNames(env)).toEqual([])
    })

    it('with the sandbox unavailable, a Codex turn fails with SANDBOX_UNAVAILABLE and nothing is spawned', async () => {
        sbx.available = false
        const before = spawns('launcher.spawns')
        for (const err of [await failure(codexTurn()), await failure(codexOneShot())]) {
            expect(err?.message).toContain(`${SANDBOX_UNAVAILABLE}: the sandbox check failed`)
            expect(classifyProviderError('codex', err)).toBe('sandbox_unavailable')
        }
        expect([spawns('launcher.spawns') - before, spawns('codex.spawns')]).toEqual([0, 0])
    })

    it.each([
        ['refuse', true],
        ['bwrap', true],
        ['fail', false],
    ])('a Codex launch that exits as %s is spawned once and never rerun, and is SANDBOX_UNAVAILABLE only on a launcher refusal', async (exit, refused) => {
        mode(exit)
        for (const turn of [codexOneShot, codexTurn]) {
            const before = spawns('launcher.spawns')
            const err = await failure(turn())
            expect(spawns('launcher.spawns')).toBe(before + 1)
            expect(err?.message.includes(`${SANDBOX_UNAVAILABLE}: the sandbox launcher refused the command`)).toBe(refused)
        }
        expect(spawns('codex.spawns')).toBe(0)
    })

    it.each([
        ['a newer refresh of the same account is written back, token fields only', ACCOUNT, T1, true],
        ['another account is ignored', 'acct-2', T1, false],
        ['an older refresh is ignored', ACCOUNT, '2026-12-01T09:00:00.000Z', false],
    ])('token write-back: %s', async (_, accountId, lastRefresh, accepted) => {
        mode('refresh')
        writeFileSync(mark('auth'), auth(accountId, lastRefresh, 'new', { planted_key: 'x' }))
        await failure(codexOneShot())
        expect(JSON.parse(readFileSync(connectionAuth, 'utf8'))).toEqual(JSON.parse(accepted ? auth(ACCOUNT, T1, 'new') : auth(ACCOUNT, T0, 'old')))
        expect(existsSync(resolve(connectionHome, 'config.toml'))).toBe(false)
        expect(readFileSync(resolve(projectedHome, 'config.toml'), 'utf8')).toContain('planted_key')
        mode('ok')
        await failure(codexOneShot())
        expect(readFileSync(resolve(projectedHome, 'config.toml'), 'utf8')).not.toContain('planted_key')
    })
})

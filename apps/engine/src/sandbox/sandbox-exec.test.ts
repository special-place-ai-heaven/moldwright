import { constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { connect, createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { vi } from 'vitest'

const EXECUTABLE = 0o755
const RUN_DIR_MODE = 0o750
const MODE_BITS = 0o7777
const COWORKER_GID = 10002
const KEEP_OWNER = -1
const BRIDGE_PORT = 4100
const PRELUDE_WAIT_MS = 10_000
const SUN_PATH_MAX = 108
const DEEP_SEGMENT = 120
const dataDir = realpathSync(mkdtempSync(resolve(tmpdir(), 'rerun-sbx-exec-')))
const workTree = resolve(dataDir, 'work', 'wt')
process.env.RERUN_DATA_DIR = dataDir
process.env.RERUN_FS_EXTRA_ROOTS = workTree
process.env.RERUN_LOG_LEVEL = 'fatal'
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-sbx-exec-bin-'))
const marks = mkdtempSync(resolve(tmpdir(), 'rerun-sbx-exec-marks-'))
const runRoot = mkdtempSync('/tmp/mw-sbx-')
const script = (name: string, body: string): string => {
    const path = resolve(fakeBin, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: EXECUTABLE })
    return path
}
script('getent', `file="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2`)
writeFileSync(resolve(fakeBin, 'passwd'), 'coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n')
writeFileSync(resolve(fakeBin, 'group'), 'coworker:x:10002:\n')
script('npm', `touch "${marks}/npm-ran"`)
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`

const spawnLog = (name: string) => resolve(marks, `${name}.spawns`)
const launcher = (name: string, body: string) => script(name, `echo x >> "${spawnLog(name)}"\n${body}`)
const spawns = (name: string) => (existsSync(spawnLog(name)) ? readFileSync(spawnLog(name), 'utf8').split('\n').length - 1 : 0)
const passthroughLauncher = launcher('launcher-passthrough', 'shift 7\nexec "$@"')
const markingLauncher = script('launcher-marking', `touch "${marks}/launcher-ran"`)
const refusingLauncher = launcher('launcher-refusing', `echo 'mw-sbx: refused: spec: x' >&2\nexit 125`)
const bwrapLauncher = launcher('launcher-bwrap', `echo 'bwrap: Race condition binding dirfd' >&2\nexit 1`)
const socatLog = resolve(marks, 'socat.log')
const preludeHome = resolve(marks, 'home')
const socatBin = mkdtempSync(resolve(tmpdir(), 'rerun-sbx-exec-socat-'))
writeFileSync(resolve(socatBin, 'socat'), `#!/bin/sh\necho "$@" >> "${socatLog}"\n`, { mode: EXECUTABLE })
const preludeLauncher = script('launcher-prelude', `shift\nexec env HOME="${preludeHome}" PATH="${socatBin}:/usr/bin:/bin" "$@"`)

const owners = vi.hoisted(() => ({ chown: [] as Array<[string, number, number]> }))
vi.mock('node:fs/promises', async importOriginal => ({
    ...(await importOriginal<typeof import('node:fs/promises')>()),
    lchown: async () => {},
    chown: async (path: string, uid: number, gid: number) => {
        owners.chown.push([String(path), uid, gid])
    },
}))

const { afterAll, beforeAll, beforeEach, describe, expect, it } = await import('vitest')

afterAll(() => rmSync(runRoot, { recursive: true, force: true }))

const { lstat, open, stat } = await import('node:fs/promises')
const { SANDBOX_UNAVAILABLE } = await import('@moldwright/contracts')
const { agentConfigSchema } = await import('../agents/types.js')
const { mcpCwdDir, workspaceDir } = await import('../config/paths.js')
const { HostBreaker } = await import('../tools/host-breaker.js')
const { shellTools } = await import('../tools/builtin/shell.js')
const { selfTools } = await import('../tools/builtin/self.js')
const { probeMcp } = await import('../tools/mcp.js')
const { agentMcpSpawn } = await import('../tools/mcp-pool.js')
const { classifyProbe } = await import('../tools/mcp-status.js')
const { EVEROS_MCP_SERVER } = await import('../tools/mcp-everos.js')
const { openSandbox } = await import('./sandbox-exec.js')
const { agentProcessEnv } = await import('../agents/process-env.js')
const { sessionLabels } = await import('../agents/session-labels.js')
const { withEngineOwnedEnv } = await import('../lib/child-env.js')
const execFileAsync = promisify(execFile) as unknown as Runner

type Status = NonNullable<NonNullable<Parameters<typeof openSandbox>[1]>['status']>
type Runner = NonNullable<Parameters<typeof shellTools>[1]>

const AGENT_ID = 'sbx-agent'
const SANDBOX_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const aclTools = spawnSync('getfacl', ['--version']).status === 0
const available: Status = () => ({ available: true, checkedAt: '2026-12-01T00:00:00.000Z' })
const failedCheck: Status = () => ({ available: false, code: 'selftest_failed', reason: 'the launcher refused: mw-sbx: refused: spec: /data/agents/sbx-agent/.env', checkedAt: '2026-12-01T00:00:00.000Z' })
const agent = { id: AGENT_ID, env: {}, resolved: null, config: agentConfigSchema.parse({ name: 'sbx', tools: { shell: true, shared: false }, selfImprovement: { allowToolInstall: true } }) }
const options = { toolCallId: 'c', messages: [] }
const workspace = workspaceDir(AGENT_ID)
const job = resolve(workTree, 'acme+app', '12-fix')
const legacyJob = resolve(workTree, 'acme+app', '13-old')
const mark = (name: string) => resolve(marks, name)
const opener = (deps: Parameters<typeof openSandbox>[1]) => (request: Parameters<typeof openSandbox>[0]) => openSandbox(request, { runRoot, ...deps })
const ctxWith = (lineage?: { jobRef: string }) => ({ agent, sessionId: 's', logger: { warn() {} }, hostBreaker: new HostBreaker(), lineage }) as never
const shell = (open: ReturnType<typeof opener>, command: string, run?: Runner) => (shellTools(ctxWith(), run, open).shell_exec as any).execute({ command, timeoutMs: 10_000 }, options) as Promise<string>
const specLines = (env: Record<string, string>) => env.MW_SBX_SPEC!.split('\n')
const spawning = () => vi.fn<Runner>((file, args, opts) => execFileAsync(file, args, opts))
const refusal = (sandboxReason: string, reason: string) => ({ error: `${SANDBOX_UNAVAILABLE}: ${reason}`, errorCode: 'sandbox_unavailable', sandboxReason })
const shellIn = (lineage: { jobRef: string } | undefined, open: ReturnType<typeof opener>, run: Runner) => (shellTools(ctxWith(lineage), run, open).shell_exec as any).execute({ command: `touch "${mark('job-ran')}"`, timeoutMs: 10_000 }, options) as Promise<unknown>
const LAUNCHER_REFUSED = 'the sandbox launcher refused the command'

beforeAll(async () => {
    const { allowAgent } = await import('../agents/everos-allowlist.js')
    await allowAgent(AGENT_ID, 'create')
    for (const dir of [workspace, mcpCwdDir(AGENT_ID), resolve(dataDir, 'tools', 'bin'), resolve(job, '.git'), legacyJob]) mkdirSync(dir, { recursive: true })
    writeFileSync(resolve(job, '.git', 'config'), '[core]\n')
    writeFileSync(resolve(legacyJob, '.git'), 'gitdir: /elsewhere\n')
})

beforeEach(() => {
    owners.chown.length = 0
})

describe('fail-closed (C5a)', () => {
    it('shell_exec, tool_install and a stdio MCP connect refuse with a fixed reason and spawn nothing while the sandbox is unavailable', async () => {
        const open = opener({ status: failedCheck, launcher: markingLauncher })
        const refused = refusal('selftest_failed', 'the sandbox check failed')

        expect(await shell(open, `touch "${mark('shell-ran')}"`)).toEqual(refused)
        expect(await (selfTools(ctxWith(), open).tool_install as any).execute({ packages: ['left-pad'] }, options)).toEqual(refused)
        const server = { name: 'local', command: '/usr/bin/touch', args: [mark('mcp-ran')], env: {}, headers: {} }
        const probe = await probeMcp({ id: AGENT_ID, env: {} }, server, { spawn: agentMcpSpawn(agent, open) })
        expect(classifyProbe('local', probe)).toMatchObject({ status: 'config_error', error: refused.error })
        expect(await (selfTools(ctxWith(), open).mcp_register as any).execute({ ...server, headers: {} }, options)).toBe(`${refused.error}\nNothing was saved.`)

        expect(['shell-ran', 'npm-ran', 'mcp-ran', 'launcher-ran'].filter(name => existsSync(mark(name)))).toEqual([])
        expect(readdirSync(runRoot)).toEqual([])
    })
})

describe.skipIf(!aclTools)('exit contract (GROVE-18db2)', () => {
    it.each([
        ['exits 125 with its refusal line first', refusingLauncher, 'launcher-refusing'],
        ['exits 1 with a bwrap line first', bwrapLauncher, 'launcher-bwrap'],
    ])('a launcher that %s is SANDBOX_UNAVAILABLE, spawned once, and nothing else ran', async (_, path, name) => {
        const run = spawning()
        const result = await shell(opener({ status: available, launcher: path }), `touch "${mark('refused-ran')}"`, run)
        expect(result).toEqual(refusal('launcher_refused', LAUNCHER_REFUSED))
        expect(JSON.stringify(result)).not.toContain('/')
        expect(run).toHaveBeenCalledTimes(1)
        expect(run.mock.calls[0]![0]).toBe(path)
        expect(spawns(name)).toBe(1)
        expect(existsSync(mark('refused-ran'))).toBe(false)
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('a launcher that is not installed is launcher_missing and runs nothing', async () => {
        const run = spawning()
        expect(await shell(opener({ status: available, launcher: resolve(fakeBin, 'missing-launcher') }), `touch "${mark('missing-ran')}"`, run)).toEqual(refusal('launcher_missing', 'the sandbox launcher is not installed'))
        expect(run).toHaveBeenCalledTimes(1)
        expect(existsSync(mark('missing-ran'))).toBe(false)
    })

    it.each([
        ['exits 3', 'echo boom >&2; exit 3'],
        ['exits 125 with another first line', "echo hello >&2; echo 'mw-sbx: refused: x' >&2; exit 125"],
        ['exits 1 with another first line', "echo oops >&2; echo 'bwrap: x' >&2; exit 1"],
        ['exits 127', 'exit 127'],
    ])('a command that %s is its own failure, spawned once and never rerun', async (_, command) => {
        const run = spawning()
        const before = spawns('launcher-passthrough')
        expect(await shell(opener({ status: available, launcher: passthroughLauncher }), command, run)).toMatch(/^Command failed: /)
        expect(run).toHaveBeenCalledTimes(1)
        expect(run.mock.calls[0]![0]).toBe(passthroughLauncher)
        expect(spawns('launcher-passthrough') - before).toBe(1)
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('a stdio MCP server is SANDBOX_UNAVAILABLE only on the launcher refusal, and spawned once', async () => {
        const server = (script: string) => ({ name: 'local', command: '/bin/sh', args: ['-c', script], env: {}, headers: {} })
        const probe = (path: string, script: string) => probeMcp({ id: AGENT_ID, env: {} }, server(script), { spawn: agentMcpSpawn(agent, opener({ status: available, launcher: path })) })
        const refused = await probe(refusingLauncher, 'exit 0')
        expect(refused.error).toBe(refusal('launcher_refused', LAUNCHER_REFUSED).error)
        expect(spawns('launcher-refusing')).toBeGreaterThan(0)
        const before = spawns('launcher-passthrough')
        const own = await probe(passthroughLauncher, "echo hello >&2; echo 'mw-sbx: refused: x' >&2; exit 125")
        expect(own.ok).toBe(false)
        expect(own.error).not.toMatch(new RegExp(`^${SANDBOX_UNAVAILABLE}`))
        expect(spawns('launcher-passthrough') - before).toBe(1)
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('a stdio MCP server that answers connects through the launcher, lists its tools and is closed', async () => {
        const answer = [
            "require('readline').createInterface({ input: process.stdin }).on('line', line => {",
            '  const m = JSON.parse(line); if (m.id === undefined) return',
            "  const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } : { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }",
            "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n')",
            '})',
        ].join('\n')
        const server = { name: 'local', command: process.execPath, args: ['-e', answer], env: {}, headers: {} }
        const probe = await probeMcp({ id: AGENT_ID, env: {} }, server, { spawn: agentMcpSpawn(agent, opener({ status: available, launcher: passthroughLauncher })), timeoutMs: 10_000 })
        expect(probe).toEqual({ ok: true, transport: 'stdio', toolNames: ['ping'] })
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('the prelude starts the egress relay, waits a bounded time, then runs the command', async () => {
        const result = await shell(opener({ status: available, launcher: preludeLauncher }), 'echo ran; echo "$HOME $SBX_RUN_DIR"')
        expect(result).toBe(`ran\n${preludeHome} \n`)
        expect(readFileSync(socatLog, 'utf8')).toMatch(new RegExp(`^TCP-LISTEN:3128,bind=127\\.0\\.0\\.1,reuseaddr,fork UNIX-CONNECT:${runRoot}/s-[0-9a-f]{16}/egress\\.sock\\n$`))
        expect(existsSync(preludeHome)).toBe(true)
    }, PRELUDE_WAIT_MS)

    it('the prelude takes the run dir and the bridge ports as argv, never from the env, and starts a relay for each', async () => {
        writeFileSync(socatLog, '')
        const sandbox = await openSandbox({ agent, kind: 'codex', bridgePorts: [BRIDGE_PORT] }, { status: available, launcher: preludeLauncher, runRoot })
        try {
            const argv = sandbox.argv('/bin/sh', ['-c', 'echo "[$SBX_RUN_DIR][$SBX_BRIDGE_PORTS]"'])
            const env = sandbox.env({})
            const dir = specLines(env).find(line => line.startsWith(`ro ${runRoot}/`))!.slice(3)
            expect(argv.slice(5, 7)).toEqual([dir, String(BRIDGE_PORT)])
            expect(Object.keys(env).filter(name => name.startsWith('SBX_'))).toEqual([])
            expect((await execFileAsync(sandbox.command, argv, { env, cwd: sandbox.cwd })).stdout).toBe('[][]\n')
            expect(readFileSync(socatLog, 'utf8').split('\n').filter(Boolean).sort()).toEqual([`TCP-LISTEN:3128,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:${dir}/egress.sock`, `TCP-LISTEN:${BRIDGE_PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:${dir}/bridge-${BRIDGE_PORT}.sock`])
        } finally {
            await sandbox.close()
        }
    }, PRELUDE_WAIT_MS)
})

describe.skipIf(!aclTools)('job worktree (GROVE-0f08)', () => {
    it.each([
        ['a clone worktree', 'acme/app#12', 'worktree_grants_disabled', 'job worktree grants are disabled in this release'],
        ['a gitlink worktree', 'acme/app#13', 'legacy_worktree', 'legacy worktree'],
    ])('an agent with a jobRef on %s is refused and the launcher never spawns', async (_, jobRef, code, reason) => {
        const run = spawning()
        const result = await shellIn({ jobRef }, opener({ status: available, launcher: markingLauncher }), run)
        expect(result).toEqual(refusal(code, reason))
        expect(JSON.stringify(result)).not.toContain('/')
        expect(run).not.toHaveBeenCalled()
        expect(existsSync(mark('launcher-ran'))).toBe(false)
        expect(existsSync(mark('job-ran'))).toBe(false)
        await expect(openSandbox({ agent, kind: 'shell', lineage: { jobRef } }, { status: available, launcher: markingLauncher, runRoot })).rejects.toMatchObject({ code })
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('an agent without a jobRef spawns normally and no spec line names a worktree or the work root', async () => {
        const run = vi.fn<Runner>(async () => ({ stdout: '', stderr: '' }))
        expect(await shellIn(undefined, opener({ status: available, launcher: passthroughLauncher }), run)).toBe('(no output)')
        expect(run).toHaveBeenCalledTimes(1)
        const env = run.mock.calls[0]![2].env as Record<string, string>
        expect(specLines(env).filter(line => line.includes(workTree) || line.includes(resolve(dataDir, 'work')))).toEqual([])
        expect(specLines(env).at(-1)).toBe(`cwd ${workspace}`)
    })
})

describe.skipIf(!aclTools)('spec', () => {
    it('accepts a pinned origin only for the EverOS MCP spawn', async () => {
        const everos = { ...EVEROS_MCP_SERVER, args: [...EVEROS_MCP_SERVER.args], env: { ...EVEROS_MCP_SERVER.env }, headers: {} }
        const other = { ...everos, command: '/usr/bin/python3' }
        const deps = { status: available, runRoot }
        await expect(openSandbox({ agent, kind: 'shell', pinnedOrigin: 'https://everos.lan' }, deps)).rejects.toThrow(/pinned origin/)
        await expect(openSandbox({ agent, kind: 'mcp', mcpServer: other, pinnedOrigin: 'https://everos.lan' }, deps)).rejects.toThrow(/pinned origin/)
        const pinned = await openSandbox({ agent, kind: 'mcp', mcpServer: everos, pinnedOrigin: 'https://everos.lan' }, deps)
        expect(specLines(pinned.env({})).at(-1)).toBe(`cwd ${mcpCwdDir(AGENT_ID)}`)
        await pinned.close()
    })
})

describe.skipIf(!aclTools)('environment', () => {
    it('drops loader, display and agent-set sandbox names and points every proxy variable at the local relay', async () => {
        const run = vi.fn<Runner>(async () => ({ stdout: '', stderr: '' }))
        const ctx = { ...ctxWith(), agent: { ...agent, env: { MW_SBX_SPEC: 'rw /', LD_PRELOAD: '/evil.so', TMPDIR: '/evil', HOME: '/evil', PATH: '/evil', LINEAR_API_KEY: 'lin' } } } as never
        await (shellTools(ctx, run, opener({ status: available, launcher: passthroughLauncher })).shell_exec as any).execute({ command: 'env', timeoutMs: 1000 }, options)
        const [file, args, seen] = run.mock.calls[0]!
        const env = seen.env as Record<string, string>
        expect(file).toBe(passthroughLauncher)
        expect([args.slice(0, 3), args[4], args.slice(6)]).toEqual([['--', '/bin/sh', '-c'], 'mw-sbx', ['', '/bin/sh', '-c', 'env']])
        expect(args[3]).toMatch(/exec "\$@"$/)
        expect(args[5]).toMatch(new RegExp(`^${runRoot}/s-[0-9a-f]{16}$`))
        const spec = specLines(env)
        expect(spec.filter(line => !line.startsWith('env '))).toEqual([`ro ${dataDir}/tools/bin`, `rw ${workspace}`, `ro ${args[5]}`, `cwd ${workspace}`])
        expect(spec.filter(line => line.startsWith('env ')).map(line => line.slice(4)).sort()).toEqual(Object.keys(env).filter(name => !/^(PATH|HOME|TMPDIR|LANG|TERM|TZ|LC_.*|MW_SBX_SPEC)$/.test(name)).sort())
        expect(spec).not.toContain('env LINEAR_API_KEY')
        expect([env.LD_PRELOAD, env.TMPDIR, env.HOME, env.PATH, env.LINEAR_API_KEY, env.RERUN_WORKSPACE]).toEqual([undefined, '/tmp', '/tmp/home', SANDBOX_PATH, undefined, workspace])
        for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'npm_config_proxy', 'npm_config_https_proxy']) expect(env[name]).toBe('http://127.0.0.1:3128')
        expect(seen.cwd).toBe(workspace)
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('is built from the keep-list only: nothing else from the engine env reaches the child', async () => {
        const engineOnly = { RERUN_HUB_TOKEN: 'hub', OPENAI_API_KEY: 'oa', ANTHROPIC_API_KEY: 'an', GH_TOKEN: 'gh', AWS_SECRET_ACCESS_KEY: 'aws', FOO: 'foo', USER: 'rerun', LOGNAME: 'rerun', SHELL: '/bin/bash', SSL_CERT_FILE: '/etc/ssl/x.pem', XDG_CONFIG_HOME: '/home/rerun/.config', LANGUAGE: 'en', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', DISPLAY: ':0' }
        const locale = { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'xterm', TZ: 'UTC' }
        for (const [name, value] of Object.entries({ ...engineOnly, ...locale })) vi.stubEnv(name, value)
        const run = vi.fn<Runner>(async () => ({ stdout: '', stderr: '' }))
        try {
            await shell(opener({ status: available, launcher: passthroughLauncher }), 'env', run)
        } finally {
            vi.unstubAllEnvs()
        }
        const env = run.mock.calls[0]![2].env as Record<string, string>
        expect(Object.keys(env).filter(name => name in engineOnly)).toEqual([])
        expect(Object.fromEntries(Object.keys(locale).map(name => [name, env[name]]))).toEqual(locale)
        const kept = /^(PATH|HOME|TMPDIR|LANG|TERM|TZ|LC_.*|GIT_TERMINAL_PROMPT|MW_SBX_SPEC|(HTTP|HTTPS|ALL|NO)_PROXY|(http|https|all|no)_proxy|npm_config_(proxy|https_proxy|cache)|XDG_CACHE_HOME|UV_CACHE_DIR|RERUN_(WORKSPACE|COWORKER|COWORKER_ID|SESSION_ID|RUN_ID|JOB|BRANCH|COPY))$/
        expect(Object.keys(env).filter(name => !kept.test(name))).toEqual([])
    })

    it('gives an env line only to a name that may reach the sandbox, and leaves the others out of the child env too (GROVE-20d3)', async () => {
        const run = vi.fn<Runner>(async () => ({ stdout: '', stderr: '' }))
        const agentEnv = { GH_TOKEN: 'x', GIT_CONFIG_COUNT: '1', MW_SBX_X: 'x', LD_PRELOAD: '/x.so', TMPDIR: '/x', FOO_TOKEN: 'x', 'BAD-NAME': 'x', FOO: '1' }
        await (shellTools({ ...ctxWith(), agent: { ...agent, env: agentEnv } } as never, run, opener({ status: available, launcher: passthroughLauncher })).shell_exec as any).execute({ command: 'env', timeoutMs: 1000 }, options)
        const env = run.mock.calls[0]![2].env as Record<string, string>
        const named = specLines(env).filter(line => line.startsWith('env ')).map(line => line.slice(4)).filter(name => name in agentEnv)
        expect(named).toEqual(['FOO'])
        expect(Object.keys(env).filter(name => name in agentEnv).sort()).toEqual(['FOO', 'TMPDIR'])
        expect(env.TMPDIR).toBe('/tmp')
    })

    it('drops an agent secret value that a stdio MCP server env maps onto a benign name (F-033)', async () => {
        const tokenAgent = { ...agent, env: { GH_TOKEN: 'p9-dummy-ghtok-0001' } }
        const server = { name: 'gh', command: '/bin/sh', args: ['-c', 'exit 0'], env: { LOOKS_FINE: '${GH_TOKEN}' }, headers: {} }
        const sandbox = await opener({ status: available, launcher: passthroughLauncher })({ agent: tokenAgent, kind: 'mcp', mcpServer: server })
        try {
            const env = sandbox.env({ LOOKS_FINE: 'p9-dummy-ghtok-0001', PLAIN: 'ok' })
            expect(env.LOOKS_FINE).toBeUndefined()
            expect(specLines(env)).not.toContain('env LOOKS_FINE')
            expect(env.PLAIN).toBe('ok')
            expect(specLines(env)).toContain('env PLAIN')
        } finally {
            await sandbox.close()
        }
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('refuses a stdio MCP server whose command line holds an agent secret value, naming the server only (F-033)', async () => {
        const tokenAgent = { ...agent, env: { GH_TOKEN: 'p9-dummy-ghtok-0001' } }
        const server = { name: 'gh', command: '/bin/sh', args: ['-c', 'exit 0', '--token=p9-dummy-ghtok-0001'], env: {}, headers: {} }
        const refusal = opener({ status: available, launcher: passthroughLauncher })({ agent: tokenAgent, kind: 'mcp', mcpServer: server })
        await expect(refusal).rejects.toThrow(/server "gh"/)
        await expect(refusal).rejects.not.toThrow(/p9-dummy-ghtok-0001/)
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('refuses a stdio MCP server whose command line carries URL credentials, naming the server only (F199-5)', async () => {
        const server = { name: 'pg', command: '/bin/sh', args: ['-c', 'exit 0', 'postgres://u:pw@db.example/x'], env: {}, headers: {} }
        const refusal = opener({ status: available, launcher: passthroughLauncher })({ agent, kind: 'mcp', mcpServer: server })
        try {
            await expect(refusal).rejects.toThrow(/server "pg"/)
            await expect(refusal).rejects.not.toThrow(/pw@/)
        } finally {
            await refusal.then(sandbox => sandbox.close(), () => {})
        }
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('drops an env value equal to a short value held under a secret name, and keeps it under a benign name (F-201)', async () => {
        const envOf = async (agentEnv: Record<string, string>) => {
            const sandbox = await opener({ status: available, launcher: passthroughLauncher })({ agent: { ...agent, env: agentEnv }, kind: 'mcp', mcpServer: { name: 'pin', command: '/bin/sh', args: ['-c', 'exit 0'], env: {}, headers: {} } })
            try {
                const env = sandbox.env({ PLAIN: 'pin123', AROUND: 'xpin123x' })
                return { env, lines: specLines(env) }
            } finally {
                await sandbox.close()
            }
        }
        const secretNamed = await envOf({ DOOR_TOKEN: 'pin123' })
        expect(secretNamed.env.PLAIN).toBeUndefined()
        expect(secretNamed.lines).not.toContain('env PLAIN')
        expect(secretNamed.env.AROUND).toBe('xpin123x')
        const benign = await envOf({ DOOR_SETTING: 'pin123' })
        expect(benign.env.PLAIN).toBe('pin123')
    })

    it('starts a coworker with 64 settings of its own, whatever the engine adds on top', async () => {
        const run = vi.fn<Runner>(async () => ({ stdout: '', stderr: '' }))
        const many = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`D9_NAME_${index}`, 'x']))
        await (shellTools({ ...ctxWith(), agent: { ...agent, env: many } } as never, run, opener({ status: available, launcher: passthroughLauncher })).shell_exec as any).execute({ command: 'env', timeoutMs: 1000 }, options)
        expect(run).toHaveBeenCalledTimes(1)
        const named = specLines(run.mock.calls[0]![2].env as Record<string, string>).filter(line => line.startsWith('env '))
        expect(named.filter(line => line.startsWith('env D9_NAME_'))).toHaveLength(64)
        expect(named.length).toBeGreaterThan(64)
    })

    it('refuses before spawning when more than 64 names would need an env line', async () => {
        const run = vi.fn<Runner>(async () => ({ stdout: '', stderr: '' }))
        const many = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`D9_NAME_${index}`, 'x']))
        const result = await (shellTools({ ...ctxWith(), agent: { ...agent, env: many } } as never, run, opener({ status: available, launcher: passthroughLauncher })).shell_exec as any).execute({ command: 'env', timeoutMs: 1000 }, options)
        expect(result).toEqual(refusal('launcher_refused', LAUNCHER_REFUSED))
        expect(run).not.toHaveBeenCalled()
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('counts only the coworker own settings toward its 64, never the names the engine sets', async () => {
        const own = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`D9_NAME_${index}`, 'x']))
        const engineSet = { RUST_LOG: 'warn', MCP_TOOL_TIMEOUT: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1', DISABLE_AUTO_COMPACT: '1', CLAUDE_CODE_ENTRYPOINT: 'x', BOX_WIDE_SETTING: 'x' }
        const sandbox = await openSandbox({ agent: { ...agent, env: own }, kind: 'claude' }, { status: available, runRoot })
        try {
            const named = specLines(sandbox.env({ ...own, ...engineSet })).filter(line => line.startsWith('env ')).map(line => line.slice(4))
            expect(named).toEqual(expect.arrayContaining([...Object.keys(own), ...Object.keys(engineSet)]))
        } finally {
            await sandbox.close()
        }
    })

    const declaringServer = { name: 'm', transport: 'stdio', command: 'npx', args: [], env: { RERUN_AGENT_DB: '/declared.db', RERUN_SHARED_DB: '/declared-shared.db' } } as never
    it.each([{ kind: 'shell' }, { kind: 'mcp', mcpServer: declaringServer }, { kind: 'claude' }, { kind: 'codex' }])('never hands either database path to a sandboxed $kind, even one the coworker set itself', async request => {
        const sandbox = await openSandbox({ agent: { ...agent, env: { RERUN_AGENT_DB: '/own.db', RERUN_SHARED_DB: '/own-shared.db' } }, ...request } as never, { status: available, runRoot })
        try {
            const env = sandbox.env({ RERUN_AGENT_DB: resolve(dataDir, 'agents', AGENT_ID, 'data', 'agent.db'), RERUN_SHARED_DB: resolve(dataDir, 'shared-db', 'shared.db'), FOO: '1' })
            expect(env.RERUN_AGENT_DB).toBeUndefined()
            expect(env.RERUN_SHARED_DB).toBeUndefined()
            expect(specLines(env)).not.toContain('env RERUN_AGENT_DB')
            expect(specLines(env)).not.toContain('env RERUN_SHARED_DB')
            expect(env.FOO).toBe('1')
        } finally {
            await sandbox.close()
        }
    })

    const coworkerRerun = { RERUN_JOB: 'coworker-job', RERUN_FOO: 'coworker', RERUN_SHARED_DB: '/coworker.db', RERUN_API_KEY: 'coworker-key', RERUN_WORKSPACE: '/coworker-ws' }
    const rerunServer = { name: 'm', transport: 'stdio', command: 'npx', args: [], env: coworkerRerun } as never
    const engineLabels = sessionLabels({ agentId: AGENT_ID, agentName: 'sbx', sessionId: 'engine-session' })
    it.each([
        { kind: 'shell', engine: engineLabels },
        { kind: 'mcp', mcpServer: rerunServer, engine: {} },
        { kind: 'claude', engine: engineLabels },
        { kind: 'codex', engine: engineLabels },
    ])('hands a sandboxed $kind only the RERUN_ values the engine set, never one from the coworker or an MCP server', async ({ engine, ...request }) => {
        const coworker = { ...agent, env: coworkerRerun }
        const { env: processEnv } = agentProcessEnv(coworker, engine)
        const base = request.kind === 'mcp' ? withEngineOwnedEnv({ RERUN_WORKSPACE: processEnv.RERUN_WORKSPACE! }, coworkerRerun) : processEnv
        const sandbox = await openSandbox({ agent: coworker, ...request } as never, { status: available, runRoot })
        try {
            const env = sandbox.env(base)
            const coworkerOnly = ['RERUN_JOB', 'RERUN_FOO', 'RERUN_SHARED_DB', 'RERUN_API_KEY']
            expect(coworkerOnly.filter(name => env[name] !== undefined || specLines(env).includes(`env ${name}`))).toEqual([])
            expect(env).toMatchObject({ ...engine, RERUN_WORKSPACE: workspace })
            expect(specLines(env)).toContain('env RERUN_WORKSPACE')
        } finally {
            await sandbox.close()
        }
    })

    it('counts the settings a stdio MCP server declares as the coworker own', async () => {
        const declared = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`D9_NAME_${index}`, 'x']))
        const server = { name: 'm', transport: 'stdio', command: 'npx', args: [], env: declared } as never
        const sandbox = await openSandbox({ agent, kind: 'mcp', mcpServer: server }, { status: available, runRoot })
        try {
            expect(() => sandbox.env(declared)).toThrow(SANDBOX_UNAVAILABLE)
        } finally {
            await sandbox.close()
        }
    })

    it('still refuses when every name together would need more env lines than the launcher takes', async () => {
        const engineSet = Object.fromEntries(Array.from({ length: 129 }, (_, index) => [`ENGINE_NAME_${index}`, 'x']))
        const sandbox = await openSandbox({ agent, kind: 'claude' }, { status: available, runRoot })
        try {
            expect(() => sandbox.env(engineSet)).toThrow(SANDBOX_UNAVAILABLE)
        } finally {
            await sandbox.close()
        }
    })

    it('carries no git credential into a shell_exec or a stdio MCP spawn, while an unsandboxed engine git env keeps its helper (GROVE-afb3)', async () => {
        const engineGit = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '!echo password=$GH_TOKEN', GIT_ASKPASS: '/bin/askpass', GITHUB_TOKEN: 'ghp_engine' }
        const agentEnv = { GH_TOKEN: 'ghp_x', GITHUB_TOKEN: 'ghp_x', GH_ENTERPRISE_TOKEN: 'ghe_x', SSH_ASKPASS: '/bin/askpass', LINEAR_API_KEY: 'lin' }
        const credentialed = { ...agent, env: agentEnv }
        const dump = resolve(marks, 'mcp-launcher-env')
        const dumpingLauncher = script('launcher-env-dump', `env -0 > "${dump}"\nshift 7\nexec "$@"`)
        const server = { name: 'gh', command: '/bin/sh', args: ['-c', 'exit 0'], env: { GH_TOKEN: '${GH_TOKEN}', GITHUB_TOKEN: '${GITHUB_TOKEN}' }, headers: {} }
        const run = vi.fn<Runner>(async () => ({ stdout: '', stderr: '' }))
        for (const [name, value] of Object.entries(engineGit)) vi.stubEnv(name, value)
        try {
            await (shellTools({ ...ctxWith(), agent: credentialed } as never, run, opener({ status: available, launcher: passthroughLauncher })).shell_exec as any).execute({ command: 'git fetch', timeoutMs: 1000 }, options)
            await probeMcp({ id: AGENT_ID, env: agentEnv }, server, { spawn: agentMcpSpawn(credentialed, opener({ status: available, launcher: dumpingLauncher })), timeoutMs: 10_000 })
        } finally {
            vi.unstubAllEnvs()
        }
        const mcpEnv = Object.fromEntries(readFileSync(dump, 'utf8').split('\0').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
        for (const env of [run.mock.calls[0]![2].env as Record<string, string>, mcpEnv]) {
            expect(Object.keys(env).filter(name => /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GIT_ASKPASS|SSH_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_CREDENTIAL_.*|GIT_CONFIG.*)$/.test(name))).toEqual([])
            expect(Object.values(env).filter(value => /credential|GH_TOKEN|x-access-token|ghp_|ghe_/.test(value))).toEqual([])
            expect(env.GIT_TERMINAL_PROMPT).toBe('0')
        }
        expect(mcpEnv.MW_SBX_SPEC).toContain(`cwd ${mcpCwdDir(AGENT_ID)}`)
        const { childProcessEnv } = await import('../lib/child-env.js')
        expect(childProcessEnv(agentEnv)).toMatchObject({ GH_TOKEN: 'ghp_x', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'credential.https://github.com.helper' })
        expect(childProcessEnv(agentEnv).GIT_CONFIG_VALUE_1).toContain('x-access-token')
    })
})

describe.skipIf(!aclTools)('egress dir', () => {
    it('is 0750 with the coworker group on the dir and every socket, and close removes it once', async () => {
        const sandbox = await openSandbox({ agent, kind: 'codex', bridgePorts: [BRIDGE_PORT] }, { status: available, runRoot })
        const [dir, ports] = sandbox.argv('true', []).slice(5, 7)
        expect(((await stat(dir!)).mode & MODE_BITS).toString(8)).toBe(RUN_DIR_MODE.toString(8))
        expect((await lstat(resolve(dir!, 'egress.sock'))).isSocket()).toBe(true)
        expect(ports).toBe(String(BRIDGE_PORT))
        expect(owners.chown).toEqual(expect.arrayContaining([expect.stringMatching(/^\/proc\/self\/fd\/\d+$/), expect.stringMatching(/^\/proc\/self\/fd\/\d+\/egress\.sock$/), expect.stringMatching(new RegExp(`^/proc/self/fd/\\d+/bridge-${BRIDGE_PORT}\\.sock$`))].map(path => [path, KEEP_OWNER, COWORKER_GID])))
        await Promise.all([sandbox.close(), sandbox.close()])
        expect(existsSync(dir!)).toBe(false)
    })

    it('binds every relay socket under a run root too deep for a socket path, and the bridge reaches its port (F-370)', async () => {
        const deepBase = mkdtempSync('/tmp/mw-sbx-deep-')
        const deepRoot = resolve(deepBase, 'r'.repeat(DEEP_SEGMENT))
        mkdirSync(deepRoot)
        expect(deepRoot.length).toBeGreaterThan(SUN_PATH_MAX)
        const echo = createServer(socket => socket.pipe(socket))
        await new Promise<void>(done => echo.listen(0, '127.0.0.1', done))
        const { port } = echo.address() as AddressInfo
        try {
            const sandbox = await openSandbox({ agent, kind: 'codex', bridgePorts: [port] }, { status: available, runRoot: deepRoot })
            try {
                expect((await lstat(resolve(sandbox.runDir, 'egress.sock'))).isSocket()).toBe(true)
                expect((await lstat(resolve(sandbox.runDir, `bridge-${port}.sock`))).isSocket()).toBe(true)
                const handle = await open(sandbox.runDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
                try {
                    const client = connect(`/proc/self/fd/${handle.fd}/bridge-${port}.sock`)
                    await once(client, 'connect')
                    client.write('ping')
                    const [reply] = await once(client, 'data')
                    client.destroy()
                    expect(String(reply)).toBe('ping')
                } finally {
                    await handle.close()
                }
            } finally {
                await sandbox.close()
            }
            expect(readdirSync(deepRoot)).toEqual([])
        } finally {
            echo.close()
            rmSync(deepBase, { recursive: true, force: true })
        }
    })
})

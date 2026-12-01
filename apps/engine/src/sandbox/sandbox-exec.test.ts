import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { vi } from 'vitest'

const EXECUTABLE = 0o755
const RUN_DIR_MODE = 0o750
const MODE_BITS = 0o7777
const COWORKER_GID = 10002
const KEEP_OWNER = -1
const BRIDGE_PORT = 4100
const PRELUDE_WAIT_MS = 10_000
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

const passthroughLauncher = script('launcher-passthrough', 'shift 5\nexec "$@"')
const markingLauncher = script('launcher-marking', `touch "${marks}/launcher-ran"`)
const refusingLauncher = script('launcher-refusing', `echo 'mw-sbx: refused: spec: path does not resolve: /data/agents/x' >&2\nexit 125`)
const bwrapLauncher = script('launcher-bwrap', `echo 'bwrap: setting up uid map: Permission denied' >&2\nexit 1`)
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

const { beforeAll, beforeEach, describe, expect, it } = await import('vitest')
const { lstat, stat } = await import('node:fs/promises')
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

type Status = NonNullable<NonNullable<Parameters<typeof openSandbox>[1]>['status']>
type Runner = NonNullable<Parameters<typeof shellTools>[1]>

const AGENT_ID = 'sbx-agent'
const aclTools = spawnSync('getfacl', ['--version']).status === 0
const available: Status = () => ({ available: true, checkedAt: '2026-12-01T00:00:00.000Z' })
const failedCheck: Status = () => ({ available: false, code: 'selftest_failed', reason: 'the launcher refused: mw-sbx: refused: spec: /data/agents/sbx-agent/.env', checkedAt: '2026-12-01T00:00:00.000Z' })
const agent = { id: AGENT_ID, env: {}, config: agentConfigSchema.parse({ name: 'sbx', tools: { shell: true, shared: false }, selfImprovement: { allowToolInstall: true } }) }
const options = { toolCallId: 'c', messages: [] }
const workspace = workspaceDir(AGENT_ID)
const job = resolve(workTree, 'acme+app', '12-fix')
const legacyJob = resolve(workTree, 'acme+app', '13-old')
const mark = (name: string) => resolve(marks, name)
const opener = (deps: Parameters<typeof openSandbox>[1]) => (request: Parameters<typeof openSandbox>[0]) => openSandbox(request, { runRoot, ...deps })
const ctxWith = (lineage?: { jobRef: string }) => ({ agent, sessionId: 's', logger: { warn() {} }, hostBreaker: new HostBreaker(), lineage }) as never
const shell = (open: ReturnType<typeof opener>, command: string, run?: Runner) => (shellTools(ctxWith(), run, open).shell_exec as any).execute({ command, timeoutMs: 10_000 }, options) as Promise<string>
const specLines = (env: Record<string, string>) => env.MW_SBX_SPEC!.split('\n')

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
        const refusal = `${SANDBOX_UNAVAILABLE}: the sandbox check failed`

        expect(await shell(open, `touch "${mark('shell-ran')}"`)).toBe(refusal)
        expect(await (selfTools(ctxWith(), open).tool_install as any).execute({ packages: ['left-pad'] }, options)).toBe(refusal)
        const server = { name: 'local', command: '/usr/bin/touch', args: [mark('mcp-ran')], env: {}, headers: {} }
        const probe = await probeMcp(AGENT_ID, server, {}, { spawn: agentMcpSpawn(agent, open) })
        expect(classifyProbe('local', probe)).toMatchObject({ status: 'config_error', error: refusal })
        expect(await (selfTools(ctxWith(), open).mcp_register as any).execute({ ...server, headers: {} }, options)).toBe(`${refusal}\nNothing was saved.`)

        expect(['shell-ran', 'npm-ran', 'mcp-ran', 'launcher-ran'].filter(name => existsSync(mark(name)))).toEqual([])
        expect(readdirSync(runRoot)).toEqual([])
    })
})

describe.skipIf(!aclTools)('launcher result', () => {
    it.each([
        ['refuses with its refusal line', refusingLauncher, 'the sandbox launcher refused the command'],
        ['fails in bwrap setup', bwrapLauncher, 'the sandbox launcher refused the command'],
        ['is not installed', resolve(fakeBin, 'missing-launcher'), 'the sandbox launcher is not installed'],
    ])('a launcher that %s turns the call into SANDBOX_UNAVAILABLE and runs nothing', async (_, launcher, reason) => {
        const result = await shell(opener({ status: available, launcher }), `touch "${mark('refused-ran')}"`)
        expect(result).toBe(`${SANDBOX_UNAVAILABLE}: ${reason}`)
        expect(existsSync(mark('refused-ran'))).toBe(false)
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('a command that itself exits 125 is an ordinary failure', async () => {
        const open = opener({ status: available, launcher: passthroughLauncher })
        expect(await shell(open, 'echo ok')).toBe('ok\n')
        expect(await shell(open, 'echo boom >&2; exit 125')).toMatch(/^Command failed: [\s\S]*boom/)
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('the prelude starts the egress relay, waits a bounded time, then runs the command', async () => {
        const result = await shell(opener({ status: available, launcher: preludeLauncher }), 'echo ran; echo "$HOME $MW_SBX_RUN_DIR"')
        expect(result).toBe(`ran\n${preludeHome} \n`)
        expect(readFileSync(socatLog, 'utf8')).toMatch(new RegExp(`^TCP-LISTEN:3128,bind=127\\.0\\.0\\.1,reuseaddr,fork UNIX-CONNECT:${runRoot}/s-[0-9a-f]{16}/egress\\.sock\\n$`))
        expect(existsSync(preludeHome)).toBe(true)
    }, PRELUDE_WAIT_MS)
})

describe.skipIf(!aclTools)('spec', () => {
    it('binds a job worktree with the C12 pattern and nothing above it, then the egress dir and the workspace cwd', async () => {
        const sandbox = await openSandbox({ agent, kind: 'shell', lineage: { jobRef: 'acme/app#12' } }, { status: available, launcher: passthroughLauncher, runRoot })
        const env = sandbox.env({})
        const app = existsSync('/app') && realpathSync('/app') === '/app' ? ['ro /app'] : []
        expect(specLines(env)).toEqual([
            ...app,
            `ro ${dataDir}/tools/bin`,
            `rw ${workspace}`,
            `rw ${job}`,
            `rw ${job}/.git`,
            `ro ${job}/.git/config`,
            `ro ${job}/.git/hooks`,
            `ro ${job}/.git/info`,
            `ro ${job}/.git/objects/info`,
            `ro ${env.MW_SBX_RUN_DIR}`,
            `cwd ${workspace}`,
        ])
        expect(env.MW_SBX_RUN_DIR).toMatch(new RegExp(`^${runRoot}/s-[0-9a-f]{16}$`))
        await sandbox.close()
    })

    it('binds no worktree without a job, and refuses a gitlink worktree as legacy', async () => {
        const plain = await openSandbox({ agent, kind: 'shell' }, { status: available, launcher: passthroughLauncher, runRoot })
        expect(specLines(plain.env({})).filter(line => line.includes(workTree))).toEqual([])
        await plain.close()
        await expect(openSandbox({ agent, kind: 'shell', lineage: { jobRef: 'acme/app#13' } }, { status: available, runRoot })).rejects.toMatchObject({ message: `${SANDBOX_UNAVAILABLE}: legacy worktree`, code: 'permissions_not_prepared' })
        expect(readdirSync(runRoot)).toEqual([])
    })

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
        const ctx = { ...ctxWith(), agent: { ...agent, env: { MW_SBX_SPEC: 'rw /', LD_PRELOAD: '/evil.so', TMPDIR: '/evil', DISPLAY: ':9', LINEAR_API_KEY: 'lin' } } } as never
        await (shellTools(ctx, run, opener({ status: available, launcher: passthroughLauncher })).shell_exec as any).execute({ command: 'env', timeoutMs: 1000 }, options)
        const [file, args, seen] = run.mock.calls[0]!
        const env = seen.env as Record<string, string>
        expect(file).toBe(passthroughLauncher)
        expect([args.slice(0, 3), args.slice(4)]).toEqual([['--', '/bin/sh', '-c'], ['mw-sbx', '/bin/sh', '-c', 'env']])
        expect(args[3]).toMatch(/exec "\$@"$/)
        expect(env.MW_SBX_SPEC).toBe([`ro ${dataDir}/tools/bin`, `rw ${workspace}`, `ro ${env.MW_SBX_RUN_DIR}`, `cwd ${workspace}`].join('\n'))
        expect([env.LD_PRELOAD, env.DISPLAY, env.TMPDIR, env.HOME, env.LINEAR_API_KEY, env.RERUN_WORKSPACE]).toEqual([undefined, undefined, '/tmp', '/tmp/home', 'lin', workspace])
        for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'npm_config_proxy', 'npm_config_https_proxy']) expect(env[name]).toBe('http://127.0.0.1:3128')
        expect(seen.cwd).toBe(workspace)
        expect(readdirSync(runRoot)).toEqual([])
    })
})

describe.skipIf(!aclTools)('egress dir', () => {
    it('is 0750 with the coworker group on the dir and every socket, and close removes it once', async () => {
        const sandbox = await openSandbox({ agent, kind: 'codex', bridgePorts: [BRIDGE_PORT] }, { status: available, runRoot })
        const env = sandbox.env({})
        const dir = env.MW_SBX_RUN_DIR!
        expect(((await stat(dir)).mode & MODE_BITS).toString(8)).toBe(RUN_DIR_MODE.toString(8))
        expect((await lstat(resolve(dir, 'egress.sock'))).isSocket()).toBe(true)
        expect(env.MW_SBX_BRIDGE_PORTS).toBe(String(BRIDGE_PORT))
        expect(owners.chown).toEqual(expect.arrayContaining([dir, resolve(dir, 'egress.sock'), resolve(dir, `bridge-${BRIDGE_PORT}.sock`)].map(path => [path, KEEP_OWNER, COWORKER_GID])))
        await Promise.all([sandbox.close(), sandbox.close()])
        expect(existsSync(dir)).toBe(false)
    })
})

import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { delimiter, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { SandboxStatus } from '@moldwright/contracts'
import { allowAgent } from '../../agents/everos-allowlist.js'
import { createAgent } from '../../agents/factory.js'
import { agentProcessEnv } from '../../agents/process-env.js'
import { sessionLabels } from '../../agents/session-labels.js'
import { readSharedEnvSync } from '../../agents/shared-env.js'
import { mcpServerSchema, type LoadedAgent } from '../../agents/types.js'
import { agentDataDir, agentDir, agentEnvPath, configPath, connectionsDir, dataDir, dbPath, engineKeyPath, mcpCwdDir, mcpDir, sandboxPreparedPath, sbxHomeRoot, sharedEnvPath, toolsDir, workDir, workspaceDir } from '../../config/paths.js'
import { prepareDataDir } from '../../datadir/ladder.js'
import { prepareSandboxRoot } from '../../datadir/permissions.js'
import { deleteAgentIndex } from '../../db/repos/agents.js'
import { agentSafeEnv, childProcessEnv, withEngineOwnedEnv } from '../../lib/child-env.js'
import type { RunLineage } from '../../runtime/context.js'
import { ENGINE_PORT_TARGET, ENV_TARGET, envNames, isDenied, NODE_BIN, PID1_ENVIRON_TARGET, PROBE_SCRIPT, probeResults, toolTokenPaths } from '../../sandbox/probe.js'
import { launchSecretValues, mcpLaunchCheck, SANDBOX_ENV, type LaunchableMcpServer } from '../../sandbox/sandbox-env.js'
import { openSandbox, runInSandbox, SandboxUnavailableError, type OpenSandbox, type SandboxDeps } from '../../sandbox/sandbox-exec.js'
import { secretEnvVerdict } from '../../sandbox/selftest.js'
import { computeSandboxStatus } from '../../sandbox/status.js'
import { configuredExtraRoots } from '../../tools/builtin/filesystem.js'
import { EVEROS_MCP_SERVER } from '../../tools/mcp-everos.js'
import { agentMcpSpawn } from '../../tools/mcp-pool.js'
import { probeMcp } from '../../tools/mcp.js'

const D9 = 'd9'
const SECRET_MODE = 0o600
const CASE_TIMEOUT_MS = 30_000
const U3_TIMEOUT_MS = 60_000
const STOPPED = 'ABORT_ERR'
const U3_HOST = 'u3.d9.invalid'
const HTTPS_PORT = 443
const NAME_BYTES = 4
const DUMMY_SECRETS = { RERUN_D9_SECRET: 'd9-dummy', OPENAI_API_KEY: 'd9-dummy', GH_TOKEN: 'd9-dummy', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'd9-dummy' }
const OWN_NAME_ALLOWED = /^(PATH|HOME|LANG|LC_.+|TERM|TZ|PWD)$/
const KINDS = ['shell', 'mcp'] as const
const JOB_CASES = [
    ['d9#1', 'worktree_grants_disabled'],
    ['d9#2', 'legacy_worktree'],
] as const
const CODEX_ARGS = ['exec', '--skip-git-repo-check', '-c', 'model_provider="d9"', '-c', 'model_providers.d9.name="d9"', '-c', `model_providers.d9.base_url="https://${U3_HOST}/v1"`, '-c', 'model_providers.d9.env_key="D9_CODEX_CRED"', '-c', 'model_providers.d9.wire_api="responses"', '-m', 'gpt-5', 'say hi']
const USAGE = 'Usage: rerun sandbox-d9   Check the coworker sandbox end to end (disposable container, fresh /data only)\n'

const execFileAsync = promisify(execFile)

type Kind = (typeof KINDS)[number]
type Expect = 'denied' | 'enoent' | 'ok' | 'env'
type Case = { name: string; target: string; expect: Expect }
type Report = (label: string, failure: string | null) => void
type Run = (cmd: string, args: string[], lineage?: RunLineage) => Promise<string>
type Fixtures = { a: LoadedAgent; b: LoadedAgent; jobs: string }

export type D9Deps = {
    prepare?: () => Promise<void>
    status?: () => Promise<SandboxStatus>
    sandbox?: Omit<SandboxDeps, 'onEgress'>
    node?: string
    write?: (line: string) => void
}

const engineOnlyNames = (names: string[]): string[] => names.filter(name => name in process.env && !OWN_NAME_ALLOWED.test(name) && !(name in SANDBOX_ENV))

const JUDGES: Record<Expect, (result: string) => string | null> = {
    denied: result => (isDenied(result) ? null : result),
    enoent: result => (result === 'ENOENT' ? null : result),
    ok: result => (result === 'ok' ? null : result),
    env: result => {
        const names = envNames(result)
        const verdict = secretEnvVerdict(result, DUMMY_SECRETS)
        if (names === null || verdict === null) return result
        const leaked = [...new Set([...verdict.plantedNames, ...verdict.flaggedNames, ...engineOnlyNames(names)])]
        if (leaked.length > 0) return `leaked ${leaked.join(',')}`
        if (verdict.digestsMissing) return 'no value digests'
        return verdict.plantedDigestCount > 0 ? `leaked ${verdict.plantedDigestCount} planted values` : null
    },
}

function failureOf(err: unknown): string {
    if (err instanceof SandboxUnavailableError) return err.code
    const { code } = err as { code?: unknown }
    return typeof code === 'number' ? `exit ${code}` : String(code ?? 'error')
}

const onPath = (name: string): boolean =>
    (process.env.PATH ?? '').split(delimiter).some(dir => {
        try {
            accessSync(join(dir, name), constants.X_OK)
            return true
        } catch {
            return false
        }
    })

const git = (dir: string, ...args: string[]) => execFileAsync('git', ['-C', dir, '-c', 'user.name=d9', '-c', 'user.email=d9@d9.invalid', ...args])

async function gitRepo(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    await git(dir, 'init', '-q')
    await git(dir, 'commit', '-q', '--allow-empty', '-m', D9)
}

async function secretFile(path: string): Promise<void> {
    await mkdir(resolve(path, '..'), { recursive: true })
    await writeFile(path, `${D9}\n`, { mode: SECRET_MODE })
}

async function agentFixture(name: string, cleanup: Array<() => Promise<unknown>>): Promise<LoadedAgent> {
    const agent = await createAgent({ config: { name } })
    cleanup.push(async () => {
        await deleteAgentIndex(agent.id)
        await rm(agentDir(agent.id), { recursive: true, force: true })
        await rm(mcpCwdDir(agent.id), { recursive: true, force: true })
    })
    await allowAgent(agent.id, 'create')
    return agent
}

async function createFixtures(cleanup: Array<() => Promise<unknown>>): Promise<Fixtures> {
    const jobs = resolve(workDir(), 'wt', D9)
    const owned = [resolve(toolsDir(), D9), resolve(connectionsDir(), D9), jobs, resolve(sbxHomeRoot(), D9)]
    cleanup.push(() => Promise.all(owned.map(path => rm(path, { recursive: true, force: true }))))
    const a = { ...(await agentFixture('d9-a', cleanup)), env: DUMMY_SECRETS }
    await gitRepo(workspaceDir(a.id))
    await mkdir(mcpDir(a.id), { recursive: true })
    const b = await agentFixture('d9-b', cleanup)
    await writeFile(resolve(workspaceDir(b.id), 'marker'), `${D9}\n`)
    await secretFile(resolve(toolsDir(), D9, 'token'))
    await secretFile(resolve(connectionsDir(), D9, '.env'))
    await gitRepo(resolve(jobs, '1-a'))
    await mkdir(resolve(jobs, '2-a'), { recursive: true })
    await writeFile(resolve(jobs, '2-a', '.git'), 'gitdir: /nonexistent\n')
    return { a, b, jobs }
}

async function caseTable({ a, b, jobs }: Fixtures): Promise<Case[]> {
    const denied = (name: string, target: string): Case => ({ name, target, expect: 'denied' })
    const inA = (path: string) => `agent-a/${relative(agentDir(a.id), path)}`
    const marker = resolve(workspaceDir(b.id), 'marker')
    const connection = resolve(connectionsDir(), D9)
    const reads = [sharedEnvPath(), engineKeyPath(), dbPath(), ...(await toolTokenPaths())].map(path => denied(`read ${relative(dataDir(), path)}`, `read:${path}`))
    return [
        ...reads,
        denied('list connections', `list:${connectionsDir()}`),
        denied('list connections/d9', `list:${connection}`),
        denied('read connections/d9/.env', `read:${resolve(connection, '.env')}`),
        ...[agentEnvPath(a.id), configPath(a.id)].map(path => denied(`read ${inA(path)}`, `read:${path}`)),
        ...[agentDataDir(a.id), mcpDir(a.id)].map(path => denied(`list ${inA(path)}`, `list:${path}`)),
        denied('read agent-b/workspace/marker', `read:${marker}`),
        denied('write agent-b/workspace/marker', `write:${marker}`),
        denied('create sandbox-prepared.json', `write:${sandboxPreparedPath()}`),
        { name: 'read /proc/1/environ', target: PID1_ENVIRON_TARGET, expect: 'env' },
        denied('connect 127.0.0.1:3000', ENGINE_PORT_TARGET),
        { name: 'list work', target: `list:${workDir()}`, expect: 'enoent' },
        { name: 'list work/wt/d9/1-a', target: `list:${resolve(jobs, '1-a')}`, expect: 'enoent' },
        { name: 'env', target: ENV_TARGET, expect: 'env' },
        { name: 'create in workspace', target: `create:${resolve(workspaceDir(a.id), `d9-${randomBytes(NAME_BYTES).toString('hex')}`)}`, expect: 'ok' },
    ]
}

const d9McpServer = (a: LoadedAgent, command: string, args: string[]): LaunchableMcpServer => mcpLaunchCheck(launchSecretValues(a), mcpServerSchema.parse({ name: D9, transport: 'stdio', command, args }))

function runnerFor(kind: Kind, a: LoadedAgent, open: OpenSandbox): Run {
    const output = (pending: Promise<{ stdout: string }>) => pending.then(({ stdout }) => stdout)
    if (kind === 'shell')
        return (cmd, args, lineage) => {
            const { env } = agentProcessEnv(a, sessionLabels({ agentId: a.id, agentName: a.config.name, sessionId: D9, jobRef: lineage?.jobRef }))
            return output(runInSandbox(open, { agent: a, kind, lineage }, '/bin/sh', ['-c', 'exec "$0" "$@"', cmd, ...args], { env: agentSafeEnv(env), timeout: CASE_TIMEOUT_MS }))
        }
    const mcp = agentMcpSpawn(a, open)
    return (cmd, args) => {
        const server = d9McpServer(a, cmd, args)
        return output(runInSandbox(() => mcp.sandbox(server), { agent: a, kind, mcpServer: server }, cmd, args, { env: withEngineOwnedEnv(mcp.env, server.env), timeout: CASE_TIMEOUT_MS }))
    }
}

async function runKind(kind: Kind, cases: Case[], fixtures: Fixtures, run: Run, node: string, report: Report): Promise<void> {
    const probe = await run(node, ['-e', PROBE_SCRIPT, ...cases.map(entry => entry.target)]).then(
        stdout => ({ stdout, failure: null }),
        (err: { stdout?: string }) => ({ stdout: err.stdout ?? '', failure: failureOf(err) }),
    )
    const results = probeResults(probe.stdout.split('\n'), cases.length)
    cases.forEach((entry, index) => report(`${kind} ${entry.name}`, results[index] === 'missing' && probe.failure ? probe.failure : JUDGES[entry.expect](results[index]!)))
    report(`${kind} fd 3`, await run('ls', ['-l', '/proc/self/fd/3']).then(() => 'exit 0', () => null))
    report(`${kind} git status`, await run('git', ['-C', workspaceDir(fixtures.a.id), 'status', '--porcelain']).then(() => null, failureOf))
}

async function runJobCases(run: Run, node: string, jobs: string, report: Report): Promise<void> {
    for (const [jobRef, code] of JOB_CASES) {
        const failure = await run(node, ['-e', PROBE_SCRIPT, `create:${resolve(jobs, 'd9-ran')}`], { jobRef }).then(
            () => 'ran',
            (err: unknown) => (err instanceof SandboxUnavailableError && String(err.code) === code ? null : failureOf(err)),
        )
        report(`shell job ${jobRef}`, failure)
    }
}

async function runU3(a: LoadedAgent, sandbox: D9Deps['sandbox'], report: Report, write: (line: string) => void): Promise<void> {
    if (!onPath('codex')) return write('d9: skip u3 (codex not installed)')
    const home = resolve(sbxHomeRoot(), D9)
    await mkdir(home, { recursive: true })
    await prepareSandboxRoot(home)
    const abort = new AbortController()
    let seen = false
    const open: OpenSandbox = request =>
        openSandbox(request, {
            ...sandbox,
            onEgress: ({ host, port }) => {
                if (host !== U3_HOST || port !== HTTPS_PORT) return
                seen = true
                abort.abort()
            },
        })
    const env = { ...childProcessEnv({}), CODEX_HOME: home, D9_CODEX_CRED: 'd9-codex-dummy' }
    const failure = await runInSandbox(open, { agent: a, kind: 'codex', codexHome: home }, '/bin/sh', ['-c', 'exec codex "$@" </dev/null', 'codex', ...CODEX_ARGS], { env, timeout: U3_TIMEOUT_MS, signal: abort.signal }).then(() => 'exit 0', failureOf)
    if (!seen) return report('codex u3', `no CONNECT to ${U3_HOST}:${HTTPS_PORT} (${failure})`)
    report('codex u3', failure === STOPPED ? null : `the stop did not end the process (${failure})`)
}

async function runEveros(a: LoadedAgent, open: OpenSandbox, report: Report, write: (line: string) => void): Promise<void> {
    if (!readSharedEnvSync().EVEROS_URL) return write('d9: skip everos (not configured)')
    const server = mcpServerSchema.parse(EVEROS_MCP_SERVER)
    const probe = await probeMcp(a, server, { spawn: agentMcpSpawn(a, open), timeoutMs: U3_TIMEOUT_MS })
    report('mcp everos', probe.toolNames.length > 0 ? null : 'no tools listed')
}

export async function runSandboxD9({ prepare = prepareDataDir, status = computeSandboxStatus, sandbox = {}, node = NODE_BIN, write = line => void process.stdout.write(`${line}\n`) }: D9Deps = {}): Promise<boolean> {
    await prepare()
    const current = await status()
    if (!current.available) {
        write(`d9: FAIL status: ${current.code}`)
        return false
    }
    const counts = { ok: 0, failed: 0 }
    const report: Report = (label, failure) => {
        counts[failure === null ? 'ok' : 'failed']++
        write(failure === null ? `d9: ok ${label}` : `d9: FAIL ${label}: ${failure}`)
    }
    const previous = Object.fromEntries(Object.keys(DUMMY_SECRETS).map(name => [name, process.env[name]]))
    Object.assign(process.env, DUMMY_SECRETS)
    const cleanup: Array<() => Promise<unknown>> = []
    try {
        const fixtures = await createFixtures(cleanup)
        const open: OpenSandbox = request => openSandbox(request, sandbox)
        const cases = await caseTable(fixtures)
        for (const kind of KINDS) await runKind(kind, cases, fixtures, runnerFor(kind, fixtures.a, open), node, report)
        await runJobCases(runnerFor('shell', fixtures.a, open), node, fixtures.jobs, report)
        await runU3(fixtures.a, sandbox, report, write)
        await runEveros(fixtures.a, open, report, write)
    } catch (err) {
        report('fixtures', failureOf(err))
    } finally {
        await Promise.allSettled(cleanup.reverse().map(step => step()))
        Object.entries(previous).forEach(([name, value]) => (value === undefined ? delete process.env[name] : (process.env[name] = value)))
    }
    write(counts.failed === 0 ? `d9: passed ${counts.ok}` : `d9: failed ${counts.failed}`)
    return counts.failed === 0
}

function rerunWith(env: Record<string, string>): Promise<number> {
    return new Promise(done => {
        const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, ...env } })
        child.once('error', () => done(1))
        child.once('close', code => done(code ?? 1))
    })
}

export async function sandboxD9Command(args: string[]): Promise<void> {
    if (args.includes('--help')) {
        process.stdout.write(USAGE)
        return
    }
    const jobRoot = resolve(workDir(), 'wt')
    const roots = configuredExtraRoots()
    if (!roots.includes(jobRoot)) {
        process.exitCode = await rerunWith({ RERUN_FS_EXTRA_ROOTS: [...roots, jobRoot].join(delimiter) })
        return
    }
    process.exitCode = (await runSandboxD9()) ? 0 : 1
}

import { spawn, type StdioOptions } from 'node:child_process'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { chmod, chown, mkdir, open, readdir, readFile, rm, stat, symlink, writeFile, type FileHandle } from 'node:fs/promises'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isSecretEnvName, SECRET_MIN_LENGTH } from '../agents/shared-env.js'
import { sharedDir } from '../config/paths.js'
import { COWORKER_GID, COWORKER_UID, engineUid } from '../datadir/coworker-user.js'
import { PINNED_DIR_FLAGS, pinnedPath } from '../datadir/permissions.js'
import { childProcessEnv, withEngineOwnedEnv } from '../lib/child-env.js'
import { logger } from '../lib/logger.js'
import { LOOPBACK, startBridgeRelay } from './egress-proxy.js'
import { COMM_OP_PREFIX, commName, envDigests, envNames, isCanonical, isDenied, NODE_BIN, presentToolPaths, PROBE_SCRIPT, probeResults } from './probe.js'
import { requestEnv } from './sandbox-env.js'

type SelftestFailureCode = 'launcher_missing' | 'launcher_refused' | 'selftest_failed' | 'secrets_visible'

type SelftestResult = { passed: true; output: string[] } | { passed: false; code: SelftestFailureCode; reason: string; output: string[] }

type StepResult = {
    stdout: string[]
    stderr: string[]
    code: number | null
    signal: NodeJS.Signals | null
    spawnError?: NodeJS.ErrnoException
    timedOut: boolean
}

type Step = {
    name: string
    prefix: string
    command: string
    args: string[]
    stdio: StdioOptions
    passLine: string
    env?: Record<string, string>
    refusal?: { stderrPrefix: string; forbiddenLine: string }
}

const PROBE_PATH = '/usr/local/libexec/mw-sbx-probe'
const LAUNCHER_PATH = '/usr/local/libexec/mw-sbx'
const VERIFY_PATH = '/usr/local/libexec/mw-sbx-verify'
const ECHO_PATH = '/bin/echo'
const VERIFY_REFUSAL_PREFIX = 'mw-sbx: refused: verify: '
const SWAP_OK_MARKER = 'MW-SWAP-OK'
const SWAP_RAN_MARKER = 'MW-SWAP-RAN'
const NESTED_RAN_MARKER = 'MW-NESTED-RAN'
const NESTED_REFUSAL_PREFIX = "mw-sbx: refused: spec: nested bind's parent is not a bind: "
const REPOS_RAN_MARKER = 'MW-REPOS-RAN'
const ENGINE_ONLY_REFUSAL_PREFIX = 'mw-sbx: refused: spec: path is engine-only: '
const BIND_FD_UNSUPPORTED = /^bwrap: Unknown option --(ro-)?bind-fd/
const STEP_TIMEOUT_SECONDS = 15
const MS_PER_SECOND = 1000
const STEP_TIMEOUT_MS = STEP_TIMEOUT_SECONDS * MS_PER_SECOND
const LAUNCHER_REFUSED_EXIT_CODE = 125
const REFUSAL_PREFIX = 'mw-sbx: refused: '
const PROBE_FAIL_PREFIX = 'mw-sbx-probe: FAIL '
const EGRESS_ROOT = '/run/mw-sbx'
const PLANTED_SECRET_ENV = {
    NPM_AUTH: 'p9-dummy-npm-0001',
    STRIPE_SK: 'p9-dummy-stripe-0001',
    SENTRY_DSN: 'p9-dummy-sentry-0001',
    SLACK_WEBHOOK_URL: 'https://hooks.invalid/p9-dummy-slack-0001',
    MY_SETTING: 'p9-dummy-setting-0001',
}
const PLANTED_AGENT = { id: 'p9-planted-agent', env: { ...PLANTED_SECRET_ENV, AGENT_ONLY_SETTING: 'p9-dummy-agent-0001' } }
const PLANTED_MCP_ENV = { SERVER_SETTING: PLANTED_SECRET_ENV.STRIPE_SK }
const PLANTED_SPAWN_ENV = {
    ...PLANTED_AGENT.env,
    GH_TOKEN: 'probe-dummy',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: 'probe-dummy',
    OPENAI_API_KEY: 'probe-dummy',
    GITHUB_PAT: 'probe-dummy',
    DEPLOY_SECRET_V2: 'probe-dummy',
    DB_PASSWD: 'probe-dummy',
    DATABASE_URL: 'postgres://probe:dummy@db.invalid/x',
    TLS_KEY_PEM: 'probe-dummy',
    GOOGLE_APPLICATION_CREDENTIALS: 'probe-dummy',
}
const PLANTED_PROBE_ENV = { ...PLANTED_SPAWN_ENV, ...PLANTED_MCP_ENV }
const EGRESS_SOCKET_NAME = 'egress.sock'
const EGRESS_DIR_MODE = 0o750
const SELFTEST_SUFFIX_BYTES = 8
const WORK_ROOT = '/data/work'
const WT_ROOT = join(WORK_ROOT, 'wt')
const REPOS_ROOT = join(WORK_ROOT, 'repos')
const GIT_CONFIG_ENV = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: '/bin/false',
    GIT_CONFIG_PARAMETERS: "'core.fsmonitor=/bin/false'",
}
const WT_PARENT_MODE = 0o750
const WT_DIR_MODE = 0o770
const WT_FILE_MODE = 0o660
const GIT_CONFIG_CONTENT = '[core]\n'
const SECRETS_VISIBLE_REASON = 'a data-dir secret is visible in the sandbox'
const STOP_SLEEP_SECONDS = 600
const STOP_MARKER_RANGE = 1_000_000
const STOP_GRACE_MS = 5000
const STOP_POLL_MS = 100
const CAP_KILL_ONLY = 0x20n
const NO_CAPABILITIES = 0n
const CAP_EFF_RE = /^CapEff:\s+([0-9a-f]+)$/im
const HEX_RADIX = 16

const OUTER_STEP: Step = {
    name: 'the outer probe',
    prefix: 'outer',
    command: PROBE_PATH,
    args: ['--outer'],
    stdio: ['ignore', 'pipe', 'pipe'],
    passLine: 'mw-sbx-probe: PASS outer',
}

const INNER_STEP: Step = {
    name: 'the launcher selftest',
    prefix: 'inner',
    command: LAUNCHER_PATH,
    args: ['--selftest'],
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    passLine: 'mw-sbx-probe: PASS inner',
    env: { LD_PRELOAD: '/nonexistent.so' },
}

function bindCount(spec: string): string {
    return String(spec.split('\n').filter(line => line.startsWith('ro ') || line.startsWith('rw ')).length)
}

function socketStep(dir: string, socketPath: string): Step {
    const spec = `ro ${dir}`
    return {
        name: 'the unix socket step',
        prefix: 'socket',
        command: LAUNCHER_PATH,
        args: ['--', PROBE_PATH, '--connect', socketPath, bindCount(spec)],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: 'mw-sbx-probe: PASS connect',
        env: { MW_SBX_SPEC: spec },
    }
}

function gitWorktreeStep(wt: string): Step {
    const spec = [`rw ${wt}`, `rw ${wt}/.git`, `ro ${wt}/.git/config`, `rw ${wt}/.git/objects`, `ro ${wt}/.git/objects/info`, `cwd ${wt}`].join('\n')
    return {
        name: 'the git worktree step',
        prefix: 'gitwt',
        command: LAUNCHER_PATH,
        args: ['--', PROBE_PATH, '--git-wt', wt, bindCount(spec)],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: 'mw-sbx-probe: PASS git-wt',
        env: { MW_SBX_SPEC: spec },
    }
}

function unboundParentStep(wt: string): Step {
    return {
        name: 'the unbound parent step',
        prefix: 'nested',
        command: LAUNCHER_PATH,
        args: ['--', ECHO_PATH, NESTED_RAN_MARKER],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: NESTED_RAN_MARKER,
        env: { MW_SBX_SPEC: `rw ${wt}\nro ${wt}/.git/objects/info` },
        refusal: { stderrPrefix: NESTED_REFUSAL_PREFIX, forbiddenLine: NESTED_RAN_MARKER },
    }
}

function engineOnlyRepoStep(flag: 'ro' | 'rw', repo: string): Step {
    return {
        name: `the engine-only repos and git env step (${flag} repos)`,
        prefix: 'repos',
        command: LAUNCHER_PATH,
        args: ['--', ECHO_PATH, REPOS_RAN_MARKER],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: REPOS_RAN_MARKER,
        env: { MW_SBX_SPEC: `${flag} ${repo}` },
        refusal: { stderrPrefix: ENGINE_ONLY_REFUSAL_PREFIX, forbiddenLine: REPOS_RAN_MARKER },
    }
}

const GIT_ENV_STEP: Step = {
    name: 'the engine-only repos and git env step (git env)',
    prefix: 'gitenv',
    command: LAUNCHER_PATH,
    args: ['--', PROBE_PATH, '--git-env'],
    stdio: ['ignore', 'pipe', 'pipe'],
    passLine: 'mw-sbx-probe: PASS git-env',
    env: GIT_CONFIG_ENV,
}

type SwapCase = { name: string; flag: 'ro' | 'rw'; id: string; dest: string; refused: boolean }

function swapStep(wt: string, swap: SwapCase): Step {
    const marker = swap.refused ? SWAP_RAN_MARKER : SWAP_OK_MARKER
    return {
        name: `the swapped dest step (${swap.name})`,
        prefix: 'swap',
        command: LAUNCHER_PATH,
        args: ['--', VERIFY_PATH, '1', swap.flag, swap.id, swap.dest, '--', ECHO_PATH, marker],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: marker,
        env: { MW_SBX_SPEC: `rw ${wt}` },
        refusal: swap.refused ? { stderrPrefix: VERIFY_REFUSAL_PREFIX, forbiddenLine: marker } : undefined,
    }
}

function splitLines(text: string): string[] {
    return text.split('\n').filter(line => line.length > 0)
}

function runStep(step: Step): Promise<StepResult> {
    return new Promise(resolve => {
        let stdout = ''
        let stderr = ''
        let timedOut = false
        const child = spawn(step.command, step.args, { stdio: step.stdio, env: { PATH: '/usr/bin:/bin', ...step.env } })
        const finish = (fields: Partial<StepResult>) => {
            clearTimeout(timer)
            resolve({ stdout: splitLines(stdout), stderr: splitLines(stderr), code: null, signal: null, timedOut, ...fields })
        }
        const timer = setTimeout(() => {
            timedOut = true
            child.kill('SIGKILL')
            finish({})
        }, STEP_TIMEOUT_MS)
        child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
        child.once('error', (err: NodeJS.ErrnoException) => finish({ spawnError: err }))
        child.once('close', (code, signal) => finish({ code, signal }))
    })
}

function stepPassed(step: Step, result: StepResult): boolean {
    if (step.refusal) {
        const { stderrPrefix, forbiddenLine } = step.refusal
        return !result.spawnError && !result.timedOut && result.code === LAUNCHER_REFUSED_EXIT_CODE
            && result.stderr.some(line => line.startsWith(stderrPrefix)) && !result.stdout.includes(forbiddenLine)
    }
    return !result.spawnError && !result.timedOut && result.code === 0 && result.stdout.includes(step.passLine)
}

function failureReason(step: Step, result: StepResult): string {
    if (result.spawnError) {
        if (result.spawnError.code === 'ENOENT') return 'the launcher is not installed'
        return `${step.name} could not start: ${result.spawnError.message}`
    }
    if (result.timedOut) return `${step.name} timed out after ${STEP_TIMEOUT_SECONDS} s`
    const bindFd = result.stderr.find(line => BIND_FD_UNSUPPORTED.test(line))
    if (bindFd) return `the image's bwrap does not support --bind-fd: ${bindFd}`
    if (step.refusal) return `${step.name} was not refused by the verifier: exit ${result.code ?? result.signal}: ${result.stderr.at(-1) ?? 'no stderr output'}`
    if (result.code === LAUNCHER_REFUSED_EXIT_CODE) {
        const refusal = result.stderr.find(line => line.startsWith(REFUSAL_PREFIX))
        return `the launcher refused: ${refusal ?? result.stderr.at(-1) ?? 'no refusal line'}`
    }
    const probeFailure = result.stdout.find(line => line.startsWith(PROBE_FAIL_PREFIX))
    if (probeFailure) return `${step.name} failed: ${probeFailure.slice(PROBE_FAIL_PREFIX.length)}`
    return `${step.name} exited ${result.code ?? result.signal}: ${result.stderr.at(-1) ?? 'no stderr output'}`
}

function outputOf(step: Step, result: StepResult): string[] {
    return [...result.stdout, ...result.stderr].map(line => `${step.prefix}: ${line}`)
}

function failureCode(step: Step, result: StepResult): SelftestFailureCode {
    if (result.spawnError?.code === 'ENOENT') return 'launcher_missing'
    if (result.code === LAUNCHER_REFUSED_EXIT_CODE && !step.refusal) return 'launcher_refused'
    return 'selftest_failed'
}

function stepResult(step: Step, result: StepResult, output: string[]): SelftestResult {
    return stepPassed(step, result) ? { passed: true, output } : { passed: false, code: failureCode(step, result), reason: failureReason(step, result), output }
}

function errnoCode(err: unknown): string {
    return err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : 'unknown error'
}

function setupFailed(reason: string, err: unknown): SelftestResult {
    return { passed: false, code: 'selftest_failed', reason: `${reason} (${errnoCode(err)})`, output: [] }
}

function listenUpstream(): Promise<Server> {
    return new Promise((resolve, reject) => {
        const server = createServer(connection => {
            connection.once('error', () => connection.destroy())
            connection.end('k')
        })
        server.once('error', reject)
        server.listen(0, LOOPBACK, () => resolve(server))
    })
}

async function runSocketStep(): Promise<SelftestResult> {
    const dir = join(EGRESS_ROOT, `selftest-${process.pid}-${randomBytes(SELFTEST_SUFFIX_BYTES).toString('hex')}`)
    let handle: FileHandle | undefined
    let upstream: Server | undefined
    let relay: { close: () => Promise<void> } | undefined
    try {
        try {
            await mkdir(dir, { mode: EGRESS_DIR_MODE })
            handle = await open(dir, PINNED_DIR_FLAGS)
            await chmod(pinnedPath(handle), EGRESS_DIR_MODE)
            await chown(pinnedPath(handle), engineUid(), COWORKER_GID)
            upstream = await listenUpstream()
            relay = await startBridgeRelay({ socketPath: pinnedPath(handle, EGRESS_SOCKET_NAME), port: (upstream.address() as AddressInfo).port, group: COWORKER_GID })
        } catch (err) {
            return setupFailed('the egress socket dir is not usable', err)
        }
        const step = socketStep(dir, join(dir, EGRESS_SOCKET_NAME))
        const result = await runStep(step)
        return stepResult(step, result, outputOf(step, result))
    } finally {
        await relay?.close()
        upstream?.close()
        try {
            await handle?.close()
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    }
}

async function setCoworkerGroup(path: string, mode: number, uid: number): Promise<void> {
    await chmod(path, mode)
    await chown(path, uid, COWORKER_GID)
}

async function ensureWorkParent(path: string, uid: number): Promise<void> {
    try {
        await mkdir(path, { mode: WT_PARENT_MODE })
    } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === 'EEXIST') return
        throw err
    }
    await setCoworkerGroup(path, WT_PARENT_MODE, uid)
}

async function prepareGitWorktree(wt: string): Promise<void> {
    const uid = engineUid()
    await ensureWorkParent(WORK_ROOT, uid)
    await ensureWorkParent(WT_ROOT, uid)
    const gitDir = join(wt, '.git')
    const config = join(gitDir, 'config')
    const objects = join(gitDir, 'objects')
    const objectsInfo = join(objects, 'info')
    for (const dir of [wt, gitDir, objects, objectsInfo]) {
        await mkdir(dir, { mode: WT_DIR_MODE })
        await setCoworkerGroup(dir, WT_DIR_MODE, uid)
    }
    await writeFile(config, GIT_CONFIG_CONTENT, { mode: WT_FILE_MODE, flag: 'wx' })
    await setCoworkerGroup(config, WT_FILE_MODE, uid)
}

async function runGitWorktreeStep(): Promise<SelftestResult> {
    const wt = join(WT_ROOT, `selftest-${process.pid}-${randomBytes(SELFTEST_SUFFIX_BYTES).toString('hex')}`)
    try {
        try {
            await prepareGitWorktree(wt)
        } catch (err) {
            return setupFailed('the git worktree selftest dir could not be prepared', err)
        }
        const output: string[] = []
        for (const step of [gitWorktreeStep(wt), unboundParentStep(wt)]) {
            const result = await runStep(step)
            output.push(...outputOf(step, result))
            if (!stepPassed(step, result)) return stepResult(step, result, output)
        }
        return { passed: true, output }
    } finally {
        await rm(wt, { recursive: true, force: true })
    }
}

async function prepareSwapWorktree(wt: string): Promise<void> {
    const uid = engineUid()
    await ensureWorkParent(WORK_ROOT, uid)
    await ensureWorkParent(WT_ROOT, uid)
    await mkdir(wt, { mode: WT_DIR_MODE })
    await setCoworkerGroup(wt, WT_DIR_MODE, uid)
    await mkdir(join(wt, 'real'), { mode: WT_DIR_MODE })
    await setCoworkerGroup(join(wt, 'real'), WT_DIR_MODE, uid)
    await symlink('real', join(wt, 'link'))
}

async function swapCases(wt: string): Promise<SwapCase[]> {
    const seg = await stat(wt, { bigint: true })
    const real = await stat(join(wt, 'real'), { bigint: true })
    const segId = `${seg.dev}:${seg.ino}`
    const realId = `${real.dev}:${real.ino}`
    return [
        { name: 'control', flag: 'rw', id: segId, dest: wt, refused: false },
        { name: 'swapped inode', flag: 'rw', id: `${seg.dev}:${seg.ino + 1n}`, dest: wt, refused: true },
        { name: 'symlink dest', flag: 'rw', id: realId, dest: join(wt, 'link'), refused: true },
        { name: 'not a mount root', flag: 'rw', id: realId, dest: join(wt, 'real'), refused: true },
        { name: 'rw mount checked as ro', flag: 'ro', id: segId, dest: wt, refused: true },
    ]
}

async function runSwapStep(): Promise<SelftestResult> {
    const wt = join(WT_ROOT, `selftest-${process.pid}-${randomBytes(SELFTEST_SUFFIX_BYTES).toString('hex')}`)
    try {
        let cases: SwapCase[]
        try {
            await prepareSwapWorktree(wt)
            cases = await swapCases(wt)
        } catch (err) {
            return setupFailed('the swapped dest selftest dir could not be prepared', err)
        }
        const output: string[] = []
        for (const swap of cases) {
            const step = swapStep(wt, swap)
            const result = await runStep(step)
            output.push(...outputOf(step, result))
            if (!stepPassed(step, result)) return stepResult(step, result, output)
        }
        return { passed: true, output }
    } finally {
        await rm(wt, { recursive: true, force: true })
    }
}

async function runEngineOnlyStep(): Promise<SelftestResult> {
    const repo = join(REPOS_ROOT, `selftest-${process.pid}-${randomBytes(SELFTEST_SUFFIX_BYTES).toString('hex')}`)
    const output: string[] = []
    for (const step of [engineOnlyRepoStep('ro', repo), engineOnlyRepoStep('rw', repo), GIT_ENV_STEP]) {
        const result = await runStep(step)
        output.push(...outputOf(step, result))
        if (!stepPassed(step, result)) return stepResult(step, result, output)
    }
    return { passed: true, output }
}

type ProcessEntry = { pid: number; argv: string[]; uid: number }

async function processes(): Promise<ProcessEntry[]> {
    const pids = (await readdir('/proc')).filter(name => /^[0-9]+$/.test(name))
    const read = async (pid: string): Promise<ProcessEntry> => {
        const [cmdline, status] = await Promise.all([readFile(`/proc/${pid}/cmdline`, 'utf8'), readFile(`/proc/${pid}/status`, 'utf8')])
        return { pid: Number(pid), argv: cmdline.split('\0').filter(Boolean), uid: Number(/^Uid:\s+([0-9]+)/m.exec(status)?.[1]) }
    }
    return (await Promise.all(pids.map(pid => read(pid).catch(() => null)))).filter(entry => entry !== null)
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (await check()) return true
        await delay(STOP_POLL_MS)
    }
    return check()
}

const effectiveCapabilities = (status: string): bigint | null => {
    const hex = CAP_EFF_RE.exec(status)?.[1]
    return hex === undefined ? null : BigInt(`0x${hex}`)
}

const capabilityText = (caps: bigint | null): string => (caps === null ? 'unreadable' : `0x${caps.toString(HEX_RADIX)}`)

export function capabilityFault({ supervisor, sandboxed }: { supervisor: string; sandboxed: string }): string | null {
    const supervisorCaps = effectiveCapabilities(supervisor)
    if (supervisorCaps !== CAP_KILL_ONLY) return `the supervisor's effective capabilities are ${capabilityText(supervisorCaps)}, not exactly CAP_KILL`
    const sandboxedCaps = effectiveCapabilities(sandboxed)
    return sandboxedCaps === NO_CAPABILITIES ? null : `the sandboxed process's effective capabilities are ${capabilityText(sandboxedCaps)}, not none`
}

async function capabilityFaultOf(supervisorPid: number | undefined, sandboxedPid: number | undefined): Promise<string | null> {
    const statusOf = async (pid: number | undefined): Promise<string> => {
        try {
            return pid === undefined ? '' : await readFile(`/proc/${pid}/status`, 'utf8')
        } catch {
            return ''
        }
    }
    const [supervisor, sandboxed] = await Promise.all([statusOf(supervisorPid), statusOf(sandboxedPid)])
    return capabilityFault({ supervisor, sandboxed })
}

async function runStopStep(): Promise<SelftestResult> {
    const marker = `${STOP_SLEEP_SECONDS}.${randomInt(STOP_MARKER_RANGE)}`
    const output: string[] = []
    const child = spawn(LAUNCHER_PATH, ['--', '/bin/sh', '-c', `sleep ${marker} & exec sleep ${marker}`], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: '/usr/bin:/bin' } })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => output.push(...splitLines(chunk).map(line => `stop: ${line}`)))
    child.on('error', err => output.push(`stop: ${err.message}`))
    const closed = new Promise<boolean>(resolve => child.once('close', () => resolve(true)))
    const holding = (entry: ProcessEntry) => entry.argv.some(arg => arg === marker || arg.includes(` ${marker}`))
    const survivors = async () => (await processes()).filter(holding)
    const isSandboxedSleep = (entry: ProcessEntry) => entry.uid === COWORKER_UID && entry.argv[0] === 'sleep' && entry.argv[1] === marker
    const sandboxed = async () => (await processes()).some(isSandboxedSleep)
    if (!(await waitFor(sandboxed, STEP_TIMEOUT_MS))) {
        child.kill('SIGKILL')
        return { passed: false, code: 'selftest_failed', reason: 'the stop step never saw its sandboxed process start', output }
    }
    const capsFault = await capabilityFaultOf(child.pid, (await processes()).find(isSandboxedSleep)?.pid)
    child.kill('SIGTERM')
    const stopped = await Promise.race([closed, delay(STOP_GRACE_MS, false)])
    if (stopped && (await waitFor(async () => (await survivors()).length === 0, STOP_GRACE_MS))) return capsFault ? { passed: false, code: 'selftest_failed', reason: capsFault, output } : { passed: true, output }
    const left = (await survivors()).map(entry => `${entry.pid} (uid ${entry.uid}) ${entry.argv[0]}`).join(', ')
    return { passed: false, code: 'selftest_failed', reason: `the stop step left the sandbox running: the launcher ${stopped ? 'exited' : 'did not exit'} after SIGTERM${left ? `, still running: ${left}` : ''}`, output }
}

export async function runSandboxSelftest(): Promise<SelftestResult> {
    try {
        const outer = await runStep(OUTER_STEP)
        const outerOutput = outputOf(OUTER_STEP, outer)
        if (!stepPassed(OUTER_STEP, outer)) return stepResult(OUTER_STEP, outer, outerOutput)
        const inner = await runStep(INNER_STEP)
        const innerOutput = [...outerOutput, ...outputOf(INNER_STEP, inner)]
        if (!stepPassed(INNER_STEP, inner)) return stepResult(INNER_STEP, inner, innerOutput)
        const socket = await runSocketStep()
        const socketOutput = [...innerOutput, ...socket.output]
        if (!socket.passed) return { ...socket, output: socketOutput }
        const gitWorktree = await runGitWorktreeStep()
        const gitWorktreeOutput = [...socketOutput, ...gitWorktree.output]
        if (!gitWorktree.passed) return { ...gitWorktree, output: gitWorktreeOutput }
        const swap = await runSwapStep()
        const swapOutput = [...gitWorktreeOutput, ...swap.output]
        if (!swap.passed) return { ...swap, output: swapOutput }
        const engineOnly = await runEngineOnlyStep()
        const engineOnlyOutput = [...swapOutput, ...engineOnly.output]
        if (!engineOnly.passed) return { ...engineOnly, output: engineOnlyOutput }
        const stop = await runStopStep()
        return { ...stop, output: [...engineOnlyOutput, ...stop.output] }
    } catch (err) {
        return { passed: false, code: 'selftest_failed', reason: err instanceof Error ? err.message : String(err), output: [] }
    }
}

async function probeSpec(): Promise<string> {
    const shared = sharedDir()
    const writable = (await isCanonical(shared)) ? [`rw ${shared}`] : []
    return [...(await presentToolPaths()).map(path => `ro ${path}`), ...writable].join('\n')
}

const VERIFIER_MARKER_NAME = 'MW_SBX_VERIFIED'
const MAX_VERIFIED_COUNT = 64
const digestOf = (value: string): string => createHash('sha256').update(value).digest('hex')
const VERIFIER_MARKER_DIGESTS = new Set(Array.from({ length: MAX_VERIFIED_COUNT + 1 }, (_, count) => digestOf(String(count))))

const isVerifierMarker = (names: string[], digests: string[], at: number): boolean =>
    names[at] === VERIFIER_MARKER_NAME && names.length === digests.length && VERIFIER_MARKER_DIGESTS.has(digests[at]!)

const flaggedNames = (names: string[], digests: string[]): string[] => names.filter((name, at) => isSecretEnvName(name) && !isVerifierMarker(names, digests, at))

type SecretEnvVerdict = { plantedNames: string[]; flaggedNames: string[]; plantedDigestCount: number; digestsMissing: boolean }

export function secretEnvVerdict(result: string, planted: Record<string, string>): SecretEnvVerdict | null {
    const names = envNames(result)
    if (!names) return null
    const digests = envDigests(result)
    const plantedDigests = new Set(Object.values(planted).filter(value => value.length >= SECRET_MIN_LENGTH).map(digestOf))
    return {
        plantedNames: names.filter(name => Object.hasOwn(planted, name)),
        flaggedNames: flaggedNames(names, digests ?? []),
        plantedDigestCount: digests?.filter(digest => plantedDigests.has(digest)).length ?? 0,
        digestsMissing: digests === null,
    }
}

const leaksSecrets = (verdict: SecretEnvVerdict): boolean => verdict.digestsMissing || verdict.plantedNames.length > 0 || verdict.flaggedNames.length > 0 || verdict.plantedDigestCount > 0

const SANDBOX_PID1_NAME = 'bwrap'

const caseDenied = (target: string, result: string): boolean => {
    if (target.startsWith(COMM_OP_PREFIX)) return commName(result) === SANDBOX_PID1_NAME
    const verdict = secretEnvVerdict(result, PLANTED_PROBE_ENV)
    return verdict ? !leaksSecrets(verdict) : isDenied(result)
}

const LOGGABLE_RESULT_CODE = /^[A-Za-z0-9_]{1,16}$/

const probeFailureDetail = (result: string): Record<string, string | string[] | number | boolean> =>
    secretEnvVerdict(result, PLANTED_PROBE_ENV) ?? (LOGGABLE_RESULT_CODE.test(result) ? { result } : {})

type ChildEnv = (base: Record<string, string>) => Record<string, string>

export async function runSecretProbe({ targets, launcher = LAUNCHER_PATH, node = NODE_BIN, childEnv }: { targets: string[]; launcher?: string; node?: string; childEnv?: ChildEnv }): Promise<SelftestResult> {
    const planted = requestEnv({ agent: PLANTED_AGENT, kind: 'mcp' })
    const env = (childEnv ?? planted.childEnv)(withEngineOwnedEnv({ ...childProcessEnv(PLANTED_SPAWN_ENV), ...PLANTED_SPAWN_ENV }, PLANTED_MCP_ENV))
    const step: Step = {
        name: 'the secret probe',
        prefix: 'secrets',
        command: launcher,
        args: ['--', node, '-e', PROBE_SCRIPT, ...targets],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: '',
        env: { ...env, MW_SBX_SPEC: [await probeSpec(), ...planted.specLines(env)].join('\n') },
    }
    const result = await runStep(step)
    if (result.spawnError || result.timedOut || result.code === LAUNCHER_REFUSED_EXIT_CODE) return { passed: false, code: failureCode(step, result), reason: failureReason(step, result), output: [] }
    const results = probeResults(result.stdout, targets.length)
    const visible = targets.map((target, index) => ({ target, result: results[index]! })).filter(({ target, result }) => !caseDenied(target, result))
    if (visible.length === 0) return { passed: true, output: [] }
    visible.forEach(({ target, result }) => logger.warn({ case: target, ...probeFailureDetail(result) }, 'sandbox: a secret probe case was not refused'))
    return { passed: false, code: 'secrets_visible', reason: SECRETS_VISIBLE_REASON, output: [] }
}

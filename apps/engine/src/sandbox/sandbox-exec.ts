import { execFile, type ExecFileOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, chown, lstat, mkdir, open, rm, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { SANDBOX_UNAVAILABLE, type SandboxReason, type SandboxRefusal, type SandboxStatus } from '@moldwright/contracts'
import type { SecretBearingAgent } from '../agents/shared-env.js'
import type { AgentConfig } from '../agents/types.js'
import { env as engineEnv } from '../config/env.js'
import { mcpCwdDir, sbxHomeRoot, sharedDir, workspaceDir } from '../config/paths.js'
import { COWORKER_GID } from '../datadir/coworker-user.js'
import { containsPath, PINNED_DIR_FLAGS, pinnedPath, prepareSandboxRoot } from '../datadir/permissions.js'
import { logger } from '../lib/logger.js'
import type { RunLineage } from '../runtime/context.js'
import { extraRootsAllowed, fsExtraRoots } from '../tools/builtin/filesystem.js'
import { isEverosServer } from '../tools/mcp-everos.js'
import { startBridgeRelay, startEgressProxy, type EgressDecision } from './egress-proxy.js'
import { isCanonical, presentToolPaths } from './probe.js'
import { EGRESS_PORT, holdsSecretValue, requestEnv, SANDBOX_ENV, valueCarriesUrlCredentials, type LaunchableMcpServer, type SandboxKind } from './sandbox-env.js'
import { sandboxStatus } from './status.js'

const LAUNCHER_PATH = '/usr/local/libexec/mw-sbx'
const RUN_ROOT = '/run/mw-sbx'
const RUN_DIR_MODE = 0o750
const KEEP_OWNER = -1
const RUN_ID_BYTES = 8
const MAX_PORT = 65_535
const MAX_ENV_LINES = 128
const MAX_COWORKER_ENV_LINES = 64
const ENV_LINE_PREFIX = 'env '
const ENGINE_ENV_PREFIX = 'RERUN_'
const LAUNCHER_REFUSED_EXIT = 125
const BWRAP_FAILED_EXIT = 1
const REFUSAL_PREFIX = 'mw-sbx: refused:'
const BWRAP_PREFIX = 'bwrap: '

const PRELUDE = [
    'd=$1; ports=$(IFS=,; echo $2); shift 2',
    `for p in ${EGRESS_PORT} $ports; do`,
    `  if [ "$p" = ${EGRESS_PORT} ]; then s="$d/egress.sock"; else s="$d/bridge-$p.sock"; fi`,
    '  socat "TCP-LISTEN:$p,bind=127.0.0.1,reuseaddr,fork" "UNIX-CONNECT:$s" </dev/null >/dev/null 2>&1 &',
    'done',
    `for p in ${EGRESS_PORT} $ports; do`,
    '  h=$(printf %04X "$p"); i=0',
    '  while [ $i -lt 40 ] && ! grep -q ":$h 00000000:0000 0A" /proc/net/tcp; do i=$((i+1)); sleep 0.05; done',
    'done',
    'mkdir -p "$HOME"',
    'exec "$@"',
].join('\n')

export const PRELUDE_ARGV = ['--', '/bin/sh', '-c', PRELUDE, 'mw-sbx']

const REASONS: Record<SandboxReason, string> = {
    selftest_pending: 'the sandbox check has not run yet',
    selftest_running: 'the sandbox check is still running',
    launcher_missing: 'the sandbox launcher is not installed',
    launcher_refused: 'the sandbox launcher refused the command',
    selftest_failed: 'the sandbox check failed',
    coworker_absent: 'the sandbox user is absent',
    permissions_not_prepared: 'the sandbox folders are not prepared',
    secrets_visible: 'secrets are visible to the sandbox',
    data_dir_unsupported: 'the data dir is not supported by the sandbox',
    legacy_worktree: 'legacy worktree',
    worktree_grants_disabled: 'job worktree grants are disabled in this release',
}

export class SandboxUnavailableError extends Error {
    readonly code: SandboxReason

    constructor(code: SandboxReason) {
        super(`${SANDBOX_UNAVAILABLE}: ${REASONS[code]}`)
        this.name = 'SandboxUnavailableError'
        this.code = code
    }

    refusal(): SandboxRefusal {
        return { error: this.message, errorCode: 'sandbox_unavailable', sandboxReason: this.code }
    }
}

type SandboxRequest = {
    agent: SecretBearingAgent & { hubAgentId?: string; config: AgentConfig }
    kind: SandboxKind
    lineage?: RunLineage
    mcpServer?: LaunchableMcpServer
    pinnedOrigin?: string
    bridgePorts?: number[]
    codexHome?: string
}

export type SandboxDeps = { status?: () => SandboxStatus; launcher?: string; runRoot?: string; onEgress?: (decision: EgressDecision) => void }

export type Sandbox = {
    command: string
    argv: (cmd: string, args: string[]) => string[]
    env: (base: Record<string, string>) => Record<string, string>
    cwd: string
    runDir: string
    bridgePorts: string
    close: () => Promise<void>
}

export type OpenSandbox = (request: SandboxRequest) => Promise<Sandbox>

export type SandboxRunner = (file: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string; stderr: string }>

const execFileAsync = promisify(execFile) as unknown as SandboxRunner

function checkRequest({ kind, mcpServer, pinnedOrigin, bridgePorts = [], codexHome }: SandboxRequest): void {
    if (pinnedOrigin !== undefined && !(kind === 'mcp' && mcpServer && isEverosServer(mcpServer))) throw new Error('a pinned origin is only for the EverOS MCP server')
    if (bridgePorts.some(port => !Number.isInteger(port) || port <= 0 || port > MAX_PORT || port === EGRESS_PORT)) throw new Error('a bridge port is not a usable port')
    if (codexHome !== undefined && (kind !== 'codex' || codexHome === sbxHomeRoot() || !containsPath(sbxHomeRoot(), codexHome))) throw new Error('a codex home must be an engine folder under the sandbox homes')
}

async function prepareOrRefuse(root: string): Promise<void> {
    if (!(await prepareSandboxRoot(root))) throw new SandboxUnavailableError('permissions_not_prepared')
}

async function refuseJobWorktree({ agent, lineage }: SandboxRequest): Promise<void> {
    const worktrees = lineage?.jobRef ? fsExtraRoots(agent.config, await extraRootsAllowed(agent), lineage) : []
    if (worktrees.length === 0) return
    const gitlinks = await Promise.all(worktrees.map(async wt => (await lstat(join(wt, '.git')).catch(() => null))?.isFile() === true))
    throw new SandboxUnavailableError(gitlinks.includes(true) ? 'legacy_worktree' : 'worktree_grants_disabled')
}

async function bindLines(request: SandboxRequest): Promise<{ binds: string[]; cwd: string }> {
    const { agent, kind, codexHome } = request
    await refuseJobWorktree(request)
    const workspace = workspaceDir(agent.id)
    const mcpCwd = kind === 'mcp' ? mcpCwdDir(agent.id) : undefined
    await prepareOrRefuse(workspace)
    if (mcpCwd) await prepareOrRefuse(mcpCwd)
    const shared = agent.config.tools.shared ? sharedDir() : undefined
    if (shared) {
        await mkdir(shared, { recursive: true })
        await prepareOrRefuse(shared)
    }
    if (codexHome && !(await isCanonical(codexHome))) throw new Error('the codex home is not a real folder')
    const present = await presentToolPaths()
    const writable = [workspace, mcpCwd, shared].filter(path => path !== undefined)
    return {
        binds: [...present.map(path => `ro ${path}`), ...writable.map(path => `rw ${path}`), ...(codexHome ? [`rw ${codexHome}`] : [])],
        cwd: mcpCwd ?? workspace,
    }
}

type Closable = { close: () => Promise<void> }

async function openRunDir(dir: string): Promise<FileHandle> {
    await mkdir(dir, { mode: RUN_DIR_MODE })
    return open(dir, PINNED_DIR_FLAGS)
}

async function startRelays(runDir: FileHandle, request: SandboxRequest, opened: Closable[], onEgress?: (decision: EgressDecision) => void): Promise<void> {
    await chmod(pinnedPath(runDir), RUN_DIR_MODE)
    await chown(pinnedPath(runDir), KEEP_OWNER, COWORKER_GID)
    opened.push(await startEgressProxy({ socketPath: pinnedPath(runDir, 'egress.sock'), sandbox: `${request.agent.id}:${request.kind}`, hubBaseUrl: engineEnv().RERUN_HUB_BASE_URL, pinnedOrigin: request.pinnedOrigin, group: COWORKER_GID, onDecision: onEgress }))
    const bridges = await Promise.allSettled((request.bridgePorts ?? []).map(port => startBridgeRelay({ socketPath: pinnedPath(runDir, `bridge-${port}.sock`), port, group: COWORKER_GID })))
    for (const bridge of bridges) if (bridge.status === 'fulfilled') opened.push(bridge.value)
    const failed = bridges.find(bridge => bridge.status === 'rejected')
    if (failed) throw failed.reason
}

async function closeRelays(dir: string, opened: Closable[], dirHandle?: FileHandle): Promise<void> {
    await Promise.allSettled(opened.map(relay => relay.close()))
    try {
        await dirHandle?.close()
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

export async function openSandbox(request: SandboxRequest, { status = sandboxStatus, launcher = LAUNCHER_PATH, runRoot = RUN_ROOT, onEgress }: SandboxDeps = {}): Promise<Sandbox> {
    checkRequest(request)
    const current = status()
    if (!current.available) throw new SandboxUnavailableError(current.code)
    const { binds, cwd } = await bindLines(request)
    const { secretValues, ownEnv, childEnv, specLines } = requestEnv(request)
    const server = request.mcpServer
    if (server && [server.command ?? '', ...server.args].some(part => holdsSecretValue(part, secretValues) || valueCarriesUrlCredentials(part))) throw new Error(`the MCP server "${server.name}" was not started: its command line holds a secret`)
    const dir = join(runRoot, `s-${randomBytes(RUN_ID_BYTES).toString('hex')}`)
    const opened: Closable[] = []
    let dirHandle: FileHandle | undefined
    let closing: Promise<void> | undefined
    const close = (): Promise<void> => (closing ??= closeRelays(dir, opened, dirHandle))
    try {
        dirHandle = await openRunDir(dir)
        await startRelays(dirHandle, request, opened, onEgress)
    } catch (err) {
        await close()
        logger.warn({ agentId: request.agent.id, err: (err as Error).message }, 'sandbox: egress setup failed')
        throw new SandboxUnavailableError('selftest_failed')
    }
    const bridgePorts = (request.bridgePorts ?? []).join(',')
    return {
        command: launcher,
        argv: (cmd, args) => [...PRELUDE_ARGV, dir, bridgePorts, cmd, ...args],
        env: base => {
            const env = childEnv(base)
            const envLines = specLines(env)
            const coworkerNames = new Set([...Object.keys(request.agent.env), ...Object.keys(request.mcpServer?.env ?? {})])
            const engineNames = new Set([...Object.keys(SANDBOX_ENV), ...Object.keys(ownEnv)])
            const coworkerLines = envLines.map(line => line.slice(ENV_LINE_PREFIX.length)).filter(name => coworkerNames.has(name) && !engineNames.has(name) && !name.startsWith(ENGINE_ENV_PREFIX))
            if (coworkerLines.length > MAX_COWORKER_ENV_LINES || envLines.length > MAX_ENV_LINES) throw new SandboxUnavailableError('launcher_refused')
            return { ...env, MW_SBX_SPEC: [...binds, `ro ${dir}`, ...envLines, `cwd ${cwd}`].join('\n') }
        },
        cwd,
        runDir: dir,
        bridgePorts,
        close,
    }
}

export function launcherFailure(exit: number | string | null, stderr: string): SandboxUnavailableError | null {
    if (exit === 'ENOENT' || exit === 'EACCES') return new SandboxUnavailableError('launcher_missing')
    const first = stderr.split('\n', 1)[0]!
    const refused = (exit === LAUNCHER_REFUSED_EXIT && first.startsWith(REFUSAL_PREFIX)) || (exit === BWRAP_FAILED_EXIT && first.startsWith(BWRAP_PREFIX))
    if (!refused) return null
    logger.warn({ exit, line: first }, 'sandbox: launcher refused the spawn')
    return new SandboxUnavailableError('launcher_refused')
}

function sandboxErrorIn(error: unknown): SandboxUnavailableError | null {
    if (error instanceof SandboxUnavailableError) return error
    return error instanceof Error && error.cause ? sandboxErrorIn(error.cause) : null
}

export function sandboxReasonOf(error: unknown): SandboxReason | null {
    const typed = sandboxErrorIn(error)
    if (typed) return typed.code
    const text = error instanceof Error ? error.message : String(error)
    const found = Object.entries(REASONS).find(([, reason]) => text.includes(`${SANDBOX_UNAVAILABLE}: ${reason}`))
    return found ? (found[0] as SandboxReason) : null
}

export async function runInSandbox(open: OpenSandbox, request: SandboxRequest, cmd: string, args: string[], options: ExecFileOptions & { env: Record<string, string> }, run: SandboxRunner = execFileAsync): Promise<{ stdout: string; stderr: string }> {
    const sandbox = await open(request)
    try {
        return await run(sandbox.command, sandbox.argv(cmd, args), { ...options, cwd: sandbox.cwd, env: sandbox.env(options.env) })
    } catch (err) {
        const { code, stderr } = err as { code?: unknown; stderr?: string }
        throw launcherFailure(typeof code === 'number' || typeof code === 'string' ? code : null, stderr ?? '') ?? err
    } finally {
        await sandbox.close()
    }
}

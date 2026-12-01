import { execFile, type ExecFileOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, chown, mkdir, realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { SANDBOX_UNAVAILABLE, type SandboxReason, type SandboxStatus } from '@moldwright/contracts'
import type { AgentConfig, McpServer } from '../agents/types.js'
import { env as engineEnv } from '../config/env.js'
import { mcpCwdDir, mcpPackagesDir, sbxHomeRoot, sharedDir, toolsDir, workspaceDir } from '../config/paths.js'
import { COWORKER_GID } from '../datadir/coworker-user.js'
import { containsPath, prepareJobTree, prepareSandboxRoot } from '../datadir/permissions.js'
import { logger } from '../lib/logger.js'
import type { RunLineage } from '../runtime/context.js'
import { extraRootsAllowed, fsExtraRoots } from '../tools/builtin/filesystem.js'
import { isEverosServer } from '../tools/mcp-everos.js'
import { startBridgeRelay, startEgressProxy } from './egress-proxy.js'
import { sandboxStatus } from './status.js'

const LAUNCHER_PATH = '/usr/local/libexec/mw-sbx'
const RUN_ROOT = '/run/mw-sbx'
const APP_DIR = '/app'
const RUN_DIR_MODE = 0o750
const KEEP_OWNER = -1
const RUN_ID_BYTES = 8
const EGRESS_PORT = 3128
const MAX_PORT = 65_535
const LAUNCHER_REFUSED_EXIT = 125
const BWRAP_FAILED_EXIT = 1
const REFUSAL_PREFIX = 'mw-sbx: refused:'
const BWRAP_PREFIX = 'bwrap:'
const LEGACY_WORKTREE = 'legacy worktree'
const PROXY_URL = `http://127.0.0.1:${EGRESS_PORT}`
const LAUNCHER_DROPPED_PREFIXES = ['LD_', 'MALLOC_', 'MW_SBX_']
const DROPPED_NAMES = new Set(['GCONV_PATH', 'GLIBC_TUNABLES', 'LOCPATH', 'HOSTALIASES', 'RES_OPTIONS', 'LOCALDOMAIN', 'NLSPATH', 'TMPDIR', 'GETCONF_DIR', 'NIS_PATH', 'RESOLV_HOST_CONF', 'TZDIR', 'DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS'])

const PRELUDE = [
    `for p in ${EGRESS_PORT} $MW_SBX_BRIDGE_PORTS; do`,
    `  if [ "$p" = ${EGRESS_PORT} ]; then s="$MW_SBX_RUN_DIR/egress.sock"; else s="$MW_SBX_RUN_DIR/bridge-$p.sock"; fi`,
    '  socat "TCP-LISTEN:$p,bind=127.0.0.1,reuseaddr,fork" "UNIX-CONNECT:$s" </dev/null >/dev/null 2>&1 &',
    'done',
    `for p in ${EGRESS_PORT} $MW_SBX_BRIDGE_PORTS; do`,
    '  h=$(printf %04X "$p"); i=0',
    '  while [ $i -lt 40 ] && ! grep -q ":$h 00000000:0000 0A" /proc/net/tcp; do i=$((i+1)); sleep 0.05; done',
    'done',
    'unset MW_SBX_RUN_DIR MW_SBX_BRIDGE_PORTS',
    'mkdir -p "$HOME"',
    'exec "$@"',
].join('\n')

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
}

export class SandboxUnavailableError extends Error {
    readonly code: SandboxReason

    constructor(code: SandboxReason, legacyWorktree = false) {
        super(`${SANDBOX_UNAVAILABLE}: ${legacyWorktree ? LEGACY_WORKTREE : REASONS[code]}`)
        this.name = 'SandboxUnavailableError'
        this.code = code
    }
}

type SandboxRequest = {
    agent: { id: string; hubAgentId?: string; config: AgentConfig }
    kind: 'shell' | 'mcp' | 'claude' | 'codex'
    lineage?: RunLineage
    mcpServer?: McpServer
    pinnedOrigin?: string
    bridgePorts?: number[]
    codexHome?: string
}

type SandboxDeps = { status?: () => SandboxStatus; launcher?: string; runRoot?: string }

export type Sandbox = {
    command: string
    argv: (cmd: string, args: string[]) => string[]
    env: (base: Record<string, string>) => Record<string, string>
    cwd: string
    close: () => Promise<void>
}

export type OpenSandbox = (request: SandboxRequest) => Promise<Sandbox>

export type SandboxRunner = (file: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string; stderr: string }>

const execFileAsync = promisify(execFile) as unknown as SandboxRunner

const isCanonical = async (path: string): Promise<boolean> => (await realpath(path).catch(() => null)) === path

function checkRequest({ kind, mcpServer, pinnedOrigin, bridgePorts = [], codexHome }: SandboxRequest): void {
    if (pinnedOrigin !== undefined && !(kind === 'mcp' && mcpServer && isEverosServer(mcpServer))) throw new Error('a pinned origin is only for the EverOS MCP server')
    if (bridgePorts.some(port => !Number.isInteger(port) || port <= 0 || port > MAX_PORT || port === EGRESS_PORT)) throw new Error('a bridge port is not a usable port')
    if (codexHome !== undefined && (kind !== 'codex' || codexHome === sbxHomeRoot() || !containsPath(sbxHomeRoot(), codexHome))) throw new Error('a codex home must be an engine folder under the sandbox homes')
}

async function prepareOrRefuse(root: string): Promise<void> {
    if (!(await prepareSandboxRoot(root))) throw new SandboxUnavailableError('permissions_not_prepared')
}

async function prepareJob(job: string): Promise<void> {
    const prepared = await prepareJobTree(job)
    if (prepared.ok) return
    logger.warn({ path: job, reason: prepared.reason }, 'sandbox: job tree refused')
    throw new SandboxUnavailableError('permissions_not_prepared', prepared.reason === LEGACY_WORKTREE)
}

const jobBinds = (wt: string): string[] => [`rw ${wt}`, `rw ${wt}/.git`, ...['config', 'hooks', 'info', 'objects/info'].map(path => `ro ${wt}/.git/${path}`)]

async function bindLines(request: SandboxRequest): Promise<{ binds: string[]; cwd: string }> {
    const { agent, kind, lineage, codexHome } = request
    const workspace = workspaceDir(agent.id)
    const mcpCwd = kind === 'mcp' ? mcpCwdDir(agent.id) : undefined
    await prepareOrRefuse(workspace)
    if (mcpCwd) await prepareOrRefuse(mcpCwd)
    const jobs = lineage?.jobRef ? fsExtraRoots(agent.config, await extraRootsAllowed(agent), lineage) : []
    await Promise.all(jobs.map(prepareJob))
    const shared = agent.config.tools.shared ? sharedDir() : undefined
    if (shared) {
        await mkdir(shared, { recursive: true })
        await prepareOrRefuse(shared)
    }
    if (codexHome && !(await isCanonical(codexHome))) throw new Error('the codex home is not a real folder')
    const tools = toolsDir()
    const optional = [APP_DIR, resolve(tools, 'bin'), resolve(tools, 'everos-mcp'), resolve(tools, 'uv-python'), mcpPackagesDir()]
    const present = (await Promise.all(optional.map(async path => ((await isCanonical(path)) ? path : null)))).filter(path => path !== null)
    const writable = [workspace, mcpCwd, shared].filter(path => path !== undefined)
    return {
        binds: [...present.map(path => `ro ${path}`), ...writable.map(path => `rw ${path}`), ...jobs.flatMap(jobBinds), ...(codexHome ? [`rw ${codexHome}`] : [])],
        cwd: mcpCwd ?? workspace,
    }
}

const droppedName = (name: string): boolean => DROPPED_NAMES.has(name) || LAUNCHER_DROPPED_PREFIXES.some(prefix => name.startsWith(prefix))

function sandboxEnv(base: Record<string, string>, overlay: Record<string, string>): Record<string, string> {
    const kept = Object.entries(base).filter(([name]) => !droppedName(name))
    return {
        ...Object.fromEntries(kept),
        HTTP_PROXY: PROXY_URL,
        HTTPS_PROXY: PROXY_URL,
        ALL_PROXY: PROXY_URL,
        http_proxy: PROXY_URL,
        https_proxy: PROXY_URL,
        all_proxy: PROXY_URL,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        npm_config_proxy: PROXY_URL,
        npm_config_https_proxy: PROXY_URL,
        HOME: '/tmp/home',
        XDG_CACHE_HOME: '/tmp/cache',
        UV_CACHE_DIR: '/tmp/uv',
        npm_config_cache: '/tmp/npm',
        TMPDIR: '/tmp',
        ...overlay,
    }
}

type Closable = { close: () => Promise<void> }

async function startRelays(dir: string, request: SandboxRequest, opened: Closable[]): Promise<void> {
    await mkdir(dir, { mode: RUN_DIR_MODE })
    await chmod(dir, RUN_DIR_MODE)
    await chown(dir, KEEP_OWNER, COWORKER_GID)
    opened.push(await startEgressProxy({ socketPath: join(dir, 'egress.sock'), sandbox: `${request.agent.id}:${request.kind}`, hubBaseUrl: engineEnv().RERUN_HUB_BASE_URL, pinnedOrigin: request.pinnedOrigin, group: COWORKER_GID }))
    await Promise.all((request.bridgePorts ?? []).map(async port => opened.push(await startBridgeRelay({ socketPath: join(dir, `bridge-${port}.sock`), port, group: COWORKER_GID }))))
}

async function closeRelays(dir: string, opened: Closable[]): Promise<void> {
    await Promise.allSettled(opened.map(relay => relay.close()))
    await rm(dir, { recursive: true, force: true })
}

export async function openSandbox(request: SandboxRequest, { status = sandboxStatus, launcher = LAUNCHER_PATH, runRoot = RUN_ROOT }: SandboxDeps = {}): Promise<Sandbox> {
    checkRequest(request)
    const current = status()
    if (!current.available) throw new SandboxUnavailableError(current.code)
    const { binds, cwd } = await bindLines(request)
    const dir = join(runRoot, `s-${randomBytes(RUN_ID_BYTES).toString('hex')}`)
    const opened: Closable[] = []
    let closing: Promise<void> | undefined
    const close = (): Promise<void> => (closing ??= closeRelays(dir, opened))
    try {
        await startRelays(dir, request, opened)
    } catch (err) {
        await close()
        logger.warn({ agentId: request.agent.id, err: (err as Error).message }, 'sandbox: egress setup failed')
        throw new SandboxUnavailableError('selftest_failed')
    }
    const spec = [...binds, `ro ${dir}`, `cwd ${cwd}`].join('\n')
    const overlay = { MW_SBX_SPEC: spec, MW_SBX_RUN_DIR: dir, MW_SBX_BRIDGE_PORTS: (request.bridgePorts ?? []).join(' ') }
    return {
        command: launcher,
        argv: (cmd, args) => ['--', '/bin/sh', '-c', PRELUDE, 'mw-sbx', cmd, ...args],
        env: base => sandboxEnv(base, overlay),
        cwd,
        close,
    }
}

export function launcherFailure(exit: unknown, stderr = ''): SandboxUnavailableError | null {
    if (exit === 'ENOENT') return new SandboxUnavailableError('launcher_missing')
    const lines = stderr.split('\n')
    const refusal = lines.find(line => line.startsWith(REFUSAL_PREFIX))
    const refused = refusal !== undefined && (exit === undefined || exit === LAUNCHER_REFUSED_EXIT)
    const bwrapFailed = lines[0]!.startsWith(BWRAP_PREFIX) && (exit === undefined || exit === BWRAP_FAILED_EXIT)
    if (!refused && !bwrapFailed) return null
    logger.warn({ exit, line: refusal ?? lines[0] }, 'sandbox: launcher refused the spawn')
    return new SandboxUnavailableError('launcher_refused')
}

export async function runInSandbox(open: OpenSandbox, request: SandboxRequest, cmd: string, args: string[], options: ExecFileOptions & { env: Record<string, string> }, run: SandboxRunner = execFileAsync): Promise<{ stdout: string; stderr: string }> {
    const sandbox = await open(request)
    try {
        return await run(sandbox.command, sandbox.argv(cmd, args), { ...options, cwd: sandbox.cwd, env: sandbox.env(options.env) })
    } catch (err) {
        const { code, stderr } = err as { code?: unknown; stderr?: string }
        throw launcherFailure(code, stderr) ?? err
    } finally {
        await sandbox.close()
    }
}

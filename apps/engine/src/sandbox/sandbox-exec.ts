import { execFile, type ExecFileOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, chown, lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { SANDBOX_UNAVAILABLE, type SandboxReason, type SandboxRefusal, type SandboxStatus } from '@moldwright/contracts'
import type { AgentConfig, McpServer } from '../agents/types.js'
import { env as engineEnv } from '../config/env.js'
import { mcpCwdDir, mcpPackagesDir, sbxHomeRoot, sharedDir, toolsDir, workspaceDir } from '../config/paths.js'
import { COWORKER_GID } from '../datadir/coworker-user.js'
import { containsPath, prepareSandboxRoot } from '../datadir/permissions.js'
import { isMcpRefusedEnv, isSpawnRefusedEnvKey } from '../lib/child-env.js'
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
const BWRAP_PREFIX = 'bwrap: '
const PROXY_URL = `http://127.0.0.1:${EGRESS_PORT}`
const SANDBOX_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const ENGINE_LOCALE_NAMES = ['LANG', 'TERM', 'TZ']
const ENGINE_LOCALE_PREFIX = 'LC_'
const SANDBOX_ENV = {
    PATH: SANDBOX_PATH,
    HOME: '/tmp/home',
    TMPDIR: '/tmp',
    XDG_CACHE_HOME: '/tmp/cache',
    UV_CACHE_DIR: '/tmp/uv',
    npm_config_cache: '/tmp/npm',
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
    GIT_TERMINAL_PROMPT: '0',
}
const LAUNCHER_KEPT_NAMES = ['PATH', 'HOME', ...ENGINE_LOCALE_NAMES]
const LAUNCHER_DENIED_ENV_RE = /^(?:LD_|MALLOC_|MW_SBX_|GIT_CONFIG)|^(?:GCONV_PATH|GLIBC_TUNABLES|LOCPATH|HOSTALIASES|RES_OPTIONS|LOCALDOMAIN|NLSPATH|TMPDIR|GETCONF_DIR|NIS_PATH|RESOLV_HOST_CONF|TZDIR)$/
const ENV_LINE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const GIT_CREDENTIAL_ENV_RE = /^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|SSH_ASKPASS|GIT_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_CREDENTIAL_\w*|GIT_CONFIG\w*)$/

const PRELUDE = [
    `for p in ${EGRESS_PORT} $SBX_BRIDGE_PORTS; do`,
    `  if [ "$p" = ${EGRESS_PORT} ]; then s="$SBX_RUN_DIR/egress.sock"; else s="$SBX_RUN_DIR/bridge-$p.sock"; fi`,
    '  socat "TCP-LISTEN:$p,bind=127.0.0.1,reuseaddr,fork" "UNIX-CONNECT:$s" </dev/null >/dev/null 2>&1 &',
    'done',
    `for p in ${EGRESS_PORT} $SBX_BRIDGE_PORTS; do`,
    '  h=$(printf %04X "$p"); i=0',
    '  while [ $i -lt 40 ] && ! grep -q ":$h 00000000:0000 0A" /proc/net/tcp; do i=$((i+1)); sleep 0.05; done',
    'done',
    'unset SBX_RUN_DIR SBX_BRIDGE_PORTS',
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
    const tools = toolsDir()
    const optional = [APP_DIR, resolve(tools, 'bin'), resolve(tools, 'everos-mcp'), resolve(tools, 'uv-python'), mcpPackagesDir()]
    const present = (await Promise.all(optional.map(async path => ((await isCanonical(path)) ? path : null)))).filter(path => path !== null)
    const writable = [workspace, mcpCwd, shared].filter(path => path !== undefined)
    return {
        binds: [...present.map(path => `ro ${path}`), ...writable.map(path => `rw ${path}`), ...(codexHome ? [`rw ${codexHome}`] : [])],
        cwd: mcpCwd ?? workspace,
    }
}

const engineLocaleEnv = (): Record<string, string> =>
    Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && (ENGINE_LOCALE_NAMES.includes(entry[0]) || entry[0].startsWith(ENGINE_LOCALE_PREFIX))))

function kindEnv({ kind, codexHome }: SandboxRequest): Record<string, string> {
    if (kind === 'codex' && codexHome) return { CODEX_HOME: codexHome }
    return {}
}

function sandboxEnv(request: SandboxRequest, base: Record<string, string>, overlay: Record<string, string>): Record<string, string> {
    const refused = (name: string, value: string): boolean => GIT_CREDENTIAL_ENV_RE.test(name.toUpperCase()) || (request.kind === 'mcp' ? isMcpRefusedEnv(name, value) : isSpawnRefusedEnvKey(name))
    const own = Object.fromEntries(Object.entries(base).filter(([name, value]) => !refused(name, value)))
    return { ...engineLocaleEnv(), ...own, ...kindEnv(request), ...SANDBOX_ENV, ...overlay }
}

const needsEnvLine = (name: string): boolean =>
    ENV_LINE_NAME_RE.test(name) && !LAUNCHER_DENIED_ENV_RE.test(name) && !LAUNCHER_KEPT_NAMES.includes(name) && !name.startsWith(ENGINE_LOCALE_PREFIX)

const envLines = (env: Record<string, string>): string[] => Object.keys(env).filter(needsEnvLine).map(name => `env ${name}`)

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
    const overlay = { SBX_RUN_DIR: dir, SBX_BRIDGE_PORTS: (request.bridgePorts ?? []).join(' ') }
    return {
        command: launcher,
        argv: (cmd, args) => ['--', '/bin/sh', '-c', PRELUDE, 'mw-sbx', cmd, ...args],
        env: base => {
            const env = sandboxEnv(request, base, overlay)
            return { ...env, MW_SBX_SPEC: [...binds, `ro ${dir}`, ...envLines(env), `cwd ${cwd}`].join('\n') }
        },
        cwd,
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

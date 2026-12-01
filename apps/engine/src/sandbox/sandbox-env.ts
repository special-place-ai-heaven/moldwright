import type { McpServer } from '@moldwright/contracts'
import { LABEL_ENV_NAMES } from '../agents/session-labels.js'
import { agentSecretValues, isSecretEnvName, SECRET_MIN_LENGTH, shortSecretValues, type SecretBearingAgent } from '../agents/shared-env.js'
import { isEngineEnvName, isMcpRefusedEnv, isSpawnRefusedEnvKey } from '../lib/child-env.js'

export const EGRESS_PORT = 3128
const PROXY_URL = `http://127.0.0.1:${EGRESS_PORT}`
const SANDBOX_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const ENGINE_LOCALE_NAMES = ['LANG', 'TERM', 'TZ']
const LAUNCHER_KEPT_NAMES = ['PATH', 'HOME', ...ENGINE_LOCALE_NAMES]
const LAUNCHER_SET_NAME = 'TMPDIR'
const LOCALE_PREFIX = 'LC_'
const ENGINE_SET_NAMES: readonly string[] = ['RERUN_WORKSPACE', ...LABEL_ENV_NAMES]
const ENV_LINE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const LAUNCHER_DENIED_ENV_RE = /^(?:LD_|MALLOC_|MW_SBX_|GIT_CONFIG)|^(?:GCONV_PATH|GLIBC_TUNABLES|LOCPATH|HOSTALIASES|RES_OPTIONS|LOCALDOMAIN|NLSPATH|TMPDIR|GETCONF_DIR|NIS_PATH|RESOLV_HOST_CONF|TZDIR)$/
const URL_ENV_NAME_SUFFIX = '_URL'
const URL_USERINFO_RE = /:\/\/[^/?#]*@/
const BARE_USERINFO_RE = /[^\s/?#@:]*:(?!\/\/)[^\s?#@]*@/
const URL_IN_VALUE_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`,;<>()[\]{}|]*/gi
const URL_TO_SPACE_RE = /[a-z][a-z0-9+.-]*:\/\/\S*/gi
const URL_START_RE = /^[a-z][a-z0-9+.-]*:\/\//i
const PERCENT_ESCAPE_RE = /%[0-9a-f]{2}/i
const SECRET_PARAM_NAME_RE = /token|key|secret|pass|pwd|auth|sig|credential/i
const MAX_DECODE_ROUNDS = 4

export const SANDBOX_ENV: Record<string, string> = {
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

const decodedOnce = (value: string): string | null => {
    try {
        return decodeURIComponent(value)
    } catch {
        return null
    }
}

const textHoldsSecretValue = (text: string, secretValues: readonly string[]): boolean =>
    secretValues.some(secret => (secret.length < SECRET_MIN_LENGTH ? text === secret : text.includes(secret)))

type PercentDecodings = { forms: string[]; end: 'stable' | 'malformed' | 'capped' }

const percentDecodings = (value: string): PercentDecodings => {
    const forms = [value]
    for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
        const last = forms[forms.length - 1]!
        const decoded = decodedOnce(last)
        if (decoded === null) return { forms, end: 'malformed' }
        if (decoded === last) return { forms, end: 'stable' }
        forms.push(decoded)
    }
    return { forms, end: 'capped' }
}

export const holdsSecretValue = (value: string, secretValues: readonly string[]): boolean => {
    const { forms, end } = percentDecodings(value)
    return end === 'capped' || forms.some(form => textHoldsSecretValue(form, secretValues))
}

export const launchSecretValues = (agent: SecretBearingAgent): string[] => [...agentSecretValues(agent), ...shortSecretValues(agent)]

const holdsSecretParam = (url: URL): boolean => [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()].some(key => SECRET_PARAM_NAME_RE.test(key))

const urlCarriesCredentials = (text: string): boolean => {
    if (!URL.canParse(text)) return true
    const url = new URL(text)
    return url.username !== '' || url.password !== '' || holdsSecretParam(url)
}

const holdsUrlCredentials = (value: string, wholeIsUrl: boolean): boolean => {
    if (URL_USERINFO_RE.test(value) || BARE_USERINFO_RE.test(value)) return true
    const urls = [...(value.match(URL_IN_VALUE_RE) ?? []), ...(value.match(URL_TO_SPACE_RE) ?? []), ...(wholeIsUrl ? [value] : [])]
    return urls.some(urlCarriesCredentials)
}

const carriesUrlCredentials = (value: string, wholeIsUrl: boolean): boolean => {
    if (holdsUrlCredentials(value, wholeIsUrl)) return true
    if (!PERCENT_ESCAPE_RE.test(value)) return false
    const { forms, end } = percentDecodings(value)
    return end !== 'stable' || forms.slice(1).some(form => holdsUrlCredentials(form, wholeIsUrl))
}

const mayReachSandbox = (name: string, value: string): boolean =>
    ENV_LINE_NAME_RE.test(name) &&
    !LAUNCHER_DENIED_ENV_RE.test(name) &&
    !isSecretEnvName(name) &&
    (!isEngineEnvName(name) || ENGINE_SET_NAMES.includes(name)) &&
    !carriesUrlCredentials(value, name.toUpperCase().endsWith(URL_ENV_NAME_SUFFIX))

const passesSecretChecks = (name: string, value: string, secretValues: readonly string[]): boolean => !holdsSecretValue(value, secretValues) && mayReachSandbox(name, value)

export const valueCarriesUrlCredentials = (value: string): boolean => carriesUrlCredentials(value, URL_START_RE.test(value))

const launchable = Symbol('launchable')

export type LaunchableMcpServer = McpServer & { readonly [launchable]: true }

export class McpLaunchRefusedError extends Error {
    readonly code = 'launch_refused_secret'

    constructor(
        serverName: string,
        readonly field: string,
    ) {
        super(field === 'name' ? 'an MCP server was not started: its name holds a secret' : `the MCP server "${serverName}" was not started: its ${field} holds a secret`)
        this.name = 'McpLaunchRefusedError'
    }
}

const refusesLaunchPart = (value: string, secretValues: readonly string[]): boolean => holdsSecretValue(value, secretValues) || valueCarriesUrlCredentials(value)

function refusedLaunchField(server: McpServer, secretValues: readonly string[]): string | undefined {
    if (refusesLaunchPart(server.name, secretValues)) return 'name'
    if (server.command !== undefined && refusesLaunchPart(server.command, secretValues)) return 'command'
    const arg = server.args.flatMap((part, at) => (refusesLaunchPart(part, secretValues) ? [at] : []))[0]
    if (arg !== undefined) return `arg ${arg}`
    if (server.url !== undefined && (holdsSecretValue(server.url, secretValues) || carriesUrlCredentials(server.url, true))) return 'url'
    const tool = (server.tools ?? []).flatMap((name, at) => (refusesLaunchPart(name, secretValues) ? [at] : []))[0]
    return tool === undefined ? undefined : `tool ${tool}`
}

export function mcpLaunchCheck(secretValues: readonly string[], server: McpServer): LaunchableMcpServer {
    const field = refusedLaunchField(server, secretValues)
    if (field !== undefined) throw new McpLaunchRefusedError(server.name, field)
    const env = Object.freeze(Object.fromEntries(Object.entries(server.env).filter(([name, value]) => passesSecretChecks(name, value, secretValues))))
    const args = [...server.args]
    const tools = server.tools && [...server.tools]
    Object.freeze(args)
    if (tools) Object.freeze(tools)
    const checked: LaunchableMcpServer = { ...server, args, env, headers: Object.freeze({ ...server.headers }), ...(tools ? { tools } : {}), [launchable]: true }
    return Object.freeze(checked)
}

const isSandboxSetting = (name: string, value: string): boolean => Object.hasOwn(SANDBOX_ENV, name) && SANDBOX_ENV[name] === value

const launcherKeeps = (name: string): boolean => LAUNCHER_KEPT_NAMES.includes(name) || name.startsWith(LOCALE_PREFIX)

const engineLocaleEnv = (): [string, string][] =>
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && (ENGINE_LOCALE_NAMES.includes(entry[0]) || entry[0].startsWith(LOCALE_PREFIX)) && mayReachSandbox(entry[0], entry[1]))

export type SandboxKind = 'shell' | 'mcp' | 'claude' | 'codex'

export function sandboxChildEnv(kind: SandboxKind, base: Record<string, string>, secretValues: readonly string[], kindEnv: Record<string, string> = {}): Record<string, string> {
    const own = Object.entries(base).filter(([name, value]) => !(kind === 'mcp' ? isMcpRefusedEnv(name, value) : isSpawnRefusedEnvKey(name)))
    const agentSet = Object.entries({ ...Object.fromEntries(own), ...kindEnv }).filter(([name, value]) => passesSecretChecks(name, value, secretValues))
    return { ...Object.fromEntries(engineLocaleEnv()), ...Object.fromEntries(agentSet), ...SANDBOX_ENV }
}

export const envSpecLines = (env: Record<string, string>, secretValues: readonly string[]): string[] =>
    Object.entries(env)
        .filter(([name, value]) => name !== LAUNCHER_SET_NAME && !launcherKeeps(name) && (isSandboxSetting(name, value) || passesSecretChecks(name, value, secretValues)))
        .map(([name]) => `env ${name}`)

type EnvRequest = { agent: SecretBearingAgent; kind: SandboxKind; codexHome?: string }

type RequestEnv = { secretValues: string[]; ownEnv: Record<string, string>; childEnv: (base: Record<string, string>) => Record<string, string>; specLines: (env: Record<string, string>) => string[] }

export function requestEnv(request: EnvRequest): RequestEnv {
    const secretValues = launchSecretValues(request.agent)
    const extraEnv: Record<string, string> = request.kind === 'codex' && request.codexHome ? { CODEX_HOME: request.codexHome } : {}
    return {
        secretValues,
        ownEnv: extraEnv,
        childEnv: base => sandboxChildEnv(request.kind, base, secretValues, extraEnv),
        specLines: env => envSpecLines(env, secretValues),
    }
}

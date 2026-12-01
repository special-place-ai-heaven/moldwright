import { SECRET_NAME } from '../agents/shared-env.js'
import { isMcpRefusedEnv, isSpawnRefusedEnvKey } from '../lib/child-env.js'

export const EGRESS_PORT = 3128
const PROXY_URL = `http://127.0.0.1:${EGRESS_PORT}`
const SANDBOX_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const ENGINE_LOCALE_NAMES = ['LANG', 'TERM', 'TZ']
const LAUNCHER_KEPT_NAMES = ['PATH', 'HOME', ...ENGINE_LOCALE_NAMES]
const LAUNCHER_SET_NAME = 'TMPDIR'
const LOCALE_PREFIX = 'LC_'
const ENV_LINE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const LAUNCHER_DENIED_ENV_RE = /^(?:LD_|MALLOC_|MW_SBX_|GIT_CONFIG)|^(?:GCONV_PATH|GLIBC_TUNABLES|LOCPATH|HOSTALIASES|RES_OPTIONS|LOCALDOMAIN|NLSPATH|TMPDIR|GETCONF_DIR|NIS_PATH|RESOLV_HOST_CONF|TZDIR)$/
const SECRET_ENV_NAME_RE = /^(?:AWS_|OPENAI_|ANTHROPIC_|GIT_SSH|GIT_CREDENTIAL_|GIT_CONFIG|MW_SBX_)|^(?:GIT_ASKPASS|SSH_ASKPASS|GOOGLE_APPLICATION_CREDENTIALS)$|(?:^|_)PAT$|PASSW/
const URL_ENV_NAME_SUFFIX = '_URL'
const URL_USERINFO_RE = /:\/\/[^/?#]*@/
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i
const SECRET_QUERY_NAME_RE = /^(?:pwd|sig|signature|credential)$|token|key|secret|pass|auth/i

export const SANDBOX_ENV = {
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

export const isSecretEnvName = (name: string): boolean => SECRET_ENV_NAME_RE.test(name.toUpperCase()) || SECRET_NAME.test(name)

const carriesUrlCredentials = (value: string): boolean => {
    if (URL_USERINFO_RE.test(value) || !URL.canParse(value)) return true
    const url = new URL(value)
    return url.username !== '' || url.password !== '' || [...url.searchParams.keys()].some(key => SECRET_QUERY_NAME_RE.test(key))
}

const isUrlEnv = (name: string, value: string): boolean => name.toUpperCase().endsWith(URL_ENV_NAME_SUFFIX) || URL_SCHEME_RE.test(value)

const mayReachSandbox = (name: string, value: string): boolean =>
    ENV_LINE_NAME_RE.test(name) && !LAUNCHER_DENIED_ENV_RE.test(name) && !isSecretEnvName(name) && !(isUrlEnv(name, value) && carriesUrlCredentials(value))

const launcherKeeps = (name: string): boolean => LAUNCHER_KEPT_NAMES.includes(name) || name.startsWith(LOCALE_PREFIX)

const engineLocaleEnv = (): Record<string, string> =>
    Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && (ENGINE_LOCALE_NAMES.includes(entry[0]) || entry[0].startsWith(LOCALE_PREFIX))))

export type SandboxKind = 'shell' | 'mcp' | 'claude' | 'codex'

export function sandboxChildEnv(kind: SandboxKind, base: Record<string, string>, secretValues: readonly string[], kindEnv: Record<string, string> = {}): Record<string, string> {
    const own = Object.entries(base).filter(([name, value]) => !(kind === 'mcp' ? isMcpRefusedEnv(name, value) : isSpawnRefusedEnvKey(name)))
    const merged = { ...engineLocaleEnv(), ...Object.fromEntries(own), ...kindEnv, ...SANDBOX_ENV }
    return Object.fromEntries(Object.entries(merged).filter(([name, value]) => !secretValues.includes(value) && (name === LAUNCHER_SET_NAME || launcherKeeps(name) || mayReachSandbox(name, value))))
}

export const envSpecLines = (env: Record<string, string>, secretValues: readonly string[]): string[] =>
    Object.entries(env)
        .filter(([name, value]) => !secretValues.includes(value) && mayReachSandbox(name, value) && !launcherKeeps(name))
        .map(([name]) => `env ${name}`)

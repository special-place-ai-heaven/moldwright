import 'server-only'

import { ANTHROPIC_MODELS_URL, CONNECTION_TOKEN_KEY, GOOGLE_MODELS_URL, OPENAI_MODELS_URL, OPENCODE_USAGE_URL, type Provider } from '@moldwright/contracts'
import { openrouterUrl } from '@/lib/ai/openrouter'
import type { ErrorCode, ErrorParams } from '@/lib/i18n/action-error'

const VERIFY_TIMEOUT_MS = 5000

export type KeyProblem = { code: ErrorCode; params?: ErrorParams }

type KeyCheck = { name: string; request: (key: string) => [string, RequestInit]; rejects: (res: Response) => Promise<boolean> }

const deniedAuth = async (res: Response) => res.status === 401 || res.status === 403

async function errorCode(res: Response): Promise<string | null> {
    try {
        const body = (await res.json()) as { error?: { code?: unknown } }
        return typeof body.error?.code === 'string' ? body.error.code : null
    } catch {
        return null
    }
}

const KEY_CHECKS: Partial<Record<Provider, KeyCheck>> = {
    anthropic: {
        name: 'Anthropic',
        request: key => [`${ANTHROPIC_MODELS_URL}?limit=1`, { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }],
        rejects: deniedAuth,
    },
    openai: {
        name: 'OpenAI',
        request: key => [OPENAI_MODELS_URL, { headers: { Authorization: `Bearer ${key}` } }],
        rejects: async res => (await deniedAuth(res)) && (await errorCode(res)) !== 'missing_scope',
    },
    google: {
        name: 'Google',
        request: key => [`${GOOGLE_MODELS_URL}?pageSize=1`, { headers: { 'x-goog-api-key': key } }],
        rejects: async res => (await deniedAuth(res)) || (res.status === 400 && (await res.text()).includes('API_KEY_INVALID')),
    },
    opencode: {
        name: 'OpenCode',
        request: key => [OPENCODE_USAGE_URL, { headers: { Authorization: `Bearer ${key}` } }],
        rejects: async res => res.status === 401,
    },
    openrouter: {
        name: 'OpenRouter',
        request: key => [openrouterUrl('/key'), { headers: { Authorization: `Bearer ${key}` } }],
        rejects: deniedAuth,
    },
}

export async function providerKeyProblem(provider: Provider, keys: Record<string, string> | undefined, baseUrl?: string): Promise<KeyProblem | null> {
    const check = KEY_CHECKS[provider]
    const key = keys?.[CONNECTION_TOKEN_KEY[provider]]?.trim()
    if (!check || !key) return null
    if (provider === 'anthropic' && key.startsWith('sk-ant-oat')) return { code: 'claudePlanTokenAsApiKey' }
    if (provider === 'openrouter' && baseUrl) return null

    try {
        const [url, init] = check.request(key)
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) })
        if (await check.rejects(res)) return { code: 'providerKeyRejected', params: { provider: check.name } }
    } catch {
        return null
    }
    return null
}

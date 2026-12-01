import { RERUN_MODELS, RERUN_TIERS, moldwrightTierOf, withAnthropicCacheBreakpoints, type MoldwrightUpstreamModels } from '@moldwright/contracts'

import { authenticateEngineToken } from '@/app/api/_services/workspace-engine.service'
import { openrouterUrl } from '@/lib/ai/openrouter'
import { RERUN_TIER_REASONING, RERUN_UPSTREAM_MODELS } from '@/lib/engine/constants'

const ANTHROPIC_PROVIDER = { provider: { order: ['anthropic'] } }

async function knownBox(req: Request): Promise<boolean> {
    const header = req.headers.get('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : ''
    return !!token && !!(await authenticateEngineToken(token))
}

export async function moldwrightChatCompletions(req: Request): Promise<Response> {
    if (!(await knownBox(req))) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    const key = process.env.OPENROUTER_API_KEY
    if (!key) return Response.json({ error: { message: 'Set OPENROUTER_API_KEY to run the Moldwright models, or connect another AI provider in the app.', code: 'rerun_models_not_configured' } }, { status: 403 })

    let body: Record<string, unknown>
    try {
        body = (await req.json()) as Record<string, unknown>
    } catch {
        return Response.json({ error: 'Invalid JSON' }, { status: 400 })
    }

    const tier = moldwrightTierOf(body.model)
    const model = RERUN_UPSTREAM_MODELS[tier]
    const reasoning = RERUN_TIER_REASONING[tier]
    const upstream = await fetch(openrouterUrl('/chat/completions'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ ...(model.startsWith('anthropic/') ? { ...withAnthropicCacheBreakpoints(body), ...ANTHROPIC_PROVIDER } : body), model, ...(reasoning ? { reasoning } : {}) }),
        signal: body.stream === true ? req.signal : undefined,
    })
    if (!upstream.ok) console.error('[llm] upstream refused', { status: upstream.status, model, body: (await upstream.clone().text().catch(() => '')).slice(0, 2000) })
    return new Response(upstream.body, { status: upstream.status, headers: { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' } })
}

export async function moldwrightModels(req: Request): Promise<Response> {
    if (!(await knownBox(req))) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    const models = Object.fromEntries(RERUN_TIERS.map(tier => [RERUN_MODELS[tier], RERUN_UPSTREAM_MODELS[tier]]))
    return Response.json({ models } satisfies MoldwrightUpstreamModels)
}

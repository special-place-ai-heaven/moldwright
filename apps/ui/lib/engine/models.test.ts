import { describe, expect, it } from 'vitest'
import { DEFAULT_CONNECTION_MODELS, MODEL_CONTEXT_WINDOW, MODEL_LABEL, OPENCODE_SNAPSHOT, isFreeOpencodeModel, isPremiumModel, providerSchema, trialModelFor } from '@moldwright/contracts'

describe('the OpenCode snapshot', () => {
    const catalog = OPENCODE_SNAPSHOT.map(m => m.id)

    it('switches on the paid Go models alone, DeepSeek V4 Pro first', () => {
        expect(DEFAULT_CONNECTION_MODELS.opencode[0]).toBe('go/deepseek-v4-pro')
        expect([...DEFAULT_CONNECTION_MODELS.opencode].sort()).toEqual(
            OPENCODE_SNAPSHOT.filter(m => m.plan === 'go' && !isFreeOpencodeModel(m.price))
                .map(m => m.id)
                .sort(),
        )
        expect(catalog).toContain('go/beam-free')
        expect(DEFAULT_CONNECTION_MODELS.opencode).not.toContain('go/beam-free')
    })

    it('has a window and a label for every id, so compaction and the pickers work', () => {
        for (const id of catalog) {
            expect(MODEL_CONTEXT_WINDOW[id], id).toBeGreaterThan(0)
            expect(MODEL_LABEL[id], id).toBeDefined()
        }
    })
})

describe('premium models on a trial', () => {
    const premium = [
        ...providerSchema.options.flatMap(provider => DEFAULT_CONNECTION_MODELS[provider].filter(isPremiumModel).map(model => ({ provider, model }))),
        ...OPENCODE_SNAPSHOT.filter(m => isPremiumModel(m.id)).map(m => ({ provider: 'opencode' as const, model: m.id })),
    ]

    it('covers Opus, Fable and Astra, and leaves Sonnet and Sol open', () => {
        expect(premium.map(p => p.model)).toEqual(expect.arrayContaining(['console/claude-opus-5-5', 'console/gpt-6-astra', 'claude-opus-5-5', 'claude-fable-5-1', 'claude-opus-4-8[1m]', 'gpt-6-astra', 'openai/gpt-6-astra', 'anthropic/claude-opus-5.5']))
        for (const model of ['claude-sonnet-5[1m]', 'claude-haiku-4-5', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-6-luna', 'rerun-smart']) expect(isPremiumModel(model), model).toBe(false)
    })

    it('steps every premium model down to one the same connection offers', () => {
        for (const { provider, model } of premium) {
            const substitute = trialModelFor(provider, model)
            expect(isPremiumModel(substitute), `${provider}:${model}`).toBe(false)
            expect(provider === 'opencode' ? OPENCODE_SNAPSHOT.map(m => m.id) : DEFAULT_CONNECTION_MODELS[provider], `${provider}:${model}`).toContain(substitute)
            expect(MODEL_CONTEXT_WINDOW[substitute], substitute).toBeDefined()
        }
    })
})

import { describe, expect, it } from 'vitest'
import { DEFAULT_CONNECTION_MODELS, connectionSummarySchema } from '@moldwright/contracts'
import { isModelEnabled, offeredModels } from '@/lib/engine/ai-sources'

const openrouter = (discoveredModels: unknown, models = ['anthropic/claude-opus-5.5', 'x-ai/grok-4.7']) =>
    connectionSummarySchema.parse({
        id: 'cnx-router',
        name: 'OpenRouter',
        provider: 'openrouter',
        models,
        createdAt: '',
        connected: true,
        discoveredModels,
    })

describe('the models of a key connection with a live list', () => {
    const connection = openrouter([
        { id: 'google/gemini-4-carbon', label: 'Google: Gemini 4 Carbon', contextWindow: 2_000_000, price: { input: 2.5, output: 15, cacheRead: null } },
        { id: 'anthropic/claude-opus-5.5', label: 'Anthropic: Claude Opus 5.5', contextWindow: 1_000_000 },
    ])

    it('are what the provider listed, new ones off, and an enabled id it no longer lists still shown', () => {
        expect(offeredModels(connection).map(model => [model.id, isModelEnabled(connection, model.id)])).toEqual([
            ['google/gemini-4-carbon', false],
            ['anthropic/claude-opus-5.5', true],
            ['x-ai/grok-4.7', true],
        ])
    })

    it('offer exactly the live ids and labels, and nothing from a fixed list when the provider listed nothing', () => {
        expect(offeredModels(connection).slice(0, 2)).toEqual([
            { id: 'google/gemini-4-carbon', label: 'Google: Gemini 4 Carbon' },
            { id: 'anthropic/claude-opus-5.5', label: 'Anthropic: Claude Opus 5.5' },
        ])
        expect(offeredModels(openrouter(null, []))).toEqual([])
        expect(offeredModels(openrouter([], ['x-ai/grok-4.7'])).map(model => model.id)).toEqual(['x-ai/grok-4.7'])
    })
})

describe('the models of a plan connection the provider never lists', () => {
    it('keep a model turned off on offer, with the label the engine sent', () => {
        const [turnedOff, ...kept] = DEFAULT_CONNECTION_MODELS.claude
        const claude = connectionSummarySchema.parse({
            id: 'cnx-claude',
            name: 'Claude',
            provider: 'claude',
            models: kept,
            createdAt: '',
            connected: true,
            discoveredModels: DEFAULT_CONNECTION_MODELS.claude.map(id => ({ id, label: `Engine ${id}`, contextWindow: null })),
        })
        const offered = offeredModels(claude)
        expect(offered.map(model => model.id)).toEqual(expect.arrayContaining(DEFAULT_CONNECTION_MODELS.claude))
        expect(offered.find(model => model.id === turnedOff)).toMatchObject({ label: `Engine ${turnedOff}` })
        expect(isModelEnabled(claude, turnedOff)).toBe(false)
    })
})

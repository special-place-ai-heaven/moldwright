import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { DEFAULT_CONNECTION_MODELS, agentConfigSchema } from '@moldwright/contracts'
import { describe, expect, it } from 'vitest'

import { englishTranslator } from '@/lib/i18n/english-translator'
import type { BoxConnection } from '@/lib/engine/types'
import { connectionGroups } from './model-groups'

const PREMIUM = 'claude-opus-5-5'
const ENGINE_SOURCE = resolve(import.meta.dirname, '../../../engine/src')

const connection: BoxConnection = {
    id: 'cnx-claude',
    name: 'Claude',
    provider: 'claude',
    models: [PREMIUM, 'claude-sonnet-5-5'],
    extraModels: [],
    createdAt: '2026-11-04T00:00:00.000Z',
    connected: true,
    credentialRejected: false,
    planLimits: null,
    cliModels: null,
    providerModels: null,
    discoveredModels: null,
}

describe('a trial runs every model', () => {
    it('offers a premium model in the pickers, unmarked and as the default', () => {
        const [group] = connectionGroups([connection], englishTranslator('connections'))
        const offered = group.models.find(model => model.id === PREMIUM)
        expect(offered).toBeDefined()
        expect(offered).not.toHaveProperty('locked')
        expect(group.defaultModel).toBe(PREMIUM)
        const [unlisted] = connectionGroups([{ ...connection, provider: 'opencode', models: ['go/glm-5.3'] }], englishTranslator('connections'))
        expect(unlisted.models.map(model => model.id)).toEqual(['go/glm-5.3'])
    })

    it('runs the asked model on a box whose stored plan still says no premium models', async () => {
        const dataDir = mkdtempSync(resolve(tmpdir(), 'rerun-trial-models-'))
        process.env.RERUN_DATA_DIR = dataDir
        writeFileSync(resolve(dataDir, 'plan.json'), JSON.stringify({ premiumModels: false }))
        const { createConnection } = await import(`${ENGINE_SOURCE}/connections/store.js`)
        const { defaultModelOf, resolveConfiguredModel, resolveRunModel } = await import(`${ENGINE_SOURCE}/agents/availability.js`)
        const claude = await createConnection({ name: 'claude', provider: 'claude', models: DEFAULT_CONNECTION_MODELS.claude, extraModels: [], keys: { CLAUDE_CODE_OAUTH_TOKEN: 't' } })
        const config = agentConfigSchema.parse({ name: 'a1', connectionId: claude.id, provider: 'claude', model: PREMIUM })
        const resolved = await resolveConfiguredModel(config)

        expect(DEFAULT_CONNECTION_MODELS.claude[0]).toBe(PREMIUM)
        expect(resolved.model).toBe(PREMIUM)
        expect((await resolveRunModel({ id: 'a1', config, soul: '', install: '', env: {}, resolved }, { model: 'claude-fable-5-1' })).model).toBe('claude-fable-5-1')
        expect(defaultModelOf(claude)).toBe(PREMIUM)
    })
})

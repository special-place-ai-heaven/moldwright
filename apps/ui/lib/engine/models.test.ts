import { describe, expect, it } from 'vitest'
import { DEFAULT_CONNECTION_MODELS, MODEL_CONTEXT_WINDOW, MODEL_LABEL, OPENCODE_SNAPSHOT, isFreeOpencodeModel } from '@moldwright/contracts'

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

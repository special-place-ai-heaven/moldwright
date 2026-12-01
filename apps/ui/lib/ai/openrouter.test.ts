import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { OPENROUTER_DEFAULT_BASE_URL } from '@moldwright/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openrouter, openrouterDecisionsUrl, openrouterUrl } from './openrouter'
import { transcribeAudio } from './transcribe'

vi.mock('@ai-sdk/openai-compatible', () => ({ createOpenAICompatible: vi.fn(() => vi.fn()) }))

const PROXY_BASE = 'http://proxy.test/openrouter/v1'

function transcriptionFetch() {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ text: 'hello' }))
    vi.stubGlobal('fetch', fetcher)
    return fetcher
}

describe('the OpenRouter endpoints', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        vi.stubEnv('OPENROUTER_API_KEY', 'or-key')
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        vi.unstubAllGlobals()
    })

    it('send every call to the configured base', async () => {
        vi.stubEnv('RERUN_OPENROUTER_BASE_URL', ` ${PROXY_BASE}/ `)
        vi.stubEnv('RERUN_OPENROUTER_DECISIONS_URL', 'http://proxy.test/decisions')
        const fetcher = transcriptionFetch()

        openrouter('some/model')
        await transcribeAudio(new Uint8Array([1]), 'wav')

        expect(createOpenAICompatible).toHaveBeenCalledWith(expect.objectContaining({ baseURL: PROXY_BASE }))
        expect(fetcher.mock.calls[0]?.[0]).toBe(`${PROXY_BASE}/audio/transcriptions`)
        expect(openrouterUrl('/chat/completions')).toBe(`${PROXY_BASE}/chat/completions`)
        expect(openrouterUrl('/key')).toBe(`${PROXY_BASE}/key`)
        expect(openrouterDecisionsUrl()).toBe('http://proxy.test/decisions')
    })

    it.each([undefined, ''])('fall back to the contracts default when the base is %j', async base => {
        vi.stubEnv('RERUN_OPENROUTER_BASE_URL', base)
        const fetcher = transcriptionFetch()

        openrouter('some/model')
        await transcribeAudio(new Uint8Array([1]), 'wav')

        expect(createOpenAICompatible).toHaveBeenCalledWith(expect.objectContaining({ baseURL: OPENROUTER_DEFAULT_BASE_URL }))
        expect(fetcher.mock.calls[0]?.[0]).toBe(`${OPENROUTER_DEFAULT_BASE_URL}/audio/transcriptions`)
        expect(openrouterUrl('/key')).toBe(`${OPENROUTER_DEFAULT_BASE_URL}/key`)
    })
})

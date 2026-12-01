// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { ENGLISH_MESSAGES } from '@moldwright/i18n/messages/en'
import { CustomMcpRow } from '@/components/services/CustomMcpRow'
import type { CustomMcpStatus } from '@/lib/services/types'

const hints = ENGLISH_MESSAGES.services.customMcp.status.hints
const server = { name: 'x', displayName: 'X', transport: 'stdio' } as never

async function textFor(status: CustomMcpStatus): Promise<string> {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => root.render(createElement(CustomMcpRow, { server, status, statusLoading: false, checkedAt: null, onConnect: vi.fn(), onEdit: vi.fn(), onRemove: vi.fn() })))
    const text = container.textContent ?? ''
    act(() => root.unmount())
    return text
}

describe('CustomMcpRow hint', () => {
    it('shows a hint keyed on the status code, a fallback for unknown codes, and keeps the error text', async () => {
        const known = await textFor({ name: 'x', status: 'config_error', toolCount: 0, code: 'launch_refused_secret', error: 'server "x" holds a secret value in arg 1' })
        expect(known).toContain(hints.launch_refused_secret)
        expect(known).toContain('server "x" holds a secret value in arg 1')
        expect(hints.launch_refused_secret).not.toMatch(/by (its )?name/i)
        const places = ['secret or credential URL', 'command', 'arguments', 'url', 'name', 'tool list', 'HTTP or SSE server', 'header']
        expect(places.filter((place) => !hints.launch_refused_secret.includes(place))).toEqual([])

        const unknown = await textFor({ name: 'x', status: 'config_error', toolCount: 0, code: 'something_new', error: 'a newer engine refused it' })
        expect(unknown).toContain(hints.fallback)
        expect(unknown).not.toContain(hints.launch_refused_secret)
        expect(unknown).toContain('a newer engine refused it')

        const codeless = await textFor({ name: 'x', status: 'error', toolCount: 0, error: 'no answer within 15s' })
        expect(codeless).not.toContain(hints.fallback)
        expect(codeless).toContain('no answer within 15s')
    })
})

// @vitest-environment happy-dom
import '@/test/intl'
import type { EngineMcpServer } from '@/lib/engine/types'
import { ENGLISH_MESSAGES } from '@moldwright/i18n/messages/en'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    updateAgentKeysAction: vi.fn(),
    getAgentKeysAction: vi.fn(),
}))

vi.mock('@/app/api/_actions/agent.actions', () => ({ updateAgentKeysAction: mocks.updateAgentKeysAction, getAgentKeysAction: mocks.getAgentKeysAction }))
vi.mock('@/hooks/useBoxAccess', () => ({ useCanManageAgent: () => true }))
vi.mock('@/hooks/useBoxManageReason', () => ({ useBoxManageReason: () => undefined }))

const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
const UUID = '9f8c1b2e-5d47-4a3f-9c10-7e2b6a4d8f31'
const SETTLE_TICKS = 5
const TEST_TIMEOUT_MS = 20_000

let root: Root | null = null
let container: HTMLElement | null = null
const onSave = vi.fn()

async function settle() {
    for (let i = 0; i < SETTLE_TICKS; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
}

async function mount(server: EngineMcpServer) {
    const { McpServerEditor } = await import('@/components/agent/McpServerEditor')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
        root!.render(createElement(McpServerEditor, { agentId: 'a1', server, onSave, onDone: vi.fn(), onBack: vi.fn() }))
    })
    await settle()
}

const warningText = () => Array.from(container!.querySelectorAll('p.text-orange-600')).map(p => p.textContent ?? '').join(' ')
const errorText = () => container!.querySelector('p.text-destructive')?.textContent ?? ''

async function clickSave() {
    const button = Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === 'Save changes')!
    await act(async () => button.click())
    await settle()
}

function expectNoPlaceholderPromise(text: string) {
    expect(text).not.toMatch(/becomes|\{token\}|\$\{NAME\}|by (its )?name/i)
}

describe('McpServerEditor', { timeout: TEST_TIMEOUT_MS }, () => {
    beforeEach(() => {
        vi.resetModules()
        onSave.mockReset().mockResolvedValue({ success: true })
        mocks.updateAgentKeysAction.mockReset().mockResolvedValue({ success: true })
        mocks.getAgentKeysAction.mockReset().mockResolvedValue({ keys: [], engineKeys: [] })
    })
    afterEach(() => {
        act(() => root?.unmount())
        root = null
        container?.remove()
    })

    it('refuses a stdio save with a secret in the arguments and stores nothing', async () => {
        await mount({ name: 'discord', transport: 'stdio', command: 'npx', args: ['--config', JWT], env: { OTHER: 'value' }, headers: {} })
        const warning = warningText()
        expect(warning).toContain('out of the command and arguments')
        expect(warning).not.toMatch(/header/i)
        expectNoPlaceholderPromise(warning)

        await clickSave()
        expect(mocks.updateAgentKeysAction).not.toHaveBeenCalled()
        expect(onSave).not.toHaveBeenCalled()
        expect(errorText()).toContain('out of the command and arguments')
    })

    it('refuses an http save with a secret in the url and stores nothing', async () => {
        await mount({ name: 'composio', transport: 'http', url: `https://mcp.composio.dev/${UUID}/mcp`, args: [], env: {}, headers: { 'x-api-key': JWT } })
        const warning = warningText()
        expect(warning).toContain('out of the url')
        expect(warning).toMatch(/header/i)
        expectNoPlaceholderPromise(warning)

        await clickSave()
        expect(mocks.updateAgentKeysAction).not.toHaveBeenCalled()
        expect(onSave).not.toHaveBeenCalled()
        expect(errorText()).toContain('out of the url')
    })

    it('refuses a stdio save with a secret in the command and stores none of its environment keys', async () => {
        await mount({ name: 'discord', transport: 'stdio', command: JWT, args: ['-y'], env: { API_KEY: UUID }, headers: {} })
        const warning = warningText()
        expect(warning).toContain('out of the command and arguments')
        expect(warning).not.toMatch(/header/i)

        await clickSave()
        expect(mocks.updateAgentKeysAction).not.toHaveBeenCalled()
        expect(onSave).not.toHaveBeenCalled()
        expect(errorText()).toContain('out of the command and arguments')
    })

    it('refuses an http save with a username and no password in the url and stores none of its header keys', async () => {
        await mount({ name: 'remote', transport: 'http', url: 'https://deploytoken@mcp.example.com/mcp', args: [], env: {}, headers: { 'x-api-key': JWT } })
        expect(warningText()).toContain('out of the url')

        await clickSave()
        expect(mocks.updateAgentKeysAction).not.toHaveBeenCalled()
        expect(onSave).not.toHaveBeenCalled()
        expect(errorText()).toContain('out of the url')
    })

    it('words the url and arguments helpers as the warnings do, with no placeholder to edit', () => {
        const { urlHelper, argumentsHelperEditable } = ENGLISH_MESSAGES.agent.mcpServerEditor
        expectNoPlaceholderPromise(urlHelper)
        expectNoPlaceholderPromise(argumentsHelperEditable)
        expect(urlHelper).toContain('out of the url')
        expect(urlHelper).toContain('HTTP or SSE')
        expect(urlHelper).toMatch(/header/i)
        expect(argumentsHelperEditable).toMatch(/^One argument per line\./)
        expect(argumentsHelperEditable).toContain('out of the command and arguments')
        expect(argumentsHelperEditable).not.toMatch(/header/i)
    })

    it('still stores a secret that is only in the environment and saves the server', async () => {
        await mount({ name: 'discord', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], env: { API_KEY: JWT }, headers: {} })
        expect(warningText()).toBe('')

        await clickSave()
        expect(mocks.updateAgentKeysAction).toHaveBeenCalledTimes(1)
        expect(Object.values(mocks.updateAgentKeysAction.mock.calls[0][1].set)).toEqual([JWT])
        expect(onSave).toHaveBeenCalledTimes(1)
        expect(onSave.mock.calls[0][0]).toMatchObject({ name: 'discord', args: ['-y', '@modelcontextprotocol/server-filesystem'] })
        expect(JSON.stringify(onSave.mock.calls[0][0])).not.toContain(JWT)
    })
})

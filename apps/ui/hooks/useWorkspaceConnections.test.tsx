// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BoxConnection } from '@/lib/engine/types'

const mocks = vi.hoisted(() => ({ listAiConnectionsAction: vi.fn(), refreshAiConnectionsAction: vi.fn() }))

vi.mock('@/app/api/_actions/workspace-connection.actions', () => ({
    listAiConnectionsAction: mocks.listAiConnectionsAction,
    refreshAiConnectionsAction: mocks.refreshAiConnectionsAction,
    createAiConnectionAction: vi.fn(),
    deleteAiConnectionAction: vi.fn(),
    setDefaultModelAction: vi.fn(),
    updateAiConnectionAction: vi.fn(),
    updateAiConnectionKeysAction: vi.fn(),
}))
vi.mock('@/hooks/useAgentContext', () => ({ invalidateLoadedAgentContexts: vi.fn() }))
vi.mock('@/lib/engine/ai-connection-analytics', () => ({ connectionMethod: vi.fn(), trackAiConnectionConnected: vi.fn(), trackAiConnectionFailed: vi.fn() }))
vi.mock('@moldwright/analytics/client', () => ({ track: vi.fn() }))

function connection(id: string, planPercent: number): BoxConnection {
    return {
        id,
        name: 'Claude',
        provider: 'claude',
        models: ['claude-opus-5-5'],
        extraModels: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        connected: true,
        credentialRejected: false,
        planLimits: { windows: [{ kind: 'session', label: null, usedPercent: planPercent, resetsAt: null }], capturedAt: '2026-10-05T11:55:00.000Z' },
        cliModels: null,
        providerModels: null,
        discoveredModels: null,
    }
}

const list = (connections: BoxConnection[]) => ({ connections, default: null, opencodeOffered: false, customOffered: false })

let root: Root | null = null
let container: HTMLElement | null = null
let seen: BoxConnection[] = []
let seenFailed = false

async function mount() {
    const { useWorkspaceConnections } = await import('./useWorkspaceConnections')
    function Probe() {
        const state = useWorkspaceConnections()
        seen = state.connections
        seenFailed = state.failed
        return null
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root!.render(createElement(Probe)))
    await act(async () => {})
}

describe('refreshWorkspaceConnections', () => {
    beforeEach(() => {
        vi.resetModules()
        mocks.listAiConnectionsAction.mockReset()
        mocks.refreshAiConnectionsAction.mockReset()
        mocks.listAiConnectionsAction.mockResolvedValue(list([connection('c1', 42)]))
    })
    afterEach(() => {
        act(() => root?.unmount())
        root = null
        container?.remove()
    })

    it('takes the fresh list when the engine answers', async () => {
        mocks.refreshAiConnectionsAction.mockResolvedValue(list([connection('c1', 61)]))
        await mount()
        expect(seen.map(c => c.planLimits?.windows[0]?.usedPercent)).toEqual([42])

        const { refreshWorkspaceConnections } = await import('./useWorkspaceConnections')
        await act(async () => refreshWorkspaceConnections())
        expect(seen.map(c => c.planLimits?.windows[0]?.usedPercent)).toEqual([61])
    })

    it('keeps the list it holds and marks it stale when the engine does not answer', async () => {
        mocks.refreshAiConnectionsAction.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('down'))
        await mount()
        expect(seenFailed).toBe(false)

        const { refreshWorkspaceConnections } = await import('./useWorkspaceConnections')
        await act(async () => refreshWorkspaceConnections())
        expect(seen.map(c => c.id)).toEqual(['c1'])
        expect(seenFailed).toBe(true)

        await act(async () => refreshWorkspaceConnections())
        expect(seen.map(c => c.id)).toEqual(['c1'])
        expect(seenFailed).toBe(true)
    })

    it('adds two chats ending together up to one request', async () => {
        mocks.refreshAiConnectionsAction.mockResolvedValue(list([connection('c1', 61)]))
        await mount()

        const { refreshWorkspaceConnections } = await import('./useWorkspaceConnections')
        await act(async () => Promise.all([refreshWorkspaceConnections(), refreshWorkspaceConnections()]))
        expect(mocks.refreshAiConnectionsAction).toHaveBeenCalledTimes(1)
    })
})

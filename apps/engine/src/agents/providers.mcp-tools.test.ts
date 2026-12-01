import { describe, expect, it } from 'vitest'
import type { McpServer } from '@moldwright/contracts'
import { claudeMcpConfig, codexMcpConfig } from './providers.js'

const stdio = (extra: Partial<McpServer> = {}) => ({ name: 'x', transport: 'stdio', command: 'npx', args: ['srv'], env: {}, ...extra }) as McpServer
const http = (extra: Partial<McpServer> = {}) => ({ name: 'h', transport: 'http', url: 'https://h.example.com/mcp', headers: {}, ...extra }) as McpServer
const relayed = { relay: { name: 'x', tools: [], call: async () => ({ content: [] }) } } as never
const relayedWith = (relay: unknown) => ({ relay }) as never
const echoRelay = (calls: unknown[]) => ({
    name: 'x',
    tools: [{ name: 'a', description: 'tool a', inputSchema: { type: 'object', properties: { q: { type: 'number' } } } }],
    call: async (name: string, args: Record<string, unknown>) => (calls.push([name, args]), { content: [{ type: 'text', text: `relayed ${name}` }] }),
})

describe('picked tools in provider configs', () => {
    it('allows a relayed claude server whole, its list being filtered by the pool', () => {
        const { allowedTools } = claudeMcpConfig(undefined, [{ ...stdio({ tools: ['a'] }), ...relayed }])
        expect(allowedTools).toEqual(['mcp__x'])
    })

    it('leaves out a claude server the engine could not connect, never handing its headers to the CLI', () => {
        const { mcpServers, allowedTools } = claudeMcpConfig(undefined, [http({ headers: { Authorization: 'Bearer secret' } })])
        expect(mcpServers).toEqual({})
        expect(allowedTools).toEqual([])
    })

    it('hands codex a relayed server as an in-process server and leaves out one with no relay', () => {
        const servers = codexMcpConfig(undefined, [{ ...stdio({ env: { TOKEN: 'secret' } }), ...relayedWith(echoRelay([])) }, http({ headers: { Authorization: 'Bearer secret' } })])
        expect(Object.keys(servers)).toEqual(['x'])
        expect((servers.x as { tools: Array<{ name: string }> }).tools.map(tool => tool.name)).toEqual(['a'])
        expect(['transport', 'command', 'args', 'env', 'url', 'httpHeaders'].filter(raw => raw in servers.x!)).toEqual([])
    })

    it('runs a codex tool call through the engine relay', async () => {
        const calls: unknown[] = []
        const sdk = codexMcpConfig(undefined, [{ ...stdio(), ...relayedWith(echoRelay(calls)) }]).x as unknown as { _start(): Promise<{ url: string; bearerToken: string }>; _stop(): Promise<void> }
        const { url, bearerToken } = await sdk._start()
        try {
            const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearerToken}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a', arguments: { q: 1 } } }) })
            const { result } = (await res.json()) as { result: { content: Array<{ text: string }> } }
            expect(calls).toEqual([['a', { q: 1 }]])
            expect(result.content[0]!.text).toContain('relayed a')
        } finally {
            await sdk._stop()
        }
    })

    it('reports a failed relay call to codex as a failed call, not as a result', async () => {
        const failing = { ...echoRelay([]), call: async () => ({ isError: true, content: [{ type: 'text', text: 'quota exceeded' }] }) }
        const sdk = codexMcpConfig(undefined, [{ ...stdio(), ...relayedWith(failing) }]).x as unknown as { _start(): Promise<{ url: string; bearerToken: string }>; _stop(): Promise<void> }
        const { url, bearerToken } = await sdk._start()
        try {
            const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearerToken}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a', arguments: {} } }) })
            const body = (await res.json()) as { result?: unknown; error?: { message: string } }
            expect(body.result).toBeUndefined()
            expect(body.error?.message).toBe('quota exceeded')
        } finally {
            await sdk._stop()
        }
    })
})

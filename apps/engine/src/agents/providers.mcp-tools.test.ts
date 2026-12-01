import { describe, expect, it, vi } from 'vitest'
import { mcpServerSchema, type McpServer } from '@moldwright/contracts'
import { claudeMcpConfig, codexMcpConfig } from './providers.js'

vi.hoisted(() => {
    process.env.RERUN_DATA_DIR = `${process.env.TMPDIR ?? '/tmp'}/rerun-providers-mcp-tools-${process.pid}`
})

const agent = { id: 'mcp-tools-agent', env: {} }

const stdio = (extra: Partial<McpServer> = {}) => mcpServerSchema.parse({ name: 'x', transport: 'stdio', command: 'npx', args: ['srv'], env: {}, ...extra })
const http = (extra: Partial<McpServer> = {}) => mcpServerSchema.parse({ name: 'h', transport: 'http', url: 'https://h.example.com/mcp', headers: {}, ...extra })
const relayed = { relay: { name: 'x', tools: [], call: async () => ({ content: [] }) } } as never

describe('picked tools in provider configs', () => {
    it('allows the picked tools of a native claude server one by one', () => {
        const { allowedTools } = claudeMcpConfig(agent, undefined, [http({ tools: ['a', 'b'] })])
        expect(allowedTools).toEqual(['mcp__h__a', 'mcp__h__b'])
        expect(allowedTools).not.toContain('mcp__h')
    })

    it('allows a relayed claude server whole, its list being filtered by the pool', () => {
        const { allowedTools } = claudeMcpConfig(agent, undefined, [{ ...stdio({ tools: ['a'] }), ...relayed }])
        expect(allowedTools).toEqual(['mcp__x'])
    })

    it('allows a claude server with no picks whole, as before', () => {
        expect(claudeMcpConfig(agent, undefined, [http()]).allowedTools).toEqual(['mcp__h'])
    })

    it('gives a codex stdio and a codex http server enabledTools when picked', () => {
        const servers = codexMcpConfig(agent, undefined, [stdio({ tools: ['a', 'b'] }), http({ tools: ['c'] })])
        expect(servers.x).toMatchObject({ transport: 'stdio', command: 'npx', enabledTools: ['a', 'b'] })
        expect(servers.h).toMatchObject({ transport: 'http', url: 'https://h.example.com/mcp', enabledTools: ['c'] })
    })

    it('leaves a codex entry without picks exactly as it was', () => {
        const servers = codexMcpConfig(agent, undefined, [stdio(), http()])
        expect(servers.x).toEqual({ transport: 'stdio', command: 'npx', args: ['srv'], env: {} })
        expect(servers.h).toEqual({ transport: 'http', url: 'https://h.example.com/mcp', httpHeaders: {} })
    })

    it('treats an empty list as no picks on both providers', () => {
        expect(claudeMcpConfig(agent, undefined, [http({ tools: [] })]).allowedTools).toEqual(['mcp__h'])
        expect(codexMcpConfig(agent, undefined, [stdio({ tools: [] })]).x).toEqual({ transport: 'stdio', command: 'npx', args: ['srv'], env: {} })
    })
})

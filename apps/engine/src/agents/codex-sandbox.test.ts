import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const dataDir = mkdtempSync(resolve(tmpdir(), 'rerun-codex-sandbox-'))
process.env.RERUN_DATA_DIR = dataDir
process.env.RERUN_LOG_LEVEL = 'fatal'
mkdirSync(resolve(dataDir, 'sbx-home'), { recursive: true })

const { describe, expect, it } = await import('vitest')
const { tool } = await import('ai')
const { z } = await import('zod')
const { sandboxedCodexAppServer } = await import('./codex-sandbox.js')
const { codexMcpConfig } = await import('./providers.js')

const OPEN_STOPPED = 'the test stops before codex starts'
const BRIDGE_AND_TWO_RELAYS = 3
const relay = (name: string) => ({ name, tools: [{ name: 'a', inputSchema: { type: 'object' } }], call: async () => ({ content: [] }) })
const userServer = (name: string) => ({ name, transport: 'stdio', command: 'npx', args: [], env: {}, relay: relay(name) }) as never
const agent = { id: 'a1', config: { tools: {} }, env: {}, resolved: { connection: null } } as never

async function forwardedPorts(mcpServers: ReturnType<typeof codexMcpConfig>): Promise<number[]> {
    let asked: number[] = []
    const open = async (request: { bridgePorts?: number[] }) => {
        asked = request.bridgePorts ?? []
        throw new Error(OPEN_STOPPED)
    }
    const spawned = sandboxedCodexAppServer(agent, 'm', { mcpServers } as never, {}, undefined, open as never)
    await expect(spawned.model.doStream({ prompt: [] } as never)).rejects.toThrow(OPEN_STOPPED)
    return asked
}

async function listening(port: number): Promise<boolean> {
    try {
        await fetch(`http://127.0.0.1:${port}/`)
        return true
    } catch {
        return false
    }
}

describe('sandboxed codex app server', () => {
    it('forwards the port of every user MCP server relay into the sandbox, then stops it', async () => {
        const ports = await forwardedPorts(codexMcpConfig(undefined, [userServer('userserver')]))
        expect(ports).toHaveLength(1)
        expect(await listening(ports[0]!)).toBe(false)
    })

    it('forwards the engine bridge and each relay on ports of their own', async () => {
        const tools = { note: tool({ description: 'n', inputSchema: z.object({}), execute: async () => 'ok' }) }
        const ports = await forwardedPorts(codexMcpConfig(tools, [userServer('one'), userServer('two')]))
        expect(ports).toHaveLength(BRIDGE_AND_TWO_RELAYS)
        expect(new Set(ports).size).toBe(BRIDGE_AND_TWO_RELAYS)
    })
})

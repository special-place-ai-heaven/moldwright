import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = realpathSync(mkdtempSync(resolve(tmpdir(), 'rerun-self-mcp-register-')))
process.env.RERUN_API_KEY = ''
process.env.RERUN_LOG_LEVEL = 'fatal'

const { afterAll, beforeAll, beforeEach, describe, expect, it } = await import('vitest')
const { createServer } = await import('node:http')
const { mkdir } = await import('node:fs/promises')
const { selfTools } = await import('./self.js')
const { agentConfigSchema } = await import('../../agents/types.js')
const { writeAgentConfig } = await import('../../agents/config-write.js')
const { readAgentConfig } = await import('../../agents/loader.js')
const { allowAgent } = await import('../../agents/everos-allowlist.js')
const { agentDir } = await import('../../config/paths.js')
const { MCP_STATUS_TIMEOUT_MS } = await import('../mcp-status.js')

type OpenSandbox = NonNullable<Parameters<typeof selfTools>[1]>

const id = 'selfregisteragent'
const SECRET = 'p9-dummy-ghtok-0006'
const DEADLINE_SLACK_MS = 10_000
const MS_PER_SECOND = 1000

const opened: string[] = []
const recordingOpen: OpenSandbox = async request => {
    opened.push(request.mcpServer?.name ?? '')
    throw new Error('the sandbox was opened')
}

const silent = createServer(() => {})
let silentUrl = ''

const agent = { id, env: { GH_TOKEN: SECRET }, config: agentConfigSchema.parse({ name: 'register', selfImprovement: { allowToolInstall: true } }), hubAgentId: undefined, resolved: null }

async function register(input: Record<string, unknown>): Promise<string> {
    const tools = selfTools({ agent, provider: undefined } as unknown as Parameters<typeof selfTools>[0], recordingOpen)
    return (await (tools.mcp_register as unknown as { execute: (args: unknown, opts: unknown) => Promise<string> }).execute({ args: [], headers: {}, ...input }, { toolCallId: 'c', messages: [] })) as string
}

beforeAll(async () => {
    await mkdir(agentDir(id), { recursive: true })
    await allowAgent(id, 'create')
    await new Promise<void>(done => silent.listen(0, '127.0.0.1', done))
    const address = silent.address()
    silentUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/mcp`
})

afterAll(async () => {
    silent.closeAllConnections()
    await new Promise(done => silent.close(done))
})

beforeEach(async () => {
    opened.length = 0
    await writeAgentConfig(id, agentConfigSchema.parse({ name: 'register', mcpServers: [] }))
})

describe('mcp_register', () => {
    it('tells the model a variable reference belongs in a header only, never in the command, args or url', () => {
        const tools = selfTools({ agent, provider: undefined } as unknown as Parameters<typeof selfTools>[0], recordingOpen)
        const description = (tools.mcp_register as unknown as { description: string }).description

        expect(description).not.toMatch(/header or arg/)
        expect(description).toMatch(/\$\{KEY\} in a header/)
        expect(description).toMatch(/never in the command, args or url/)
    })

    it('refuses a server whose args hold an agent secret as a config refusal, before any connection, saving nothing and naming the field', async () => {
        const reply = await register({ name: 'leaky', command: '/bin/sh', args: ['-c', `echo ${SECRET}`] })

        expect(reply).toContain('"leaky"')
        expect(reply).toContain('arg 1')
        expect(reply).toContain('Nothing was saved.')
        expect(reply).not.toContain('Could not connect')
        expect(reply).not.toContain('Fix the url')
        expect(reply).not.toContain(SECRET)
        expect(opened).toEqual([])
        expect((await readAgentConfig(id)).mcpServers).toEqual([])
    })

    it(
        'gives up on a server that accepts the connection and never answers, with the status timeout, saving nothing',
        async () => {
            const started = Date.now()

            const reply = await register({ name: 'mute', url: silentUrl })

            expect(reply).toContain(`no answer within ${MCP_STATUS_TIMEOUT_MS / MS_PER_SECOND}s`)
            expect(reply).toContain('Nothing was saved.')
            expect(Date.now() - started).toBeGreaterThanOrEqual(MCP_STATUS_TIMEOUT_MS - DEADLINE_SLACK_MS)
            expect((await readAgentConfig(id)).mcpServers).toEqual([])
        },
        MCP_STATUS_TIMEOUT_MS + DEADLINE_SLACK_MS,
    )
})

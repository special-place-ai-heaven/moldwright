import { afterEach, describe, expect, it, vi } from 'vitest'
import { getMcpServerStatuses } from './client'

const conn = { baseUrl: 'https://engine.test', apiKey: 'k' }

afterEach(() => vi.unstubAllGlobals())

describe('engine client mcp status', () => {
    it('keeps a server whose code this build does not know, beside a server with a known code', async () => {
        const servers = [
            { name: 'newer', status: 'config_error', code: 'something_new', transport: 'http', toolCount: 0, error: 'a newer engine refused it' },
            { name: 'leaky', status: 'config_error', code: 'launch_refused_secret', transport: 'stdio', toolCount: 0, error: 'server "leaky" holds a secret value in arg 1' },
        ]
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => Response.json({ servers })),
        )
        expect(await getMcpServerStatuses(conn, 'a1', ['newer', 'leaky'])).toEqual(servers)
    })
})

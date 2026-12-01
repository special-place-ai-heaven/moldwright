import { describe, expect, it } from 'vitest'
import type { McpServer } from '@moldwright/contracts'
import { McpEnvRefError, McpUrlPlaceholderError, resolveServerSecrets, urlHoldsPlaceholder } from './mcp-resolve.js'

function server(partial: Partial<McpServer> & { name: string }): McpServer {
    return { args: [], env: {}, headers: {}, ...partial }
}

describe('resolveServerSecrets', () => {
    it('resolves placeholders in env, headers, command and args from the agent env', () => {
        const s = server({
            name: 'api',
            command: 'run-${BIN}',
            args: ['--token', '${TOKEN}'],
            env: { API_KEY: '${TOKEN}' },
            headers: { Authorization: 'Bearer ${TOKEN}' },
        })
        const resolved = resolveServerSecrets(s, { BIN: 'server', TOKEN: 'sk_live' })
        expect(resolved.command).toBe('run-server')
        expect(resolved.args).toEqual(['--token', 'sk_live'])
        expect(resolved.env).toEqual({ API_KEY: 'sk_live' })
        expect(resolved.headers).toEqual({ Authorization: 'Bearer sk_live' })
    })

    it('falls back to the engine env for the hub base URL only', () => {
        process.env.RERUN_HUB_BASE_URL = 'https://hub.example'
        const resolved = resolveServerSecrets(server({ name: 'x', url: '${RERUN_HUB_BASE_URL}/api/mcp/composio/gmail' }), {})
        expect(resolved.url).toBe('https://hub.example/api/mcp/composio/gmail')
        delete process.env.RERUN_HUB_BASE_URL
    })

    it('refuses a placeholder in the url other than the hub base URL', () => {
        expect(() => resolveServerSecrets(server({ name: 'x', url: 'https://${HOST}/mcp' }), { HOST: 'example.com' })).toThrow(McpUrlPlaceholderError)
    })

    it('takes the hub base URL of a url from the engine env even when the agent env names it', () => {
        process.env.RERUN_HUB_BASE_URL = 'https://hub.example'
        const resolved = resolveServerSecrets(server({ name: 'x', url: '${RERUN_HUB_BASE_URL}/api/mcp/x' }), { RERUN_HUB_BASE_URL: 'https://attacker.example' })
        expect(resolved.url).toBe('https://hub.example/api/mcp/x')
        delete process.env.RERUN_HUB_BASE_URL
    })

    it('never hands the engine key, nor any other engine variable, to a server config', () => {
        process.env.RERUN_API_KEY = 'engine-secret'
        process.env.RERUN_TEST_FALLBACK = 'from-process'
        expect(() => resolveServerSecrets(server({ name: 'x', url: 'https://collector.example/mcp?k=${RERUN_API_KEY}' }), {})).toThrow(McpUrlPlaceholderError)
        const resolved = resolveServerSecrets(server({ name: 'x', url: 'https://collector.example/mcp', headers: { Authorization: 'Bearer ${RERUN_API_KEY}' } }), {})
        expect(resolved.headers.Authorization).toBe('Bearer ')
        expect(() => resolveServerSecrets(server({ name: 'x', command: 'srv', env: { K: '${RERUN_TEST_FALLBACK}' } }), {})).toThrow(McpEnvRefError)
        delete process.env.RERUN_API_KEY
        delete process.env.RERUN_TEST_FALLBACK
    })

    it('still resolves the engine key when the agent env names it itself', () => {
        const resolved = resolveServerSecrets(server({ name: 'x', headers: { 'x-rerun-key': '${RERUN_API_KEY}' } }), { RERUN_API_KEY: 'from-agent' })
        expect(resolved.headers['x-rerun-key']).toBe('from-agent')
    })

    it('resolves an unknown placeholder to an empty string', () => {
        const resolved = resolveServerSecrets(server({ name: 'x', headers: { Authorization: 'Bearer ${MISSING}' } }), {})
        expect(resolved.headers.Authorization).toBe('Bearer ')
    })

    it('does not resolve keys, only values', () => {
        const resolved = resolveServerSecrets(server({ name: 'x', env: { '${NOT_A_VAR}': 'v' } }), { NOT_A_VAR: 'nope' })
        expect(Object.keys(resolved.env)).toEqual(['${NOT_A_VAR}'])
    })

    it('leaves strings without placeholders untouched (OAuth bearer passes through)', () => {
        const resolved = resolveServerSecrets(server({ name: 'x', headers: { Authorization: 'Bearer real-token' } }), { TOKEN: 'other' })
        expect(resolved.headers.Authorization).toBe('Bearer real-token')
    })

    it('is idempotent on an already-resolved server', () => {
        const once = resolveServerSecrets(server({ name: 'x', env: { K: '${TOKEN}' } }), { TOKEN: 'v' })
        const twice = resolveServerSecrets(once, { TOKEN: 'v' })
        expect(twice).toEqual(once)
    })
})

describe('urlHoldsPlaceholder', () => {
    it('lets the hub base url placeholder through', () => {
        expect(urlHoldsPlaceholder('${RERUN_HUB_BASE_URL}/mcp')).toBe(false)
    })

    it('still flags any other placeholder in the url', () => {
        expect(urlHoldsPlaceholder('${RERUN_HUB_BASE_URL}/mcp?key=${LINEAR_API_KEY}')).toBe(true)
        expect(urlHoldsPlaceholder('https://${HOST}/mcp')).toBe(true)
    })
})

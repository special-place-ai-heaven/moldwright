import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as string[])
const screens = vi.hoisted(() => [] as string[])

vi.mock('../../agents/loader.js', () => ({ agentExists: () => true }))
vi.mock('../../desktop/session.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../../desktop/session.js')>()),
    ensureDesktop: async (id: string) => (screens.push(id), { display: ':99', vncPort: 5999 }),
}))
vi.mock('../../desktop/takeover.js', () => ({
    activeTakeovers: () => [],
    startTakeover: async () => {},
    finishTakeover: async (id: string) => {
        calls.push(`finish:${id}`)
        return { url: null }
    },
    handBackTakeover: async (id: string) => {
        calls.push(`hand back:${id}`)
        return { url: 'https://site.example/inbox', open: true }
    },
}))

const { agentDesktopRoutes } = await import('./desktop.js')
const { HttpError } = await import('../../lib/errors.js')
const app = new Hono().route('/agents/:id/desktop', agentDesktopRoutes)
app.onError((err, c) => (err instanceof HttpError ? c.json({ code: err.code }, err.status as 403) : c.json({ error: String(err) }, 500)))

describe('DELETE /agents/:id/desktop/takeover', () => {
    it('closes the browser, or leaves it on the screen when the person hands it back to the run', async () => {
        const closed = await app.request('/agents/a1/desktop/takeover', { method: 'DELETE' })
        expect(await closed.json()).toEqual({ url: null })
        const kept = await app.request('/agents/a1/desktop/takeover?keepOpen=1', { method: 'DELETE' })
        expect(await kept.json()).toEqual({ url: 'https://site.example/inbox', open: true })
        expect(calls).toEqual(['finish:a1', 'hand back:a1'])
    })
})

describe('POST /agents/:id/desktop/apps', () => {
    it('refuses the terminal and the file manager with a code, before the screen is touched', async () => {
        const answers = await Promise.all(
            ['terminal', 'files'].map(async desktopApp => {
                const res = await app.request('/agents/a1/desktop/apps', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app: desktopApp }) })
                return [res.status, ((await res.json()) as { code?: string }).code]
            })
        )
        expect(answers).toEqual([
            [403, 'desktop_app_refused'],
            [403, 'desktop_app_refused'],
        ])
        expect(screens).toEqual([])
    })
})

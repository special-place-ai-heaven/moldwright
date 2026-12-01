import { raisedSessionSchema } from '@moldwright/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Route = (req: Request, segment: { params: Promise<Record<string, string>> }) => Promise<Response>

function callRoute(route: Route, body: unknown = {}): Promise<Response> {
    return route(new Request('https://moldwright.test', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({}) })
}

async function answer(res: Response, status = 200): Promise<unknown> {
    expect(res.status).toBe(status)
    return res.json()
}

const state = vi.hoisted(() => ({
    setSession: vi.fn(),
    signInWithBackupCode: vi.fn(),
}))

vi.mock('@/supabase/server', () => ({
    createClient: async () => ({}),
    createSessionlessClient: () => ({ auth: { setSession: state.setSession } }),
    getRequestAccessToken: async () => 'aal1-token',
}))
vi.mock('@/lib/auth/two-step/backup-sign-in', () => ({ signInWithBackupCode: state.signInWithBackupCode }))

const TWO_STEP_USER = { id: 'user-ada', is_anonymous: false, app_metadata: { two_step: true } }
const BODY = { code: 'K7QD-2MHL', refreshToken: 'r3fr35h' }

describe('POST /api/v1/auth/two-step/backup-code', () => {
    beforeEach(() => {
        state.setSession.mockReset().mockResolvedValue({ data: { user: TWO_STEP_USER, session: {} }, error: null })
        state.signInWithBackupCode.mockReset()
    })

    it('hands back the session raised by a good code', async () => {
        state.signInWithBackupCode.mockResolvedValue({ ok: true, accessToken: 'aal2-token', refreshToken: 'n3w-r3fr35h' })
        const { POST } = await import('@/app/api/v1/auth/two-step/backup-code/route')
        const res = await callRoute(POST, BODY)
        expect(raisedSessionSchema.parse(await answer(res))).toEqual({ session: { accessToken: 'aal2-token', refreshToken: 'n3w-r3fr35h' } })
        expect(state.setSession).toHaveBeenCalledWith({ access_token: 'aal1-token', refresh_token: 'r3fr35h' })
        expect(state.signInWithBackupCode).toHaveBeenCalledWith(expect.anything(), 'user-ada', 'K7QD-2MHL')
    })

    it('refuses a wrong code with 400, and too many tries with 429', async () => {
        const { POST } = await import('@/app/api/v1/auth/two-step/backup-code/route')
        state.signInWithBackupCode.mockResolvedValue({ ok: false, reason: 'wrong_code' })
        expect(await answer(await callRoute(POST, BODY), 400)).toMatchObject({ code: 'backupCodeWrong' })
        state.signInWithBackupCode.mockResolvedValue({ ok: false, reason: 'too_many' })
        expect(await answer(await callRoute(POST, BODY), 429)).toMatchObject({ code: 'backupCodeTooManyTries' })
    })

    it('refuses a session that will not open with 401', async () => {
        state.setSession.mockResolvedValue({ data: { user: null, session: null }, error: { message: 'Invalid Refresh Token' } })
        const { POST } = await import('@/app/api/v1/auth/two-step/backup-code/route')
        expect(await answer(await callRoute(POST, BODY), 401)).toMatchObject({ code: 'notAuthenticated' })
        expect(state.signInWithBackupCode).not.toHaveBeenCalled()
    })
})

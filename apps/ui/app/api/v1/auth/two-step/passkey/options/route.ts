import { apiRoute } from '@/app/api/v1/_lib/api-route'
import { hasTwoStep } from '@/lib/auth/two-step/gate'
import { passkeySignInOptions } from '@/lib/auth/two-step/passkeys'
import { failure } from '@/lib/i18n/action-error'
import { createSessionlessClient, getRequestAccessToken } from '@/supabase/server'
import type { PasskeyOptions } from '@moldwright/contracts'

export const dynamic = 'force-dynamic'

export const POST = apiRoute({ auth: 'public' }, async (): Promise<PasskeyOptions | Response> => {
    const accessToken = await getRequestAccessToken()
    const { data } = accessToken ? await createSessionlessClient().auth.getUser(accessToken) : { data: { user: null } }
    if (!data.user || data.user.is_anonymous) {
        const { error } = failure('notAuthenticated')
        return Response.json({ error, code: 'notAuthenticated' }, { status: 401 })
    }
    if (!hasTwoStep(data.user.app_metadata)) return { options: null }
    const options = await passkeySignInOptions(data.user.id)
    if (!options) return { options: null }
    return { options: { ...options, allowCredentials: options.allowCredentials?.map(credential => ({ id: credential.id, type: 'public-key' as const, transports: credential.transports })) } }
})

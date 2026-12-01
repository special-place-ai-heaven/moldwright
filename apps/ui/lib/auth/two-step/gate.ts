import type { Database } from '@/app/api/database.types'
import { TWO_STEP_RECOVERY_FACTOR_NAME } from '@moldwright/contracts'
import type { SupabaseClient, User } from '@supabase/supabase-js'

export const TWO_STEP_PATH = '/auth/two-step'

export const TWO_STEP_LAST_COOKIE = 'mw_two_step_last'

type AppMetadata = Record<string, unknown> | null | undefined

export function hasTwoStep(appMetadata: AppMetadata): boolean {
    return appMetadata?.two_step === true
}

export function asksSecondStep(user: Pick<User, 'app_metadata' | 'factors'>): boolean {
    return hasTwoStep(user.app_metadata) || (user.factors ?? []).some(factor => factor.status === 'verified' && factor.friendly_name !== TWO_STEP_RECOVERY_FACTOR_NAME)
}

export function awaitsSecondStep(appMetadata: AppMetadata, aal: string | null | undefined): boolean {
    return hasTwoStep(appMetadata) && aal !== 'aal2'
}

function tokenPayload(token: string | null | undefined): { app_metadata?: Record<string, unknown>; aal?: unknown } {
    try {
        return JSON.parse(Buffer.from((token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8'))
    } catch {
        return {}
    }
}

export function tokenHasTwoStep(token: string | null | undefined): boolean {
    return hasTwoStep(tokenPayload(token).app_metadata)
}

export async function sessionLevel(supabase: SupabaseClient<Database>): Promise<string | null> {
    const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    return data?.currentLevel ?? null
}

export async function readAccount(supabase: SupabaseClient<Database>, token?: string | null): Promise<{ user: User; pending: boolean } | null> {
    const { data } = await supabase.auth.getUser(token ?? undefined)
    const user = data.user
    if (!user) return null
    if (!asksSecondStep(user)) return { user, pending: false }
    const level = token ? tokenPayload(token).aal : await sessionLevel(supabase)
    return { user, pending: level !== 'aal2' }
}

export async function readSettledUser(supabase: SupabaseClient<Database>, token?: string | null): Promise<User | null> {
    const account = await readAccount(supabase, token)
    return account && !account.pending ? account.user : null
}

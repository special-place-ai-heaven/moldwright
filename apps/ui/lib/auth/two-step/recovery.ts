import 'server-only'

import type { Database } from '@/app/api/database.types'
import type { SupabaseClient } from '@supabase/supabase-js'
import { TWO_STEP_RECOVERY_FACTOR_NAME } from '@moldwright/contracts'
import type { TwoStepRecord } from './record'
import { openSecret, sealSecret } from './seal'
import { totp } from './totp'

export async function enrollRecoveryFactor(client: SupabaseClient<Database>): Promise<NonNullable<TwoStepRecord['recovery']>> {
    const { data, error } = await client.auth.mfa.enroll({ factorType: 'totp', friendlyName: TWO_STEP_RECOVERY_FACTOR_NAME })
    if (error || !data) throw new Error(error?.message ?? 'Could not set up the recovery factor')
    const { error: verifyError } = await client.auth.mfa.challengeAndVerify({ factorId: data.id, code: totp(data.totp.secret) })
    if (verifyError) {
        await client.auth.mfa.unenroll({ factorId: data.id }).catch(() => {})
        throw new Error(verifyError.message)
    }
    return { factorId: data.id, sealedSecret: sealSecret(data.totp.secret) }
}

export async function elevateSession(client: SupabaseClient<Database>, recovery: NonNullable<TwoStepRecord['recovery']>): Promise<{ accessToken: string; refreshToken: string }> {
    const secret = openSecret(recovery.sealedSecret)
    let lastError = 'Could not finish the sign-in'
    for (const stepOffset of [0, 1]) {
        const { data, error } = await client.auth.mfa.challengeAndVerify({ factorId: recovery.factorId, code: totp(secret, Date.now(), stepOffset) })
        if (!error && data) return { accessToken: data.access_token, refreshToken: data.refresh_token }
        lastError = error?.message ?? lastError
    }
    throw new Error(lastError)
}

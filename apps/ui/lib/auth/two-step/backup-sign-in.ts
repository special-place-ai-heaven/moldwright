import 'server-only'

import type { Database } from '@/app/api/database.types'
import { AppError } from '@/lib/i18n/action-error'
import { claimAttempt } from '@/lib/rate-limit/attempts'
import type { SupabaseClient } from '@supabase/supabase-js'
import { spendBackupCode } from './backup-codes'
import { elevateSession } from './recovery'
import { opensSecret } from './seal'
import { readTwoStep, writeTwoStep } from './store'

const SECOND_STEP_TRIES = 10
const SECOND_STEP_WINDOW_SECONDS = 15 * 60

export function claimSecondStepTry(userId: string): Promise<boolean> {
    return claimAttempt([`two-step:${userId}`], SECOND_STEP_TRIES, SECOND_STEP_WINDOW_SECONDS)
}

export type BackupSignIn = { ok: true; accessToken: string; refreshToken: string } | { ok: false; reason: 'wrong_code' | 'too_many' }

export async function signInWithBackupCode(client: SupabaseClient<Database>, userId: string, code: string): Promise<BackupSignIn> {
    if (!(await claimSecondStepTry(userId))) return { ok: false, reason: 'too_many' }
    const record = await readTwoStep(userId)
    const spent = spendBackupCode(record, code)
    if (!spent || !record.recovery) return { ok: false, reason: 'wrong_code' }
    if (!opensSecret(record.recovery.sealedSecret)) throw new AppError('generic')
    await writeTwoStep(userId, spent)
    return { ok: true, ...(await elevateSession(client, record.recovery)) }
}

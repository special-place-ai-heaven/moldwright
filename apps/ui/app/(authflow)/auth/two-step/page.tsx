import { internalPath } from '@/lib/auth/internal-path'
import { methodCount, ownMethods } from '@/lib/auth/two-step/factors'
import { TWO_STEP_LAST_COOKIE } from '@/lib/auth/two-step/gate'
import { readTwoStep, writeTwoStep, writeTwoStepFlag } from '@/lib/auth/two-step/store'
import { routes } from '@/lib/routes'
import { createServiceRoleClient } from '@/supabase/serviceRole'
import { getSigningInAccount } from '@/supabase/session/getServerSession'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { FullLoad } from './FullLoad'
import { TwoStepChallenge } from './TwoStepChallenge'

export default async function TwoStepPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
    const raw = (await searchParams).next
    const next = internalPath(typeof raw === 'string' ? raw : null, routes.home)
    const signingIn = await getSigningInAccount()
    if (!signingIn) redirect(routes.auth)
    if (!signingIn.pending) return <FullLoad to={next} />

    const { user } = signingIn
    const record = await readTwoStep(user.id)
    const methods = ownMethods(user, record)
    if (!methodCount(methods)) {
        const admin = createServiceRoleClient().auth.admin.mfa
        for (const factor of user.factors ?? []) await admin.deleteFactor({ userId: user.id, id: factor.id })
        await writeTwoStep(user.id, null)
        await writeTwoStepFlag(user.id, false)
        return <FullLoad to={next} />
    }

    const { app } = methods
    const hasPasskeys = methods.passkeys.length > 0
    const last = (await cookies()).get(TWO_STEP_LAST_COOKIE)?.value
    const first = hasPasskeys && (last === 'passkey' || !app) ? 'passkey' : app ? 'app' : 'backup'

    return <TwoStepChallenge next={next} appFactorId={app?.id ?? null} hasPasskeys={hasPasskeys} first={first} hasBackupCodes={!!record.codes?.length} />
}

import 'server-only'

import type { Database } from '@/app/api/database.types'
import type { SupabaseClient } from '@supabase/supabase-js'
import { asksSecondStep } from './gate'
import { elevateSession } from './recovery'
import { readTwoStep } from './store'

export async function raiseLikeTheBrowser(session: SupabaseClient<Database>, userId: string): Promise<boolean> {
    const { data } = await session.auth.getUser()
    if (!data.user || !asksSecondStep(data.user)) return true
    try {
        const { recovery } = await readTwoStep(userId)
        if (!recovery) return false
        await elevateSession(session, recovery)
        return true
    } catch (err) {
        console.error('[two-step] desktop session not raised', err instanceof Error ? err.message : err)
        await session.auth.signOut({ scope: 'local' }).catch(() => {})
        return false
    }
}

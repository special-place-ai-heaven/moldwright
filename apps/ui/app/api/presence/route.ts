import { clearPresence, touchPresence, touchSandboxActivity } from '@/app/api/_services/presence.service'
import { readSettledUser } from '@/lib/auth/two-step/gate'
import { createClient } from '@/supabase/server'

async function currentUserId(): Promise<string | null> {
    const user = await readSettledUser(await createClient())
    if (!user || user.is_anonymous) return null
    return user.id
}

export async function POST(): Promise<Response> {
    const userId = await currentUserId()
    if (userId) await Promise.all([touchPresence(userId), touchSandboxActivity(userId)])
    return new Response(null, { status: 204 })
}

export async function DELETE(): Promise<Response> {
    const userId = await currentUserId()
    if (userId) await clearPresence(userId)
    return new Response(null, { status: 204 })
}

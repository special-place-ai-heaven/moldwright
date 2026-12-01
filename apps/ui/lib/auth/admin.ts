import { isAdminEmail } from '@/lib/auth/admin-emails'
import { createClient } from '@/supabase/server'
import { readSettledUser } from '@/lib/auth/two-step/gate'

export async function getAdminEmail(): Promise<string | null> {
    const user = await readSettledUser(await createClient())
    const email = user?.email
    if (!isAdminEmail(email)) return null
    return email!
}

export async function assertAdminUser(): Promise<void> {
    const email = await getAdminEmail()
    if (!email) throw new Error('Unauthorized')
}

export async function requireAdminUserId(): Promise<string> {
    const user = await readSettledUser(await createClient())
    if (!user || !isAdminEmail(user.email)) throw new Error('Unauthorized')
    return user.id
}

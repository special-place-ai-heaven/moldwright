import { isPkceChallenge } from '@/app/api/_services/desktop-auth.service'
import { Card } from '@/components/ui/card'
import { readSettledUser } from '@/lib/auth/two-step/gate'
import { createClient } from '@/supabase/server'
import { isDesktopShellChannel, type DesktopSignInProvider } from '@moldwright/contracts'
import { getTranslations } from 'next-intl/server'
import { DesktopHandoff } from './DesktopHandoff'

const STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

type Params = { challenge?: string; state?: string; channel?: string; provider?: string }

export default async function DesktopAuthPage({ searchParams }: { searchParams: Promise<Params> }) {
    const { challenge, state, channel, provider } = await searchParams
    const t = await getTranslations('desktopShell.handoff')
    if (!isPkceChallenge(challenge) || !state || !STATE_PATTERN.test(state) || !isDesktopShellChannel(channel)) {
        return (
            <Card className="space-y-2 p-8">
                <h2 className="text-xl font-semibold tracking-tight">{t('invalidTitle')}</h2>
                <p className="text-sm text-muted-foreground">{t('invalidBody')}</p>
            </Card>
        )
    }
    const settled = await readSettledUser(await createClient())
    const user = settled && !settled.is_anonymous ? settled : null
    const signInProvider: DesktopSignInProvider | null = provider === 'google' || provider === 'apple' ? provider : null
    return <DesktopHandoff challenge={challenge} state={state} channel={channel} provider={signInProvider} account={user ? (user.email ?? user.phone ?? '') : null} />
}

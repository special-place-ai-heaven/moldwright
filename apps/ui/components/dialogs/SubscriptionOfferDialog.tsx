'use client'

import { track } from '@moldwright/analytics/client'

import { SplitDialogContent } from '@/components/dialogs/SplitDialogContent'
import { OfferBoardPanel } from '@/components/dialogs/subscription-offer/OfferBoardPanel'
import { SubscriptionOffer } from '@/components/dialogs/subscription-offer/SubscriptionOffer'
import { Dialog, DialogTitle } from '@/components/ui/dialog'
import { useWorkspaceConnections } from '@/hooks/useWorkspaceConnections'
import { suggestName, type AddableProvider } from '@/lib/engine/ai-sources'
import { useSubscriptionOfferStore } from '@/stores/subscription-offer.store'
import { useTranslations } from 'next-intl'

export function SubscriptionOfferDialog() {
    const t = useTranslations('dialogs.subscriptionOffer')
    const open = useSubscriptionOfferStore(state => state.open)
    const answer = useSubscriptionOfferStore(state => state.answer)

    return (
        <Dialog open={open} onOpenChange={next => !next && answer()}>
            <SplitDialogContent aside={<OfferBoardPanel className="border-l" />} onInteractOutside={event => event.preventDefault()}>
                <DialogTitle className="sr-only">{t('title')}</DialogTitle>
                <ConnectedOffer onClose={answer} />
            </SplitDialogContent>
        </Dialog>
    )
}

function ConnectedOffer({ onClose }: { onClose: () => void }) {
    const { connections, opencodeOffered, create } = useWorkspaceConnections()

    const connect = (provider: AddableProvider, keys: Record<string, string>) => {
        const takenNames = connections.map(connection => connection.name)
        return create({ name: suggestName(provider, takenNames), provider, models: [], extraModels: [], keys }, 'subscription_offer')
    }

    return <SubscriptionOffer onPick={provider => track('connection_cta_clicked', { source: `onboarding_offer_${provider}` })} onKeys={connect} onSkip={onClose} onDone={onClose} opencodeOffered={opencodeOffered} />
}

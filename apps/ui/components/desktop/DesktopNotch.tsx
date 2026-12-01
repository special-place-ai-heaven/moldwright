'use client'

import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import { DialogClose } from '@/components/ui/dialog'
import { TooltipDisabledReason, TooltipLabeled } from '@/components/ui/tooltip'
import { ClipboardPasteIcon, GlobeIcon, XIcon } from '@/lib/icons'

type DesktopNotchProps = {
    launchers: boolean
    browsing: boolean
    browserLockedReason?: string
    disabled?: boolean
    takeoverReason?: string
    onToggleBrowser: () => void
    onPaste: () => void
    onDone?: () => void
}

const SHOULDER = 'absolute top-0 size-3'

export function DesktopNotch({ launchers, browsing, browserLockedReason, disabled, takeoverReason, onToggleBrowser, onPaste, onDone }: DesktopNotchProps) {
    const t = useTranslations('desktop.notch')
    const browserLabel = browsing ? t('closeBrowser') : t('browser')

    return (
        <div className="absolute top-0 left-1/2 z-10 flex max-w-[calc(100%-3rem)] -translate-x-1/2 items-center gap-1 rounded-b-xl bg-popover px-1.5 pt-0.5 pb-1.5 text-popover-foreground">
            <span aria-hidden className={`${SHOULDER} right-full bg-[radial-gradient(circle_at_0_100%,transparent_calc(0.75rem-0.5px),var(--popover)_0.75rem)]`} />
            <span aria-hidden className={`${SHOULDER} left-full bg-[radial-gradient(circle_at_100%_100%,transparent_calc(0.75rem-0.5px),var(--popover)_0.75rem)]`} />
            {takeoverReason && <p className="max-w-64 truncate px-1.5 text-xs font-medium">{takeoverReason}</p>}
            {launchers && (
                <TooltipDisabledReason reason={browserLockedReason} side="bottom">
                    <TooltipLabeled label={browserLabel} side="bottom">
                        <Button aria-label={browserLabel} size="icon-sm" variant={browsing ? 'secondary' : 'ghost'} disabled={disabled || !!browserLockedReason} onClick={onToggleBrowser}>
                            <GlobeIcon className="size-4" />
                        </Button>
                    </TooltipLabeled>
                </TooltipDisabledReason>
            )}
            <TooltipLabeled label={t('paste')} side="bottom">
                <Button aria-label={t('paste')} size="icon-sm" variant="ghost" disabled={disabled} onClick={onPaste}>
                    <ClipboardPasteIcon className="size-4" />
                </Button>
            </TooltipLabeled>
            {onDone && (
                <Button size="sm" disabled={disabled} onClick={onDone}>
                    {t('done')}
                </Button>
            )}
            <DialogClose asChild>
                <Button aria-label={t('close')} size="icon-sm" variant="ghost">
                    <XIcon className="size-4" />
                </Button>
            </DialogClose>
        </div>
    )
}

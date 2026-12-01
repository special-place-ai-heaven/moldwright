import type { SandboxStatus } from '@moldwright/contracts'
import { useTranslations } from 'next-intl'
import { useCallback } from 'react'

type SandboxStatusCode = Extract<SandboxStatus, { available: false }>['code']

export function useSandboxHint(): (code: SandboxStatusCode | null) => string {
    const t = useTranslations('dialogs.engineSandbox.hints')
    return useCallback((code: SandboxStatusCode | null) => (code && t.has(code) ? t(code) : t('fallback')), [t])
}

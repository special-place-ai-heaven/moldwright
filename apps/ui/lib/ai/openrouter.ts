import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { OPENROUTER_DEFAULT_BASE_URL } from '@moldwright/contracts'

const OPENROUTER_DEFAULT_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions'

export function configuredUrl(value: string | undefined, fallback: string): string {
    return (value?.trim() || fallback).replace(/\/+$/, '')
}

export function openrouterBaseUrl(): string {
    return configuredUrl(process.env.RERUN_OPENROUTER_BASE_URL, OPENROUTER_DEFAULT_BASE_URL)
}

export function openrouterUrl(path: `/${string}`): string {
    return `${openrouterBaseUrl()}${path}`
}

export function openrouterDecisionsUrl(): string {
    return configuredUrl(process.env.RERUN_OPENROUTER_DECISIONS_URL, OPENROUTER_DEFAULT_DECISIONS_URL)
}

export function hasOpenRouterKey(): boolean {
    return Boolean(process.env.OPENROUTER_API_KEY)
}

export function openrouter(modelId: string) {
    return createOpenAICompatible({
        name: 'openrouter',
        apiKey: process.env.OPENROUTER_API_KEY,
        baseURL: openrouterBaseUrl(),
        supportsStructuredOutputs: true,
    })(modelId)
}

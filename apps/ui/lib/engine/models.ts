import { RERUN_DEMO_MODEL_IDS } from './constants'

export { modelContextWindow, modelLabel } from '@moldwright/contracts'

export type CatalogModel = { id: string; label: string; power?: number }

const RERUN_DEMO_MODEL_POWER: Record<string, number> = {
    'rerun-max': 4,
    'rerun-fast': 2,
    'rerun-smart': 5,
} satisfies Record<(typeof RERUN_DEMO_MODEL_IDS)[number], number>

export function modelPower(id: string | null | undefined): number | undefined {
    return id ? RERUN_DEMO_MODEL_POWER[id] : undefined
}

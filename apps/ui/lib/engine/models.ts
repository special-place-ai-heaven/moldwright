import { RERUN_MODELS, RERUN_TIERS, RERUN_TIER_PICKER } from '@moldwright/contracts'

export { modelContextWindow, modelLabel } from '@moldwright/contracts'

export type CatalogModel = { id: string; label: string; power?: number }

export function modelPower(id: string | null | undefined): number | undefined {
    const tier = RERUN_TIERS.find(candidate => RERUN_MODELS[candidate] === id)
    return tier && RERUN_TIER_PICKER[tier].power
}

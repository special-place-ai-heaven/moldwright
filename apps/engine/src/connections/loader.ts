import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { CONNECTION_TOKEN_KEY, DEFAULT_CONNECTION_MODELS, RERUN_CONNECTION_ID, connectionConfigSchema, modelLabel, type ConnectionSummary, type DiscoveredModel } from '@moldwright/contracts'
import { connectionConfigPath, connectionEnvPath, connectionsDir } from '../config/paths.js'
import { readEnvFile } from '../lib/env-file.js'
import { env } from '../config/env.js'
import { isCredentialRejected } from './credential-rejections.js'
import { claudeSignInLeft } from './claude-token.js'
import { readCliModels } from './cli-models.js'
import { readPlanLimits } from './plan-limits.js'
import { liveOpencodeProviderModels } from './opencode-catalog.js'
import { customDiscoveredModels } from './custom-catalog.js'
import { listsProviderModels, providerDiscoveredModels } from './provider-catalog.js'
import type { LoadedConnection } from './types.js'

export const CODEX_GENERATION_KEY = 'RERUN_INTERNAL_CODEX_GENERATION'

export function connectionExists(id: string): boolean {
    return existsSync(connectionConfigPath(id))
}

export async function loadConnectionFromDisk(id: string): Promise<LoadedConnection> {
    const config = connectionConfigSchema.parse(JSON.parse(await readFile(connectionConfigPath(id), 'utf8')))
    const { [CODEX_GENERATION_KEY]: codexGeneration, ...env } = await readEnvFile(connectionEnvPath(id))
    return { id, config, env, codexGeneration }
}

export async function listConnectionIds(): Promise<string[]> {
    const root = connectionsDir()
    if (!existsSync(root)) return []
    const entries = await readdir(root, { withFileTypes: true })
    return entries.filter(e => e.isDirectory() && connectionExists(e.name)).map(e => e.name)
}

export function isConnected(connection: LoadedConnection): boolean {
    if (connection.id === RERUN_CONNECTION_ID) {
        const { RERUN_HUB_BASE_URL, RERUN_API_KEY } = env()
        return !!RERUN_HUB_BASE_URL && !!RERUN_API_KEY
    }
    if (connection.config.provider === 'custom') return !!connection.config.baseUrl
    const key = CONNECTION_TOKEN_KEY[connection.config.provider]
    return !!key && !!connection.env[key]
}

export function toSummary(connection: LoadedConnection): ConnectionSummary {
    const credentialRejected = isCredentialRejected(connection.id)
    return {
        id: connection.id,
        ...connection.config,
        connected: !credentialRejected && isConnected(connection),
        credentialRejected,
        planLimits: readPlanLimits(connection.id),
        signIn: connection.config.provider === 'claude' ? claudeSignInLeft(connection) : null,
        cliModels: readCliModels(connection.id),
        providerModels: connection.config.provider === 'opencode' ? liveOpencodeProviderModels() : null,
        ...discoveredModelsOf(connection),
    }
}

type DiscoveredList = Pick<ConnectionSummary, 'discoveredModels' | 'discoveredModelsSource' | 'listsOwnModels'>

function listedBy(models: DiscoveredModel[] | null, source: NonNullable<ConnectionSummary['discoveredModelsSource']>, listsOwnModels: boolean): DiscoveredList {
    return { discoveredModels: models, discoveredModelsSource: models ? source : null, listsOwnModels }
}

function labelledModels(ids: string[]): DiscoveredModel[] {
    return ids.map(id => ({ id, label: modelLabel(id), contextWindow: null }))
}

function discoveredModelsOf(connection: LoadedConnection): DiscoveredList {
    const { provider } = connection.config
    const listsOwnModels = provider === 'custom' || provider === 'opencode' || provider === 'codex' || listsProviderModels(provider)
    if (provider === 'custom') return listedBy(customDiscoveredModels(connection.id), 'provider', listsOwnModels)
    const discovered = providerDiscoveredModels(connection.id)
    if (provider === 'opencode' || discovered?.length) return listedBy(discovered, 'provider', listsOwnModels)
    const cliModels = provider === 'codex' ? readCliModels(connection.id)?.models : undefined
    if (cliModels?.length) return listedBy(labelledModels(cliModels), 'cli', listsOwnModels)
    return listedBy(labelledModels(DEFAULT_CONNECTION_MODELS[provider]), 'engine_defaults', listsOwnModels)
}

import { mkdirSync } from 'node:fs'
import { workspaceDir } from '../config/paths.js'
import type { LoadedAgent } from './types.js'
import { readSharedEnvSync, SECRET_NAME, SHARED_NON_SECRET_KEYS } from './shared-env.js'
import { withoutEngineEnv } from '../lib/child-env.js'

export type AgentProcessEnv = { cwd: string; env: Record<string, string> }

export function sharedProcessEnv(): Record<string, string> {
    return readSharedEnvSync()
}

function sharedNonSecretEnv(): Record<string, string> {
    const shared = readSharedEnvSync()
    return Object.fromEntries(SHARED_NON_SECRET_KEYS.filter(key => shared[key] !== undefined && !SECRET_NAME.test(key)).map(key => [key, shared[key]!]))
}

export function agentProcessEnv(agent: Pick<LoadedAgent, 'id' | 'env' | 'config'>, labels?: Record<string, string>): AgentProcessEnv {
    const cwd = workspaceDir(agent.id)
    mkdirSync(cwd, { recursive: true })
    return { cwd, env: { ...sharedNonSecretEnv(), ...withoutEngineEnv(agent.env), ...labels, RERUN_WORKSPACE: cwd } }
}

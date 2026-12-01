import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { mcpDir, sharedEnvPath } from '../config/paths.js'
import { parseEnvFile, writeEnvFile } from '../lib/env-file.js'
import { withoutLoaderEnvKeys } from './env-policy.js'
import type { LoadedAgent } from './types.js'

export const SECRET_NAME = /(TOKEN|KEY|SECRET|PASSWORD|AUTH|COOKIE|DSN|DATABASE_URL)/i
const SECRET_ENV_NAME_RE = /^(?:AWS_|OPENAI_|ANTHROPIC_|GIT_SSH|GIT_CREDENTIAL_|GIT_CONFIG|MW_SBX_)|^(?:GIT_ASKPASS|SSH_ASKPASS|GOOGLE_APPLICATION_CREDENTIALS)$|(?:^|_)PAT$|PASSW|WEBHOOK/
export const SECRET_MIN_LENGTH = 8
export const SHARED_NON_SECRET_KEYS: readonly string[] = ['EVEROS_URL', 'EVEROS_USER_ID', 'EVEROS_APP', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL', 'GH_PROMPT_DISABLED', 'GH_NO_UPDATE_NOTIFIER']

export const isSecretEnvName = (name: string): boolean => SECRET_ENV_NAME_RE.test(name.toUpperCase()) || SECRET_NAME.test(name)

export function readSharedEnvSync(): Record<string, string> {
    return existsSync(sharedEnvPath()) ? parseEnvFile(readFileSync(sharedEnvPath(), 'utf8')) : {}
}

export async function writeSharedEnv(env: Record<string, string>): Promise<void> {
    await writeEnvFile(sharedEnvPath(), withoutLoaderEnvKeys(env, 'shared'))
}

const SHORT_SECRET_MIN_LENGTH = 4

const secretNamedValues = (env: Record<string, string>): string[] =>
    Object.entries(env)
        .filter(([name]) => isSecretEnvName(name))
        .map(([, value]) => value)

export function secretValuesOf(env: Record<string, string>): string[] {
    return secretNamedValues(env).filter(value => value.length >= SECRET_MIN_LENGTH)
}

function storedMcpSecrets(agentId: string): string[] {
    const dir = mcpDir(agentId)
    if (!existsSync(dir)) return []
    const values: string[] = []
    for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue
        try {
            const stored = JSON.parse(readFileSync(resolve(dir, name), 'utf8')) as Record<string, unknown>
            for (const field of ['accessToken', 'refreshToken', 'clientSecret']) {
                const value = stored[field]
                if (typeof value === 'string') values.push(value)
            }
        } catch {
            continue
        }
    }
    return values
}

export type SecretBearingAgent = Pick<LoadedAgent, 'id' | 'env'> & { resolved?: { connection?: { env?: Record<string, string> } | null } | null }

const sharedEnvValues = (): string[] =>
    Object.entries(readSharedEnvSync())
        .filter(([name]) => isSecretEnvName(name) || !SHARED_NON_SECRET_KEYS.includes(name))
        .map(([, value]) => value)

export function agentSecretValues(agent: SecretBearingAgent): string[] {
    const values = [...Object.values(agent.env), ...Object.values(agent.resolved?.connection?.env ?? {}), ...sharedEnvValues(), ...storedMcpSecrets(agent.id)]
    return [...new Set(values.filter(value => value.length >= SECRET_MIN_LENGTH))]
}

export function shortSecretValues(agent: SecretBearingAgent): string[] {
    const values = [...secretNamedValues(agent.env), ...secretNamedValues(agent.resolved?.connection?.env ?? {}), ...secretNamedValues(readSharedEnvSync()), ...storedMcpSecrets(agent.id)]
    return [...new Set(values.filter(value => value.length >= SHORT_SECRET_MIN_LENGTH && value.length < SECRET_MIN_LENGTH))]
}

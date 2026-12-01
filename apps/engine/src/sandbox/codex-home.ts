import { constants } from 'node:fs'
import { chmod, mkdir, open, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { RERUN_CONNECTION_ID } from '@moldwright/contracts'
import { codexAuthPath, pathSegment, sbxHomeDir } from '../config/paths.js'
import { withConnectionLock } from '../connections/lock.js'
import type { LoadedConnection } from '../connections/types.js'
import { prepareSandboxRoot } from '../datadir/permissions.js'
import { newId } from '../lib/ids.js'
import { SandboxUnavailableError } from './sandbox-exec.js'

const AGENT_HOME_MODE = 0o711
const SECRET_FILE_MODE = 0o600
const MAX_AUTH_BYTES = 65_536
const JSON_INDENT = 2
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const CODEX_CONFIG = 'cli_auth_credentials_store = "file"\n'

const codexAuthSchema = z
    .object({
        tokens: z.object({ id_token: z.string(), access_token: z.string(), refresh_token: z.string(), account_id: z.string().nullable() }).passthrough(),
        last_refresh: z.string(),
    })
    .passthrough()

type CodexAuth = z.infer<typeof codexAuthSchema>

type CodexConnection = Pick<LoadedConnection, 'id' | 'codexGeneration'> | null

const connectionIdOf = (connection: CodexConnection): string => connection?.id ?? RERUN_CONNECTION_ID

export const projectedCodexHome = (agentId: string, connectionId: string): string => resolve(sbxHomeDir(agentId), `codex-${pathSegment(connectionId, 'connection id')}`)

function parseAuth(raw: string): CodexAuth | null {
    try {
        return codexAuthSchema.safeParse(JSON.parse(raw)).data ?? null
    } catch {
        return null
    }
}

async function readAuth(path: string): Promise<CodexAuth | null> {
    const handle = await open(path, READ_FLAGS).catch(() => null)
    if (!handle) return null
    try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > MAX_AUTH_BYTES) return null
        return parseAuth(await handle.readFile('utf8'))
    } finally {
        await handle.close()
    }
}

async function writeSecret(path: string, content: string): Promise<void> {
    const tmp = `${path}.${newId()}.tmp`
    const handle = await open(tmp, 'wx', SECRET_FILE_MODE)
    try {
        await handle.writeFile(content, 'utf8')
        await handle.chmod(SECRET_FILE_MODE)
        await handle.sync()
    } finally {
        await handle.close()
    }
    try {
        await rename(tmp, path)
    } catch (err) {
        await rm(tmp, { force: true })
        throw err
    }
}

const refreshedLater = (projected: CodexAuth, current: CodexAuth): boolean => Date.parse(projected.last_refresh) > Date.parse(current.last_refresh)

async function writeBack(home: string, connectionAuth: string): Promise<void> {
    const [projected, current] = await Promise.all([readAuth(join(home, 'auth.json')), readAuth(connectionAuth)])
    if (!projected || !current || projected.tokens.account_id !== current.tokens.account_id || !refreshedLater(projected, current)) return
    const { id_token, access_token, refresh_token } = projected.tokens
    await writeSecret(connectionAuth, JSON.stringify({ ...current, tokens: { ...current.tokens, id_token, access_token, refresh_token }, last_refresh: projected.last_refresh }, null, JSON_INDENT))
}

async function ensureDir(path: string, mode?: number): Promise<void> {
    await mkdir(path, { mode }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err
    })
    if (mode !== undefined) await chmod(path, mode)
}

export async function ensureCodexHome(agentId: string, connection: CodexConnection): Promise<string> {
    const home = projectedCodexHome(agentId, connectionIdOf(connection))
    await ensureDir(sbxHomeDir(agentId), AGENT_HOME_MODE)
    await ensureDir(home)
    return home
}

export async function projectCodexHome(agentId: string, connection: CodexConnection): Promise<void> {
    const connectionId = connectionIdOf(connection)
    const home = projectedCodexHome(agentId, connectionId)
    const connectionAuth = codexAuthPath(connectionId, connection?.codexGeneration)
    await withConnectionLock(connectionId, async () => {
        await writeBack(home, connectionAuth)
        const current = await readAuth(connectionAuth)
        if (current) await writeSecret(join(home, 'auth.json'), JSON.stringify(current, null, JSON_INDENT))
        else await rm(join(home, 'auth.json'), { force: true })
        await writeSecret(join(home, 'config.toml'), CODEX_CONFIG)
    })
    if (!(await prepareSandboxRoot(home))) throw new SandboxUnavailableError('permissions_not_prepared')
}

export async function writeBackCodexHome(agentId: string, connection: CodexConnection): Promise<void> {
    const connectionId = connectionIdOf(connection)
    await withConnectionLock(connectionId, () => writeBack(projectedCodexHome(agentId, connectionId), codexAuthPath(connectionId, connection?.codexGeneration)))
}

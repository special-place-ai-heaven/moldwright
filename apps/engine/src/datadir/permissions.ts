import { execFile, spawn } from 'node:child_process'
import { constants, type Stats } from 'node:fs'
import { chmod, type FileHandle, lchown, lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { agentDataDbPath, agentDataDir, agentDir, agentEnvPath, agentsDir, codexAuthPath, codexGenerationsDir, codexHomeDir, configPath, connectionConfigPath, connectionDir, connectionEnvPath, connectionsDir, dataDir, dbPath, engineKeyPath, isPathSegment, mcpDir, reposDir, sbxHomeRoot, schedulesDir, sharedDir, sharedEnvPath, soulPath, systemDbPath, toolsDir, triggersDir, workDir, workspaceDir } from '../config/paths.js'
import { logger } from '../lib/logger.js'
import { configuredExtraRoots } from '../tools/builtin/filesystem.js'
import { COWORKER_GID, COWORKER_UID, engineUid, imageCoworkerPresent } from './coworker-user.js'
import { removePreparedRecord, writePreparedRecord } from './prepared-record.js'

const execFileAsync = promisify(execFile)

const SECRET_FILE_MODE = 0o600
const PRIVATE_DIR_MODE = 0o700
const TRAVERSE_ONLY_MODE = 0o711
const SHARED_ROOT_MODE = 0o2770
const SETFACL_BATCH = 200
const MODE_BITS = 0o7777
const GROUP_OR_OTHER_WRITE = 0o022
const O_PATH = 0o10000000
export const PINNED_DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const PINNED_ENTRY_FLAGS = O_PATH | constants.O_NOFOLLOW
const FIRST_CHILD_FD = 3
const STRIP_COWORKER_ARGS = ['-x', `u:${COWORKER_UID},d:u:${COWORKER_UID}`]

type PermissionRun = { failures: number }

const newRun = (): PermissionRun => ({ failures: 0 })

function runWarning(run: PermissionRun | undefined, fields: Record<string, unknown>, message: string): void {
    if (run) run.failures++
    logger.warn(fields, message)
}

export const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT'

const isRealDir = async (path: string): Promise<boolean> => (await lstat(path).catch(() => null))?.isDirectory() ?? false

export const containsPath = (outer: string, inner: string): boolean => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`)

export async function listDirOrEmpty(dir: string, run?: PermissionRun): Promise<string[]> {
    try {
        return await readdir(dir)
    } catch (err) {
        if (!isMissing(err)) runWarning(run, { dir, err: (err as Error).message }, 'data-dir migration: folder left unread')
        return []
    }
}

export async function chmodRegular(path: string, mode: number, kind: 'file' | 'dir', run?: PermissionRun): Promise<void> {
    try {
        const info = await lstat(path)
        if (kind === 'file' ? !info.isFile() : !info.isDirectory()) return
        await chmod(path, mode)
    } catch (err) {
        if (!isMissing(err)) runWarning(run, { path, err: (err as Error).message }, 'data-dir migration: mode left as is')
    }
}

async function listFolders(parent: string, run?: PermissionRun): Promise<string[]> {
    const folders: string[] = []
    for (const name of await listDirOrEmpty(parent, run)) {
        if (!isPathSegment(name)) continue
        if (await isRealDir(resolve(parent, name))) folders.push(name)
    }
    return folders
}

export const listAgentFolders = (run?: PermissionRun): Promise<string[]> => listFolders(agentsDir(), run)

export const listConnectionFolders = (run?: PermissionRun): Promise<string[]> => listFolders(connectionsDir(), run)

type DenyEntry = { path: string; mode: number; kind: 'file' | 'dir' }

const secretFile = (path: string): DenyEntry => ({ path, mode: SECRET_FILE_MODE, kind: 'file' })
const privateDir = (path: string): DenyEntry => ({ path, mode: PRIVATE_DIR_MODE, kind: 'dir' })

async function engineDenyList(run: PermissionRun): Promise<DenyEntry[]> {
    const tokens: string[] = []
    for (const name of await listDirOrEmpty(toolsDir(), run)) {
        const tool = resolve(toolsDir(), name)
        if (await isRealDir(tool)) tokens.push(resolve(tool, 'token'))
    }
    return [dbPath(), `${dbPath()}-wal`, `${dbPath()}-shm`, sharedEnvPath(), engineKeyPath(), ...tokens].map(secretFile)
}

async function connectionDenyList(run: PermissionRun): Promise<DenyEntry[]> {
    const entries = [privateDir(connectionsDir()), ...(await listDirOrEmpty(connectionsDir(), run)).map(name => secretFile(resolve(connectionsDir(), name)))]
    for (const id of await listConnectionFolders(run)) {
        entries.push(privateDir(connectionDir(id)), secretFile(connectionConfigPath(id)), secretFile(connectionEnvPath(id)))
        if (await isRealDir(codexHomeDir(id))) entries.push(privateDir(codexHomeDir(id)), secretFile(codexAuthPath(id)))
        const homes = codexGenerationsDir(id)
        if (!(await isRealDir(homes))) continue
        entries.push(privateDir(homes))
        for (const name of await listDirOrEmpty(homes, run)) {
            const home = resolve(homes, name)
            if (await isRealDir(home)) entries.push(privateDir(home), secretFile(resolve(home, 'auth.json')))
        }
    }
    return entries
}

async function agentDenyList(id: string, run: PermissionRun): Promise<DenyEntry[]> {
    const entries = [...[agentEnvPath(id), configPath(id), soulPath(id)].map(secretFile), ...[agentDataDir(id), triggersDir(id), schedulesDir(id), mcpDir(id)].map(privateDir)]
    if (await isRealDir(agentDataDir(id))) entries.push(secretFile(agentDataDbPath(id)), secretFile(systemDbPath(id)))
    if (await isRealDir(mcpDir(id))) {
        for (const name of await listDirOrEmpty(mcpDir(id), run)) {
            if (name.endsWith('.json')) entries.push(secretFile(resolve(mcpDir(id), name)))
        }
    }
    return entries
}

async function denyList(agents: string[], run: PermissionRun): Promise<DenyEntry[]> {
    const entries = [...(await engineDenyList(run)), ...(await connectionDenyList(run))]
    for (const id of agents) entries.push(...(await agentDenyList(id, run)))
    return entries
}

async function closeDenyList(entries: DenyEntry[], run: PermissionRun): Promise<void> {
    for (const { path, mode, kind } of entries) await chmodRegular(path, mode, kind, run)
}

async function setAcl(args: string[], paths: string[], scope: string, run: PermissionRun): Promise<void> {
    let failure: string | undefined
    for (let start = 0; start < paths.length; start += SETFACL_BATCH) {
        try {
            await execFileAsync('setfacl', ['-P', ...args, '--', ...paths.slice(start, start + SETFACL_BATCH)])
        } catch (err) {
            const { stderr, message } = err as { stderr?: string; message: string }
            failure ??= stderr?.trim() || message
        }
    }
    if (failure) runWarning(run, { path: scope, err: failure }, 'data-dir migration: access list left as is')
}

async function stripAccessLists(entries: DenyEntry[], run: PermissionRun): Promise<void> {
    const paths: string[] = []
    for (const { path } of entries) {
        const info = await lstat(path).catch(() => null)
        if (info?.isFile() || info?.isDirectory()) paths.push(path)
    }
    await setAcl(['-b'], paths, dataDir(), run)
}

type AccessAction = 'grant' | 'strip'

type AccessBatch = { args: string[]; handles: FileHandle[] }

type AccessWalk = { uid: number; scope: string; actionOf: (rel: string) => AccessAction; batches: Map<string, AccessBatch>; queued: number; hardlinks: number; run: PermissionRun }

export const pinnedPath = (handle: FileHandle, name?: string): string => (name === undefined ? `/proc/self/fd/${handle.fd}` : `/proc/self/fd/${handle.fd}/${name}`)

const grantArgs = (uid: number, dir: boolean): string[] => ['-m', dir ? `u:${uid}:rwX,u:${COWORKER_UID}:rwX,d:u:${uid}:rwX,d:u:${COWORKER_UID}:rwX` : `u:${uid}:rwX,u:${COWORKER_UID}:rwX`]

function setAclOnPinned(args: string[], fds: number[]): Promise<void> {
    return new Promise((done, fail) => {
        const child = spawn('setfacl', [...args, '--', ...fds.map((_, index) => `/proc/self/fd/${FIRST_CHILD_FD + index}`)], { stdio: ['ignore', 'ignore', 'pipe', ...fds] })
        let stderr = ''
        child.stderr!.on('data', (chunk: Buffer) => {
            stderr += chunk.toString()
        })
        child.on('error', fail)
        child.on('close', code => (code === 0 ? done() : fail(new Error(stderr.trim() || `setfacl exited with ${code}`))))
    })
}

async function applyQueued(walk: AccessWalk): Promise<void> {
    for (const { args, handles } of walk.batches.values()) {
        try {
            await setAclOnPinned(args, handles.map(handle => handle.fd))
        } catch (err) {
            runWarning(walk.run, { path: walk.scope, err: (err as Error).message }, 'access list left as is')
        } finally {
            await Promise.all(handles.map(handle => handle.close()))
        }
    }
    walk.batches.clear()
    walk.queued = 0
}

async function queueAccess(walk: AccessWalk, args: string[], handle: FileHandle): Promise<void> {
    const key = args.join(' ')
    const batch = walk.batches.get(key)
    if (batch) batch.handles.push(handle)
    else walk.batches.set(key, { args, handles: [handle] })
    walk.queued++
    if (walk.queued >= SETFACL_BATCH) await applyQueued(walk)
}

async function queueEntry(walk: AccessWalk, handle: FileHandle, info: Stats, rel: string): Promise<void> {
    const action = walk.actionOf(rel)
    if (action !== 'grant') return queueAccess(walk, STRIP_COWORKER_ARGS, handle)
    if (info.isDirectory() || info.nlink === 1) return queueAccess(walk, grantArgs(walk.uid, info.isDirectory()), handle)
    walk.hardlinks++
    await handle.close()
}

async function walkDir(walk: AccessWalk, dir: FileHandle, rel: string): Promise<void> {
    let names: string[]
    try {
        names = await readdir(pinnedPath(dir))
    } catch (err) {
        runWarning(walk.run, { path: walk.scope, err: (err as Error).message }, 'folder left unread')
        return
    }
    for (const name of names) {
        const child = await open(pinnedPath(dir, name), PINNED_ENTRY_FLAGS).catch((err: unknown) => {
            if (!isMissing(err)) runWarning(walk.run, { path: walk.scope, err: (err as Error).message }, 'entry left unread')
            return null
        })
        if (!child) continue
        const info = await child.stat()
        const childRel = rel ? `${rel}/${name}` : name
        if (info.uid === COWORKER_UID || !(info.isDirectory() || info.isFile())) {
            await child.close()
            continue
        }
        if (info.isDirectory()) await walkDir(walk, child, childRel)
        await queueEntry(walk, child, info, childRel)
    }
}

async function walkAccess(root: FileHandle, scope: string, uid: number, actionOf: AccessWalk['actionOf'], run: PermissionRun): Promise<void> {
    const walk: AccessWalk = { uid, scope, actionOf, batches: new Map(), queued: 0, hardlinks: 0, run }
    try {
        await walkDir(walk, root, '')
        await queueEntry(walk, root, await root.stat(), '')
        await applyQueued(walk)
    } finally {
        await Promise.all([...walk.batches.values()].flatMap(batch => batch.handles.map(handle => handle.close())))
    }
    if (walk.hardlinks > 0) logger.warn({ path: scope, hardlinks: walk.hardlinks }, 'files with several links left without access entries')
}

async function openPinnedDir(path: string, run: PermissionRun): Promise<FileHandle | null> {
    try {
        return await open(path, PINNED_DIR_FLAGS)
    } catch (err) {
        const { code } = err as NodeJS.ErrnoException
        if (code !== 'ENOENT' && code !== 'ELOOP' && code !== 'ENOTDIR') runWarning(run, { path, err: (err as Error).message }, 'folder left as is')
        return null
    }
}

async function shareRoot(path: string, handle: FileHandle, run: PermissionRun): Promise<void> {
    try {
        await lchown(path, -1, COWORKER_GID)
    } catch (err) {
        runWarning(run, { path, err: (err as Error).message }, 'group left as is')
    }
    try {
        await handle.chmod(SHARED_ROOT_MODE)
    } catch (err) {
        runWarning(run, { path, err: (err as Error).message }, 'mode left as is')
    }
}

async function openSharedRoot(root: string, uid: number, run: PermissionRun): Promise<void> {
    const handle = await openPinnedDir(root, run)
    if (!handle) return
    try {
        await shareRoot(root, handle, run)
        await walkAccess(handle, root, uid, () => 'grant', run)
    } finally {
        await handle.close()
    }
}

async function closeExtraRoot(root: string, uid: number, run: PermissionRun): Promise<void> {
    if (containsPath(root, resolve(dataDir()))) {
        logger.warn({ path: root }, 'data-dir migration: an extra root holds the data dir, left as is')
        return
    }
    const handle = await openPinnedDir(root, run)
    if (!handle) return
    try {
        await walkAccess(handle, root, uid, () => 'strip', run)
    } finally {
        await handle.close()
    }
    for (const path of [root, ...(await listFolders(root, run)).map(name => resolve(root, name))]) {
        if ((await lstat(path).catch(() => null))?.uid !== COWORKER_UID) await chmodRegular(path, TRAVERSE_ONLY_MODE, 'dir', run)
    }
}

async function settleWorkDirs(run: PermissionRun): Promise<void> {
    for (const dir of [workDir(), sbxHomeRoot()]) {
        try {
            await mkdir(dir, { mode: TRAVERSE_ONLY_MODE })
            await chmod(dir, TRAVERSE_ONLY_MODE)
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') runWarning(run, { path: dir, err: (err as Error).message }, 'data-dir migration: folder not created')
        }
    }
    for (const dir of [workDir(), reposDir(), sbxHomeRoot()]) {
        if (!(await isRealDir(dir))) continue
        await setAcl(STRIP_COWORKER_ARGS, [dir], dir, run)
        const { mode } = await lstat(dir)
        if (mode & GROUP_OR_OTHER_WRITE) await chmodRegular(dir, mode & MODE_BITS & ~GROUP_OR_OTHER_WRITE, 'dir', run)
    }
}

async function writeRecordOf(dataVersion: number): Promise<boolean> {
    try {
        await writePreparedRecord(dataVersion)
        return true
    } catch (err) {
        logger.warn({ err: (err as Error).message }, 'data-dir migration: sandbox-prepared record not written')
        return false
    }
}

export async function prepareDataDirPermissions(dataVersion: number): Promise<boolean> {
    await removePreparedRecord()
    const run = newRun()
    const uid = engineUid()
    const coworker = await imageCoworkerPresent()
    const agents = await listAgentFolders(run)
    const secrets = await denyList(agents, run)
    await closeDenyList(secrets, run)
    for (const dir of [dataDir(), agentsDir(), ...agents.map(id => agentDir(id))]) await chmodRegular(dir, TRAVERSE_ONLY_MODE, 'dir', run)
    await settleWorkDirs(run)
    for (const root of configuredExtraRoots()) await closeExtraRoot(root, uid, run)
    if (coworker) {
        for (const root of [...agents.map(id => workspaceDir(id)), sharedDir()]) await openSharedRoot(root, uid, run)
    } else {
        logger.warn('data-dir migration: sandbox user absent, shared roots left as they are')
    }
    await stripAccessLists(secrets, run)
    await closeDenyList(secrets, run)
    if (!coworker || run.failures > 0) return false
    return writeRecordOf(dataVersion)
}

async function sandboxRootRefusal(root: string, secrets: DenyEntry[]): Promise<string | null> {
    if (containsPath(root, resolve(dataDir()))) return 'it is the data dir or holds it'
    if (secrets.some(entry => containsPath(root, entry.path))) return 'it holds a data-dir secret'
    if (!(await isRealDir(root)) || (await realpath(root).catch(() => null)) !== root) return 'it is not a real directory'
    if (!(await imageCoworkerPresent())) return 'the sandbox user is absent'
    return null
}

async function prepareRoot(root: string): Promise<boolean> {
    const run = newRun()
    const secrets = await denyList(await listAgentFolders(run), run)
    const refusal = await sandboxRootRefusal(root, secrets)
    if (refusal) {
        logger.warn({ path: root, reason: refusal }, 'sandbox root: left as is')
        return false
    }
    await openSharedRoot(root, engineUid(), run)
    await stripAccessLists(secrets, run)
    await closeDenyList(secrets, run)
    return run.failures === 0
}

export async function prepareSandboxRoot(root: string): Promise<boolean> {
    try {
        return await prepareRoot(resolve(root))
    } catch (err) {
        logger.warn({ path: root, err: (err as Error).message }, 'sandbox root: left as is')
        return false
    }
}

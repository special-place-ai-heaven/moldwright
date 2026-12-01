import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'
import { vi } from 'vitest'

const EXECUTABLE = 0o755
const dataDir = mkdtempSync(resolve(tmpdir(), 'rerun-prepare-root-'))
process.env.RERUN_DATA_DIR = dataDir
delete process.env.RERUN_FS_EXTRA_ROOTS
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-prepare-root-bin-'))
writeFileSync(resolve(fakeBin, 'getent'), `#!/bin/sh\nfile="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2\n`, { mode: EXECUTABLE })
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`

const seams = vi.hoisted(() => ({ beforeSetfacl: undefined as (() => void) | undefined, coworkerIno: undefined as number | undefined }))

function fireBeforeSetfacl(file: unknown) {
    const hook = seams.beforeSetfacl
    if (file !== 'setfacl' || !hook) return
    seams.beforeSetfacl = undefined
    hook()
}

vi.mock('node:child_process', async importOriginal => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    const { promisify } = await import('node:util')
    const execFile = (...args: Parameters<typeof actual.execFile>) => {
        fireBeforeSetfacl(args[0])
        return actual.execFile(...args)
    }
    const execFileAsync = (...args: Parameters<typeof actual.execFile>) => {
        fireBeforeSetfacl(args[0])
        return (promisify(actual.execFile) as (...rest: unknown[]) => Promise<unknown>)(...args)
    }
    const spawn = (...args: Parameters<typeof actual.spawn>) => {
        fireBeforeSetfacl(args[0])
        return actual.spawn(...args)
    }
    return { ...actual, execFile: Object.assign(execFile, { [promisify.custom]: execFileAsync }), spawn }
})

vi.mock('node:fs/promises', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs/promises')>()
    const open = async (...args: Parameters<typeof actual.open>) => {
        const handle = await actual.open(...args)
        const stat = handle.stat.bind(handle)
        handle.stat = (async (options?: Parameters<typeof stat>[0]) => {
            const info = await stat(options)
            if (seams.coworkerIno !== undefined && info.ino === seams.coworkerIno) info.uid = COWORKER_UID
            return info
        }) as typeof handle.stat
        return handle
    }
    return { ...actual, lchown: async () => {}, open }
})

function setAccounts(passwd: string, group: string) {
    writeFileSync(resolve(fakeBin, 'passwd'), passwd)
    writeFileSync(resolve(fakeBin, 'group'), group)
}

const { beforeEach, describe, expect, it } = await import('vitest')
const { chmod, link, mkdir, rm, stat, symlink, writeFile } = await import('node:fs/promises')
const { renameSync, symlinkSync } = await import('node:fs')
const { execFileSync, spawnSync } = await import('node:child_process')
const { agentDir, agentEnvPath, agentsDir, configPath, sharedEnvPath, workspaceDir } = await import('../config/paths.js')
const { prepareSandboxRoot } = await import('./permissions.js')

const COWORKER_UID = 10002
const OPEN_MODE = 0o755
const SECRET_MODE = 0o600
const PLANTED_MODE = 0o644
const MODE_BITS = 0o7777
const SHARED_ROOT_MODE = 0o2770
const aclTools = spawnSync('getfacl', ['--version']).status === 0
const workspace = workspaceDir('alpha')
const nested = resolve(workspace, 'sub')
const nestedFile = resolve(nested, 'notes.md')
const outsideFile = resolve(dataDir, 'outside.md')
const insideLink = resolve(workspace, 'outside-link')
const hardlink = resolve(workspace, 'hl-shared.env')
const outsideDir = resolve(dataDir, 'outside-dir')
const outsideNotes = resolve(outsideDir, 'notes.md')
const movedDir = resolve(dataDir, 'moved-sub')

const mode = async (path: string) => (await stat(path)).mode & MODE_BITS
const coworkerEntry = (entry: string) => entry.startsWith('user:10002') || entry.startsWith('default:user:10002')

function aclEntries(path: string): string[] {
    return execFileSync('getfacl', ['-p', '-n', path], { encoding: 'utf8' }).split('\n').map(line => line.split('\t')[0]!)
}

beforeEach(async () => {
    seams.beforeSetfacl = undefined
    seams.coworkerIno = undefined
    await rm(outsideDir, { recursive: true, force: true })
    await rm(movedDir, { recursive: true, force: true })
    setAccounts('coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n', 'coworker:x:10002:\n')
    await rm(agentsDir(), { recursive: true, force: true })
    await rm(outsideFile, { force: true })
    await rm(sharedEnvPath(), { force: true })
    await mkdir(nested, { recursive: true })
    await chmod(workspace, OPEN_MODE)
    await writeFile(configPath('alpha'), JSON.stringify({ name: 'alpha' }), 'utf8')
    await writeFile(agentEnvPath('alpha'), 'B=2\n', 'utf8')
    await writeFile(sharedEnvPath(), 'A=1\n', { mode: PLANTED_MODE })
    await chmod(sharedEnvPath(), PLANTED_MODE)
})

describe('prepareSandboxRoot', () => {
    it.each([
        ['the data dir', () => dataDir],
        ['an ancestor of the data dir', () => resolve(dataDir, '..')],
        ['an agent folder holding its secrets', () => agentDir('alpha')],
    ])('refuses %s and leaves it as it is', async (_name, root) => {
        const before = await mode(root())
        expect(await prepareSandboxRoot(root())).toBe(false)
        expect(await mode(root())).toBe(before)
    })

    it('refuses a symlink to a workspace', async () => {
        const linkRoot = resolve(agentDir('alpha'), 'workspace-link')
        await symlink(workspace, linkRoot)
        expect(await prepareSandboxRoot(linkRoot)).toBe(false)
        expect(await mode(workspace)).toBe(OPEN_MODE)
    })

    it('refuses when uid 10002 is not the image coworker, and leaves the mode as it is', async () => {
        setAccounts('alice:x:10002:10002::/home/alice:/bin/bash\n', 'alice:x:10002:\n')
        expect(await prepareSandboxRoot(workspace)).toBe(false)
        expect(await mode(workspace)).toBe(OPEN_MODE)
    })

    it('opens a new workspace to the coworker and keeps the secrets closed', async () => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        await writeFile(nestedFile, 'notes', 'utf8')
        await writeFile(outsideFile, 'outside', 'utf8')
        await symlink(outsideFile, insideLink)
        await link(sharedEnvPath(), hardlink)
        execFileSync('setfacl', ['-m', 'u:10002:r', sharedEnvPath()])

        expect(await prepareSandboxRoot(workspace)).toBe(true)

        expect(await mode(workspace)).toBe(SHARED_ROOT_MODE)
        expect(aclEntries(workspace)).toContain('user:10002:rwx')
        expect(aclEntries(nested)).toEqual(expect.arrayContaining(['user:10002:rwx', 'default:user:10002:rwx']))
        expect(aclEntries(nestedFile)).toContain('user:10002:rw-')
        expect(aclEntries(outsideFile).filter(coworkerEntry)).toEqual([])
        expect(aclEntries(hardlink).filter(coworkerEntry)).toEqual([])
        expect(aclEntries(sharedEnvPath()).filter(coworkerEntry)).toEqual([])
        expect(await mode(sharedEnvPath())).toBe(SECRET_MODE)
    })

    it('changes only the entries it walked when a folder is swapped for a symlink before the access lists are set', async () => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        await writeFile(nestedFile, 'notes', 'utf8')
        await mkdir(outsideDir, { recursive: true })
        await writeFile(outsideNotes, 'outside', 'utf8')
        let swapped = false
        seams.beforeSetfacl = () => {
            renameSync(nested, movedDir)
            symlinkSync(outsideDir, nested)
            swapped = true
        }

        await prepareSandboxRoot(workspace)

        expect(swapped).toBe(true)
        expect(aclEntries(outsideDir).filter(coworkerEntry)).toEqual([])
        expect(aclEntries(outsideNotes).filter(coworkerEntry)).toEqual([])
    })

    it('skips an entry the coworker owns without counting a failure', async () => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        const owned = resolve(nested, 'owned.md')
        await writeFile(nestedFile, 'notes', 'utf8')
        await writeFile(owned, 'owned', 'utf8')
        seams.coworkerIno = (await stat(owned)).ino

        expect(await prepareSandboxRoot(workspace)).toBe(true)

        expect(aclEntries(nestedFile)).toContain('user:10002:rw-')
        expect(aclEntries(owned).filter(coworkerEntry)).toEqual([])
    })
})

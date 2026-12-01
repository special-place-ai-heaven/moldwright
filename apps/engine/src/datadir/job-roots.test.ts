import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'
import { vi } from 'vitest'

const EXECUTABLE = 0o755
const dataDir = mkdtempSync(resolve(tmpdir(), 'rerun-job-roots-'))
const workTree = resolve(dataDir, 'work', 'wt')
process.env.RERUN_DATA_DIR = dataDir
process.env.RERUN_FS_EXTRA_ROOTS = workTree
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-job-roots-bin-'))
writeFileSync(resolve(fakeBin, 'getent'), `#!/bin/sh\nfile="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2\n`, { mode: EXECUTABLE })
writeFileSync(resolve(fakeBin, 'passwd'), 'coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n')
writeFileSync(resolve(fakeBin, 'group'), 'coworker:x:10002:\n')
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`

vi.mock('node:fs/promises', async importOriginal => ({ ...(await importOriginal<typeof import('node:fs/promises')>()), lchown: async () => {} }))

const { beforeEach, describe, expect, it } = await import('vitest')
const { lstat, mkdir, readFile, rm, stat, symlink, writeFile } = await import('node:fs/promises')
const { execFileSync, spawnSync } = await import('node:child_process')
const { agentsDir, configPath, dataVersionPath, sharedEnvPath, workspaceDir } = await import('../config/paths.js')
const { raw } = await import('../db/client.js')
const { prepareDataDir } = await import('./ladder.js')
const { prepareJobTree } = await import('./permissions.js')
const { writeDataVersion } = await import('./version.js')

const PERMISSIONS_VERSION = 11
const GRANTING_VERSION = 10
const PRE_PERMISSIONS_VERSION = 9
const FRESH = 0
const TRAVERSE_ONLY = 0o711
const MODE_BITS = 0o7777
const GROUP_OR_OTHER_WRITE = 0o022
const aclTools = spawnSync('getfacl', ['--version']).status === 0
const workDir = resolve(dataDir, 'work')
const sbxHome = resolve(dataDir, 'sbx-home')
const folder = resolve(workTree, 'acme+app')
const job = resolve(folder, '12-fix')
const notes = resolve(job, 'notes.md')
const gitDir = resolve(job, '.git')
const exclude = resolve(gitDir, 'info', 'exclude')
const lockedGitPaths = ['config', 'hooks', 'info', 'objects/info'].map(path => resolve(gitDir, path))

const mode = async (path: string) => (await stat(path)).mode & MODE_BITS
const coworkerEntries = (path: string) =>
    execFileSync('getfacl', ['-p', '-n', '--omit-header', path], { encoding: 'utf8' })
        .split('\n')
        .filter(entry => entry.startsWith('user:10002:') || entry.startsWith('default:user:10002:'))

async function jobDataDir(version: number) {
    await raw().execute('SELECT 1')
    await writeFile(sharedEnvPath(), 'A=1\n', 'utf8')
    await mkdir(workspaceDir('alpha'), { recursive: true })
    await writeFile(configPath('alpha'), JSON.stringify({ name: 'alpha' }), 'utf8')
    await mkdir(resolve(gitDir, 'objects'), { recursive: true })
    await mkdir(resolve(gitDir, 'info'))
    await writeFile(notes, 'notes', 'utf8')
    await writeFile(resolve(gitDir, 'config'), '[core]\n', 'utf8')
    await writeFile(exclude, '', 'utf8')
    if (version > FRESH) await writeDataVersion(version)
}

function grantStaleEntries() {
    execFileSync('setfacl', ['-m', 'u:10002:rwx,d:u:10002:rwx', workDir, workTree, folder, job, gitDir])
    execFileSync('setfacl', ['-m', 'u:10002:rw', notes, exclude])
}

beforeEach(async () => {
    await rm(dataVersionPath(), { force: true })
    await rm(resolve(dataDir, 'sandbox-prepared.json'), { force: true })
    await rm(agentsDir(), { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
    await rm(sbxHome, { recursive: true, force: true })
})

describe('job-scoped sandbox roots', () => {
    it.each([
        ['a fresh data dir', FRESH],
        ['a v9 data dir', PRE_PERMISSIONS_VERSION],
        ['a v10 data dir that granted the extra root', GRANTING_VERSION],
    ])('closes the extra root of %s to the coworker, down to the job trees', async (_name, version) => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        await jobDataDir(version)
        if (version === GRANTING_VERSION) grantStaleEntries()

        await prepareDataDir()

        for (const path of [workDir, workTree, folder, job, notes, gitDir]) expect(coworkerEntries(path), path).toEqual([])
        expect(await mode(workTree)).toBe(TRAVERSE_ONLY)
        expect(await mode(folder)).toBe(TRAVERSE_ONLY)
        expect((await mode(workDir)) & GROUP_OR_OTHER_WRITE).toBe(0)
        expect(await mode(sbxHome)).toBe(TRAVERSE_ONLY)
        expect(JSON.parse(await readFile(resolve(dataDir, 'sandbox-prepared.json'), 'utf8'))).toMatchObject({ dataVersion: PERMISSIONS_VERSION })
    })

    it('grants a job tree per spawn, except the git paths the sandbox binds read-only', async () => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        await jobDataDir(GRANTING_VERSION)
        grantStaleEntries()
        await prepareDataDir()
        execFileSync('setfacl', ['-m', 'u:10002:rw', exclude])

        expect(await prepareJobTree(job)).toEqual({ ok: true })

        for (const path of [job, gitDir, resolve(gitDir, 'objects')]) expect(coworkerEntries(path), path).toEqual(['user:10002:rwx', 'default:user:10002:rwx'])
        expect(coworkerEntries(notes)).toEqual(['user:10002:rw-'])
        for (const path of [...lockedGitPaths, exclude]) expect(coworkerEntries(path), path).toEqual([])
        for (const path of lockedGitPaths.slice(1)) expect((await lstat(path)).isDirectory(), path).toBe(true)
        for (const path of [workTree, folder]) {
            expect(coworkerEntries(path), path).toEqual([])
            expect(await mode(path), path).toBe(TRAVERSE_ONLY)
        }
    })

    it.each<[string, () => Promise<string>, string | undefined]>([
        [
            'a gitlink .git',
            async () => {
                await rm(gitDir, { recursive: true })
                await writeFile(gitDir, 'gitdir: /elsewhere\n', 'utf8')
                return job
            },
            'legacy worktree',
        ],
        [
            'a folder without .git',
            async () => {
                await rm(gitDir, { recursive: true })
                return job
            },
            'not a git checkout',
        ],
        ['a folder one level too high', async () => folder, undefined],
        [
            'a symlink to a job',
            async () => {
                const link = resolve(folder, '13-link')
                await symlink(job, link)
                return link
            },
            undefined,
        ],
    ])('refuses %s and grants nothing', async (_name, plant, reason) => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        await jobDataDir(PERMISSIONS_VERSION)
        const target = await plant()

        const result = await prepareJobTree(target)

        expect(result.ok).toBe(false)
        if (reason) expect(result).toEqual({ ok: false, reason })
        expect(result.ok ? '' : result.reason).not.toContain(dataDir)
        for (const path of [job, notes, folder]) expect(coworkerEntries(path), path).toEqual([])
    })
})

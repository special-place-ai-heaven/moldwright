import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type { SandboxStatus } from '@moldwright/contracts'
import { dataDir, reposDir, sbxHomeRoot, workDir } from '../config/paths.js'
import { nowIso } from '../lib/ids.js'
import { configuredExtraRoots } from '../tools/builtin/filesystem.js'
import { COWORKER_UID, engineUid, imageCoworkerPresent } from '../datadir/coworker-user.js'
import { containsPath } from '../datadir/permissions.js'
import { preparedRecordProblem } from '../datadir/prepared-record.js'
import { secretProbeTargets } from './probe.js'
import { runSandboxSelftest, runSecretProbe } from './selftest.js'

type Check = typeof runSandboxSelftest

type CheckedUnavailable = Extract<SandboxStatus, { available: false; checkedAt: string }>

const SANDBOX_DATA_ROOT = '/data'
const EGRESS_DIR = '/run/mw-sbx'
const EGRESS_DIR_MODE = 0o711
const MODE_BITS = 0o7777
const GROUP_OR_OTHER_WRITE = 0o022

const execFileAsync = promisify(execFile)

export const probeSecrets: Check = async () => runSecretProbe({ targets: await secretProbeTargets() })

let status: SandboxStatus = { available: false, code: 'selftest_pending', reason: 'the sandbox selftest has not run', checkedAt: null }

export const sandboxStatus = (): SandboxStatus => status

const unavailable = (code: CheckedUnavailable['code'], reason: string): CheckedUnavailable => ({ available: false, code, reason, checkedAt: nowIso() })

async function grantsCoworker(path: string): Promise<boolean> {
    const { stdout } = await execFileAsync('getfacl', ['-p', '-n', '--omit-header', '--', path])
    return stdout.split('\n').some(line => line.startsWith(`user:${COWORKER_UID}:`) || line.startsWith(`default:user:${COWORKER_UID}:`))
}

async function workFolderProblem(current: string): Promise<string | null> {
    for (const path of [workDir(), reposDir(), sbxHomeRoot(), ...configuredExtraRoots().filter(root => containsPath(current, root))]) {
        const info = await lstat(path).catch(() => null)
        if (!info) continue
        if (!info.isDirectory()) return 'a sandbox work folder is not a real directory'
        if (info.mode & GROUP_OR_OTHER_WRITE) return 'a sandbox work folder is writable by other users'
        const granted = await grantsCoworker(path).catch(() => null)
        if (granted === null) return 'the access entries of a sandbox work folder cannot be read'
        if (granted) return 'a sandbox work folder grants the coworker access'
    }
    return null
}

async function egressDirReady(path: string): Promise<boolean> {
    const info = await lstat(path).catch(() => null)
    return !!info?.isDirectory() && info.uid === engineUid() && (info.mode & MODE_BITS) === EGRESS_DIR_MODE
}

async function checkSandbox(dataRoot: string, egressDir: string, selftest: Check, probe: Check): Promise<SandboxStatus> {
    const current = dataDir()
    if (current !== dataRoot) return unavailable('data_dir_unsupported', `the data dir is not ${SANDBOX_DATA_ROOT}`)
    if (configuredExtraRoots().some(root => containsPath(root, resolve(current)))) return unavailable('data_dir_unsupported', 'an extra root holds the data dir')
    if (!(await imageCoworkerPresent())) return unavailable('coworker_absent', 'the image coworker user is absent')
    const problem = (await workFolderProblem(resolve(current))) ?? (await preparedRecordProblem())
    if (problem !== null) return unavailable('permissions_not_prepared', problem)
    if (!(await egressDirReady(egressDir))) return unavailable('selftest_failed', 'the egress directory is not set up')
    const result = await selftest()
    if (!result.passed) return unavailable(result.code, result.reason)
    const secrets = await probe()
    if (!secrets.passed) return unavailable(secrets.code, secrets.reason)
    return { available: true, checkedAt: nowIso() }
}

export async function computeSandboxStatus({ dataRoot = SANDBOX_DATA_ROOT, egressDir = EGRESS_DIR, selftest = runSandboxSelftest, probe = probeSecrets }: { dataRoot?: string; egressDir?: string; selftest?: Check; probe?: Check } = {}): Promise<SandboxStatus> {
    status = { available: false, code: 'selftest_running', reason: 'the sandbox selftest is running', checkedAt: null }
    status = await checkSandbox(dataRoot, egressDir, selftest, probe).catch((err: unknown) => unavailable('selftest_failed', err instanceof Error ? err.message : String(err)))
    return status
}

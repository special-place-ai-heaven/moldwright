import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'

const EXECUTABLE = 0o755
const dataRoot = mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-status-'))
process.env.RERUN_DATA_DIR = dataRoot
delete process.env.RERUN_FS_EXTRA_ROOTS
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-status-bin-'))
writeFileSync(resolve(fakeBin, 'getent'), `#!/bin/sh\nfile="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2\n`, { mode: EXECUTABLE })
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`

function setAccounts(passwd: string, group: string) {
    writeFileSync(resolve(fakeBin, 'passwd'), passwd)
    writeFileSync(resolve(fakeBin, 'group'), group)
}

const { beforeEach, describe, expect, it, vi } = await import('vitest')
const { chmod, mkdir, rm, symlink, writeFile } = await import('node:fs/promises')
const { execFileSync, spawnSync } = await import('node:child_process')
const { sandboxRefusalSchema, sandboxReasonSchema, sandboxStatusSchema } = await import('@moldwright/contracts')
const { runSecretProbe } = await import('./selftest.js')
const { logger } = await import('../lib/logger.js')
const { secretProbeTargets } = await import('./probe.js')
const { requestEnv } = await import('./sandbox-env.js')

type StatusModule = typeof import('./status.js')
type Selftest = NonNullable<NonNullable<Parameters<StatusModule['computeSandboxStatus']>[0]>['selftest']>
type SelftestResult = Awaited<ReturnType<Selftest>>
type FailureCode = Extract<SelftestResult, { passed: false }>['code']

const COWORKER_UID = 10002
const PERMISSIONS_VERSION = 11
const NEXT_SCHEMA = 2
const SECRET_MODE = 0o600
const READABLE_MODE = 0o644
const recordPath = resolve(dataRoot, 'sandbox-prepared.json')
const elsewhere = resolve(dataRoot, 'elsewhere.json')
const uid = process.getuid!()
const TRAVERSE_ONLY = 0o711
const LISTABLE = 0o755
const GROUP_WRITABLE = 0o775
const aclTools = spawnSync('getfacl', ['--version']).status === 0
const egressDir = mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-status-egress-'))
const workDir = resolve(dataRoot, 'work')
const reposDir = resolve(workDir, 'repos')
const sbxHome = resolve(dataRoot, 'sbx-home')
const workTree = resolve(workDir, 'wt')
const outsideDir = resolve(dataRoot, 'outside-dir')

const validRecord = () => ({ schema: 1, dataVersion: PERMISSIONS_VERSION, engineUid: uid, coworkerUid: COWORKER_UID, preparedAt: '2026-12-01T00:00:00.000Z', commit: null })

async function writeRecord(body: unknown, mode = SECRET_MODE) {
    await rm(recordPath, { force: true })
    await writeFile(recordPath, typeof body === 'string' ? body : JSON.stringify(body), { mode })
    await chmod(recordPath, mode)
}

const probeLauncher = (name: string, body: string): string => {
    const path = resolve(fakeBin, name)
    writeFileSync(path, `#!/bin/sh\nshift\n${body}\n`, { mode: EXECUTABLE })
    return path
}
const passthroughLauncher = probeLauncher('launcher-passthrough', 'unset MW_SBX_SPEC\nexec "$@"')
const leakingLauncher = probeLauncher('launcher-leaking', 'unset MW_SBX_SPEC\nPROBE_LEAK_TOKEN=1 exec "$@"')
const verifiedLauncher = (count: string): string => probeLauncher(`launcher-verified-${count}`, `unset MW_SBX_SPEC\nMW_SBX_VERIFIED='${count}' exec "$@"`)
const refusingLauncher = probeLauncher('launcher-refusing', `echo 'mw-sbx: refused: spec: bind is shadowed by a later bind: /x' >&2\nexit 125`)
const SECRETS_REASON = 'a data-dir secret is visible in the sandbox'

const passing: Selftest = async () => ({ passed: true, output: [] })
const failing = (code: FailureCode): Selftest => async () => ({ passed: false, code, reason: `fake ${code}`, output: [] })

function checked(status: unknown) {
    const parsed = sandboxStatusSchema.parse(status)
    if (parsed.checkedAt !== null) expect(new Date(parsed.checkedAt).toISOString()).toBe(parsed.checkedAt)
    return parsed
}

let status: StatusModule

async function freshStatus(extraRoots?: string): Promise<StatusModule> {
    if (extraRoots === undefined) delete process.env.RERUN_FS_EXTRA_ROOTS
    else process.env.RERUN_FS_EXTRA_ROOTS = extraRoots
    vi.resetModules()
    return await import('./status.js')
}

beforeEach(async () => {
    await chmod(egressDir, TRAVERSE_ONLY)
    for (const path of [workDir, sbxHome, outsideDir]) await rm(path, { recursive: true, force: true })
    setAccounts('coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n', 'coworker:x:10002:\n')
    await rm(recordPath, { force: true })
    await rm(elsewhere, { force: true })
    status = await freshStatus()
})

describe('sandboxStatus', () => {
    it('starts with a pending selftest and no check time', () => {
        expect(checked(status.sandboxStatus())).toEqual({ available: false, code: 'selftest_pending', reason: 'the sandbox selftest has not run', checkedAt: null })
    })
})

describe('computeSandboxStatus', () => {
    it('refuses a data dir that is not the sandbox data root', async () => {
        await writeRecord(validRecord())
        const selftest = vi.fn(passing)
        const result = checked(await status.computeSandboxStatus({ dataRoot: resolve(dataRoot, 'other'), selftest }))
        expect(result).toMatchObject({ available: false, code: 'data_dir_unsupported' })
        expect(result.available ? '' : result.reason).not.toContain(dataRoot)
        expect(selftest).not.toHaveBeenCalled()
        expect(status.sandboxStatus()).toEqual(result)
    })

    it.each([
        ['is the data dir', dataRoot],
        ['holds the data dir', resolve(dataRoot, '..')],
    ])('refuses an extra root that %s, naming no host path', async (_name, root) => {
        await writeRecord(validRecord())
        status = await freshStatus(root)
        const result = checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing }))
        expect(result).toMatchObject({ available: false, code: 'data_dir_unsupported' })
        expect(result.available ? '' : result.reason).not.toContain(dataRoot)
        expect(result.available ? '' : result.reason).not.toContain(root)
    })

    it('accepts an extra root beside the data dir', async () => {
        await writeRecord(validRecord())
        status = await freshStatus(mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-status-extra-')))
        expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: passing }))).toEqual({ available: true, checkedAt: expect.any(String) })
    })

    it('needs the image coworker', async () => {
        setAccounts('alice:x:10002:10002::/home/alice:/bin/bash\n', 'alice:x:10002:\n')
        await writeRecord(validRecord())
        expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing }))).toMatchObject({ available: false, code: 'coworker_absent' })
    })

    it('needs the prepared record', async () => {
        const selftest = vi.fn(passing)
        expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest }))).toMatchObject({ available: false, code: 'permissions_not_prepared' })
        expect(selftest).not.toHaveBeenCalled()
    })

    it.each<[string, () => Promise<void>]>([
        ['another engine uid', () => writeRecord({ ...validRecord(), engineUid: uid + 1 })],
        ['another coworker uid', () => writeRecord({ ...validRecord(), coworkerUid: COWORKER_UID + 1 })],
        ['an older data version', () => writeRecord({ ...validRecord(), dataVersion: PERMISSIONS_VERSION - 1 })],
        ['another schema', () => writeRecord({ ...validRecord(), schema: NEXT_SCHEMA })],
        ['an extra key', () => writeRecord({ ...validRecord(), extra: true })],
        ['unparsable content', () => writeRecord('{ not json')],
        ['a mode others can read', () => writeRecord(validRecord(), READABLE_MODE)],
        [
            'a symlink to a valid record',
            async () => {
                await writeFile(elsewhere, JSON.stringify(validRecord()), { mode: SECRET_MODE })
                await rm(recordPath, { force: true })
                await symlink(elsewhere, recordPath)
            },
        ],
    ])('refuses a record with %s', async (_name, plant) => {
        await plant()
        const selftest = vi.fn(passing)
        expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest }))).toMatchObject({ available: false, code: 'permissions_not_prepared' })
        expect(selftest).not.toHaveBeenCalled()
    })

    it.each<[string, () => Promise<void>]>([
        [
            'a work folder that is a symlink',
            async () => {
                await mkdir(outsideDir)
                await symlink(outsideDir, workDir)
            },
        ],
        [
            'a repos folder others can write to',
            async () => {
                await mkdir(reposDir, { recursive: true })
                await chmod(reposDir, GROUP_WRITABLE)
            },
        ],
        [
            'a sandbox home granting the coworker',
            async () => {
                await mkdir(sbxHome, { mode: TRAVERSE_ONLY })
                execFileSync('setfacl', ['-m', 'u:10002:rx', sbxHome])
            },
        ],
        [
            'a work folder with a default coworker entry',
            async () => {
                await mkdir(workDir, { mode: TRAVERSE_ONLY })
                execFileSync('setfacl', ['-m', 'd:u:10002:rx', workDir])
            },
        ],
        [
            'an extra root under the data dir granting the coworker',
            async () => {
                await mkdir(workTree, { recursive: true, mode: TRAVERSE_ONLY })
                execFileSync('setfacl', ['-m', 'u:10002:rx', workTree])
                status = await freshStatus(workTree)
            },
        ],
    ])('refuses %s before the record, naming no host path', async (_name, plant) => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        await writeRecord(validRecord())
        await plant()
        const selftest = vi.fn(passing)
        const result = checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest }))
        expect(result).toMatchObject({ available: false, code: 'permissions_not_prepared' })
        expect(result.available ? '' : result.reason).not.toContain(dataRoot)
        expect(selftest).not.toHaveBeenCalled()
    })

    it.each<[string, () => Promise<string>]>([
        ['missing', async () => resolve(dataRoot, 'no-egress')],
        [
            'a symlink',
            async () => {
                const link = resolve(outsideDir, 'egress-link')
                await mkdir(outsideDir)
                await symlink(egressDir, link)
                return link
            },
        ],
        [
            'listable by others',
            async () => {
                await chmod(egressDir, LISTABLE)
                return egressDir
            },
        ],
    ])('refuses an egress directory that is %s', async (_name, plant) => {
        await writeRecord(validRecord())
        const selftest = vi.fn(passing)
        const result = checked(await status.computeSandboxStatus({ dataRoot, egressDir: await plant(), selftest }))
        expect(result).toEqual({ available: false, code: 'selftest_failed', reason: 'the egress directory is not set up', checkedAt: expect.any(String) })
        expect(selftest).not.toHaveBeenCalled()
    })

    it.each<FailureCode>(['launcher_refused', 'launcher_missing', 'selftest_failed'])('reports a selftest failing with %s under that code', async code => {
        await writeRecord(validRecord())
        expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: failing(code) }))).toEqual({ available: false, code, reason: `fake ${code}`, checkedAt: expect.any(String) })
    })

    it('turns an unexpected throw into a failed selftest', async () => {
        await writeRecord(validRecord())
        const throwing: Selftest = async () => {
            throw new Error('probe vanished')
        }
        expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: throwing }))).toEqual({ available: false, code: 'selftest_failed', reason: 'probe vanished', checkedAt: expect.any(String) })
    })

    it('is available when every check, the selftest and the secret probe pass', async () => {
        await writeRecord(validRecord())
        const result = checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: passing }))
        expect(result).toEqual({ available: true, checkedAt: expect.any(String) })
        expect(status.sandboxStatus()).toEqual(result)
    })

    it('runs the secret probe only after the selftest passes', async () => {
        await writeRecord(validRecord())
        const probe = vi.fn(passing)
        expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: failing('selftest_failed'), probe }))).toMatchObject({ code: 'selftest_failed' })
        expect(probe).not.toHaveBeenCalled()
    })

    describe('secret probe', () => {
        const probeWith = (targets: string[], launcher = passthroughLauncher): Selftest => () => runSecretProbe({ targets, launcher, node: process.execPath })
        const missing = resolve(dataRoot, 'never-there')

        it('reports secrets_visible with a fixed reason when the probe can read a planted file', async () => {
            await writeRecord(validRecord())
            const planted = resolve(dataRoot, 'planted.key')
            await writeFile(planted, 'do-not-print-me', { mode: SECRET_MODE })
            const result = checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: probeWith([`read:${missing}`, `read:${planted}`]) }))
            expect(result).toEqual({ available: false, code: 'secrets_visible', reason: SECRETS_REASON, checkedAt: expect.any(String) })
            expect(JSON.stringify(result)).not.toContain('do-not-print-me')
        })

        it('reports secrets_visible when a directory can be listed or a local port connected', async () => {
            await writeRecord(validRecord())
            const listed = checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: probeWith([`list:${dataRoot}`]) }))
            const opened = checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: probeWith([`read:${dataRoot}`]) }))
            expect([listed, opened]).toEqual([expect.objectContaining({ code: 'secrets_visible' }), expect.objectContaining({ code: 'secrets_visible' })])
        })

        it('reports secrets_visible when an engine secret name reaches the probe environment', async () => {
            await writeRecord(validRecord())
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: probeWith(['env'], leakingLauncher) }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it.each(['GH_TOKEN', 'GIT_CONFIG_COUNT', 'MW_SBX_X', 'GITHUB_PAT', 'DEPLOY_SECRET_V2', 'DB_PASSWD', 'TLS_KEY_PEM', 'GOOGLE_APPLICATION_CREDENTIALS', 'DATABASE_URL'])('reports secrets_visible when the child env builder lets %s through (GROVE-16563)', async name => {
            await writeRecord(validRecord())
            const leaky = () => ({ PATH: '/usr/bin:/bin', [name]: 'x' })
            const probe: Selftest = () => runSecretProbe({ targets: ['env'], launcher: passthroughLauncher, node: process.execPath, childEnv: leaky })
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it('names the tripped rule in the failing-case warning without logging a value', async () => {
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never)
            const leaky = () => ({ PATH: '/usr/bin:/bin', GH_TOKEN: 'do-not-log-gh-0001' })
            const result = await runSecretProbe({ targets: ['env'], launcher: passthroughLauncher, node: process.execPath, childEnv: leaky })
            const calls = warn.mock.calls
            warn.mockRestore()
            expect(result).toMatchObject({ passed: false, code: 'secrets_visible' })
            expect(calls).toEqual([[{ case: 'env', plantedNames: ['GH_TOKEN'], flaggedNames: ['GH_TOKEN'], plantedDigestCount: 0, digestsMissing: false }, 'sandbox: a secret probe case was not refused']])
            expect(JSON.stringify(calls)).not.toContain('do-not-log-gh-0001')
        })

        it('passes with the default child env builder: no planted secret name or value reaches the probe env (P9)', async () => {
            expect(await runSecretProbe({ targets: ['env'], launcher: passthroughLauncher, node: process.execPath })).toEqual({ passed: true, output: [] })
        })

        it.each(['env', 'environ:/proc/self/environ'])('passes the %s case when the launcher adds the verifier marker as a canonical bind count', async target => {
            expect(await runSecretProbe({ targets: [target], launcher: verifiedLauncher('3'), node: process.execPath })).toEqual({ passed: true, output: [] })
        })

        it.each(['x9', '65', '03', ''])('reports secrets_visible when the verifier marker carries %j instead of a canonical bind count', async count => {
            await writeRecord(validRecord())
            const probe: Selftest = () => runSecretProbe({ targets: ['env'], launcher: verifiedLauncher(count), node: process.execPath })
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it('reports secrets_visible when the child env builder lets the planted MY_SETTING value through under a benign name (P9)', async () => {
            await writeRecord(validRecord())
            const leaky = () => ({ PATH: '/usr/bin:/bin', HARMLESS_NAME: 'p9-dummy-setting-0001' })
            const probe: Selftest = () => runSecretProbe({ targets: ['env'], launcher: passthroughLauncher, node: process.execPath, childEnv: leaky })
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it('reports secrets_visible when the child env builder lets the planted DATABASE_URL value through under a benign name (P9)', async () => {
            await writeRecord(validRecord())
            const leaky = () => ({ PATH: '/usr/bin:/bin', HARMLESS_NAME: 'postgres://probe:dummy@db.invalid/x' })
            const probe: Selftest = () => runSecretProbe({ targets: ['env'], launcher: passthroughLauncher, node: process.execPath, childEnv: leaky })
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it('passes the pid-1 environ case when the read environ holds no planted secret name or value (P9)', async () => {
            expect(await runSecretProbe({ targets: ['environ:/proc/self/environ'], launcher: passthroughLauncher, node: process.execPath })).toEqual({ passed: true, output: [] })
        })

        it('reports secrets_visible when the read environ carries the planted MY_SETTING value under a benign name (P9)', async () => {
            await writeRecord(validRecord())
            const leaky = () => ({ PATH: '/usr/bin:/bin', HARMLESS_NAME: 'p9-dummy-setting-0001' })
            const probe: Selftest = () => runSecretProbe({ targets: ['environ:/proc/self/environ'], launcher: passthroughLauncher, node: process.execPath, childEnv: leaky })
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it('reports secrets_visible when the child env builder lets a value planted only in the agent env through under a benign name (P9)', async () => {
            await writeRecord(validRecord())
            const leaky = () => ({ PATH: '/usr/bin:/bin', HARMLESS_NAME: 'p9-dummy-agent-0001' })
            const probe: Selftest = () => runSecretProbe({ targets: ['env'], launcher: passthroughLauncher, node: process.execPath, childEnv: leaky })
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it('drops a value held only in the agent env under a benign name through the env a sandbox request builds (P9)', () => {
            const agentOnly = 'p9-dummy-agent-0001'
            const built = requestEnv({ agent: { id: 'p9-agent-only', env: { AGENT_ONLY_SETTING: agentOnly } }, kind: 'mcp' })
            const env = built.childEnv({ AGENT_ONLY_SETTING: agentOnly, HARMLESS_NAME: `x ${agentOnly}`, PLAIN: 'ok' })
            expect(env).toMatchObject({ PLAIN: 'ok' })
            expect(['AGENT_ONLY_SETTING', 'HARMLESS_NAME'].filter(name => name in env)).toEqual([])
            expect(built.specLines({ AGENT_ONLY_SETTING: agentOnly, PLAIN: 'ok' })).toEqual(['env PLAIN'])
        })

        it('reports secrets_visible when pid 1 in the sandbox is not bwrap', async () => {
            await writeRecord(validRecord())
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: probeWith(['comm:/proc/1/comm']) }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it('reports secrets_visible when the pid-1 name cannot be read', async () => {
            await writeRecord(validRecord())
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: probeWith([`comm:${missing}`]) }))).toMatchObject({ code: 'secrets_visible', reason: SECRETS_REASON })
        })

        it.each([['bwrap\n', true], ['bwrap', true], ['node\n', false], ['bwrapx\n', false], ['', false]])('judges a pid-1 name of %j as passing: %s', async (comm, passes) => {
            const commPath = resolve(dataRoot, 'pid1-comm')
            await writeFile(commPath, comm)
            expect((await runSecretProbe({ targets: [`comm:${commPath}`], launcher: passthroughLauncher, node: process.execPath })).passed).toBe(passes)
        })

        it('is available when every probe case fails as it should', async () => {
            await writeRecord(validRecord())
            const targets = [`read:${missing}`, `list:${resolve(missing, 'dir')}`, 'connect:127.0.0.1:1', 'env']
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: probeWith(targets) }))).toEqual({ available: true, checkedAt: expect.any(String) })
        })

        it.each<[FailureCode, string]>([
            ['launcher_refused', refusingLauncher],
            ['launcher_missing', resolve(fakeBin, 'no-launcher')],
        ])('maps a probe launcher failure to %s like the selftest', async (code, launcher) => {
            await writeRecord(validRecord())
            expect(checked(await status.computeSandboxStatus({ dataRoot, egressDir, selftest: passing, probe: probeWith([`read:${missing}`], launcher) }))).toMatchObject({ available: false, code })
        })

        it('targets the data-dir secrets, every tool token, the connections, pid 1 and the engine port', async () => {
            const token = resolve(dataRoot, 'tools', 'probe-tool', 'token')
            await mkdir(resolve(token, '..'), { recursive: true })
            await writeFile(token, 't', { mode: SECRET_MODE })
            const targets = await secretProbeTargets()
            expect(targets).toEqual(expect.arrayContaining([
                `read:${resolve(dataRoot, 'shared.env')}`,
                `read:${resolve(dataRoot, 'engine.key')}`,
                `read:${resolve(dataRoot, 'rerun.db')}`,
                `read:${recordPath}`,
                `read:${token}`,
                `list:${resolve(dataRoot, 'connections')}`,
                'environ:/proc/1/environ',
                'comm:/proc/1/comm',
                'connect:127.0.0.1:3000',
                'env',
            ]))
            await rm(resolve(dataRoot, 'tools'), { recursive: true, force: true })
        })
    })

    it('reports a running selftest while it runs', async () => {
        await writeRecord(validRecord())
        let release: (() => void) | undefined
        const selftest = vi.fn<Selftest>(
            () =>
                new Promise(done => {
                    release = () => done({ passed: true, output: [] })
                }),
        )
        const running = { available: false, code: 'selftest_running', reason: 'the sandbox selftest is running', checkedAt: null }
        const pending = status.computeSandboxStatus({ dataRoot, egressDir, selftest, probe: passing })
        expect(checked(status.sandboxStatus())).toEqual(running)
        await vi.waitFor(() => expect(selftest).toHaveBeenCalled())
        expect(checked(status.sandboxStatus())).toEqual(running)
        release!()
        expect(checked(await pending)).toEqual({ available: true, checkedAt: expect.any(String) })
    })
})

describe('sandboxStatusSchema', () => {
    it('keeps a null check time for the pending and running states only', () => {
        expect(() => sandboxStatusSchema.parse({ available: false, code: 'launcher_missing', reason: 'x', checkedAt: null })).toThrow()
        expect(() => sandboxStatusSchema.parse({ available: false, code: 'selftest_pending', reason: 'x', checkedAt: '2026-12-01T00:00:00.000Z' })).toThrow()
    })
})

describe('sandboxRefusalSchema', () => {
    const refusal = (sandboxReason: string) => ({ error: 'SANDBOX_UNAVAILABLE: x', errorCode: 'sandbox_unavailable', sandboxReason })

    it('accepts every sandbox reason, the worktree ones included, and rejects an unknown string', () => {
        expect(sandboxReasonSchema.options).toEqual(expect.arrayContaining(['legacy_worktree', 'worktree_grants_disabled']))
        for (const reason of sandboxReasonSchema.options) expect(sandboxRefusalSchema.parse(refusal(reason))).toEqual(refusal(reason))
        expect(sandboxRefusalSchema.safeParse(refusal('not_a_reason')).success).toBe(false)
    })

    it('leaves the status variants without the worktree reasons', () => {
        for (const code of ['legacy_worktree', 'worktree_grants_disabled']) expect(sandboxStatusSchema.safeParse({ available: false, code, reason: 'x', checkedAt: '2026-12-01T00:00:00.000Z' }).success).toBe(false)
    })
})

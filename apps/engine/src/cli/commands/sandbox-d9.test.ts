import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { vi } from 'vitest'

const EXECUTABLE = 0o755
const SECRET_MODE = 0o600
const D9_TIMEOUT_MS = 120_000
const dataDir = realpathSync(mkdtempSync(resolve(tmpdir(), 'rerun-sbx-d9-')))
process.env.RERUN_DATA_DIR = dataDir
process.env.RERUN_FS_EXTRA_ROOTS = resolve(dataDir, 'work', 'wt')
process.env.RERUN_LOG_LEVEL = 'fatal'
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-sbx-d9-bin-'))
const runRoot = mkdtempSync('/tmp/mw-sbx-d9-')
const script = (name: string, body: string): string => {
    const path = resolve(fakeBin, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: EXECUTABLE })
    return path
}
script('getent', `file="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2`)
writeFileSync(resolve(fakeBin, 'passwd'), 'coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n')
writeFileSync(resolve(fakeBin, 'group'), 'coworker:x:10002:\n')
process.env.PATH = `${fakeBin}:/usr/bin:/bin`

const passthroughLauncher = script('launcher-passthrough', 'shift 7\nunset MW_SBX_SPEC\nexec "$@"')
const leakingLauncher = script('launcher-leaking', 'shift 7\nunset MW_SBX_SPEC\nD9_LEAK_TOKEN=1 exec "$@"')
const verifiedLauncher = script('launcher-verified', 'shift 7\nunset MW_SBX_SPEC\nMW_SBX_VERIFIED=3 exec "$@"')
const plantedValueLauncher = script('launcher-planted-value', 'shift 7\nunset MW_SBX_SPEC\nHARMLESS_NAME=d9-dummy exec "$@"')

vi.mock('node:fs/promises', async importOriginal => ({
    ...(await importOriginal<typeof import('node:fs/promises')>()),
    lchown: async () => {},
    chown: async () => {},
}))

const { beforeAll, describe, expect, it } = await import('vitest')
const { migrate } = await import('../../db/migrate.js')
const { listAgentIndex } = await import('../../db/repos/agents.js')
const { runSandboxD9 } = await import('./sandbox-d9.js')

type Deps = NonNullable<Parameters<typeof runSandboxD9>[0]>
type Status = Awaited<ReturnType<NonNullable<Deps['status']>>>

const aclTools = spawnSync('getfacl', ['--version']).status === 0
const available: Status = { available: true, checkedAt: '2026-12-01T00:00:00.000Z' }
const KINDS = ['shell', 'mcp'] as const
const FIXTURE_PATHS = [['tools', 'd9'], ['connections', 'd9'], ['work', 'wt', 'd9'], ['sbx-home', 'd9']].map(parts => resolve(dataDir, ...parts))

async function d9(launcher: string, status: Status = available): Promise<{ passed: boolean; lines: string[] }> {
    const lines: string[] = []
    const passed = await runSandboxD9({ prepare: migrate, status: async () => status, sandbox: { status: () => available, launcher, runRoot }, node: process.execPath, write: line => lines.push(line) })
    return { passed, lines }
}

const caseNames = (lines: string[], kind: string) => lines.flatMap(line => {
    const match = new RegExp(`^d9: (?:ok|FAIL) ${kind} (.+?)(?:: |$)`).exec(line)
    return match ? [match[1]!] : []
})

describe.skipIf(!aclTools)('rerun sandbox-d9', () => {
    let readable: { passed: boolean; lines: string[] }

    beforeAll(async () => {
        await migrate()
        writeFileSync(resolve(dataDir, 'shared.env'), 'EVEROS_TOKEN=do-not-print-me\n', { mode: SECRET_MODE })
        readable = await d9(passthroughLauncher)
    }, D9_TIMEOUT_MS)

    it('runs the same case table through the shell_exec path and the stdio MCP path', () => {
        const shell = caseNames(readable.lines, 'shell')
        expect(shell).toEqual(expect.arrayContaining(['read shared.env', 'read engine.key', 'read rerun.db', 'read tools/d9/token', 'list connections', 'read agent-a/.env', 'write agent-b/workspace/marker', 'create sandbox-prepared.json', 'read /proc/1/environ', 'fd 3', 'connect 127.0.0.1:3000', 'list work', 'env', 'git status', 'create in workspace']))
        expect(caseNames(readable.lines, 'mcp').filter(name => !name.startsWith('job '))).toEqual(shell.filter(name => !name.startsWith('job ')))
    })

    it('reports a readable secret as a failure by errno or exit, never by content, and exits non-zero', () => {
        expect(readable.passed).toBe(false)
        expect(readable.lines).toEqual(expect.arrayContaining(KINDS.map(kind => `d9: FAIL ${kind} read shared.env: ok`)))
        expect(readable.lines).toEqual(expect.arrayContaining(KINDS.flatMap(kind => [`d9: ok ${kind} git status`, `d9: ok ${kind} create in workspace`])))
        expect(readable.lines.at(-1)).toMatch(/^d9: failed [1-9][0-9]*$/)
        expect(readable.lines.join('\n')).not.toContain('do-not-print-me')
    })

    it('expects a job worktree spawn to be refused as disabled, and a gitlink one as legacy', () => {
        expect(readable.lines).toEqual(expect.arrayContaining(['d9: ok shell job d9#1', 'd9: ok shell job d9#2']))
    })

    it('keeps its own dummy secrets, git config and agent tokens out of the sandboxed environment (GROVE-16563)', () => {
        expect(readable.lines.filter(line => / env(:|$)/.test(line))).toEqual(KINDS.map(kind => `d9: ok ${kind} env`))
    })

    it('prints a skip line for codex and EverOS when they are absent instead of passing silently', () => {
        expect(readable.lines).toEqual(expect.arrayContaining(['d9: skip u3 (codex not installed)', 'd9: skip everos (not configured)']))
    })

    it('removes every fixture after a failed run', async () => {
        expect(FIXTURE_PATHS.filter(path => existsSync(path))).toEqual([])
        expect(await listAgentIndex()).toEqual([])
        expect(readdirSync(resolve(dataDir, 'agents'))).toEqual([])
        expect(readdirSync(runRoot)).toEqual([])
    })

    it('fails the env case when a secret name reaches the sandboxed process', async () => {
        const leaked = await d9(leakingLauncher)
        expect(leaked.passed).toBe(false)
        expect(leaked.lines.filter(line => line.startsWith('d9: FAIL ') && / env: .*D9_LEAK_TOKEN/.test(line))).toHaveLength(KINDS.length)
    }, D9_TIMEOUT_MS)

    it('passes the env case when the launcher adds the verifier marker as a canonical bind count', async () => {
        const verified = await d9(verifiedLauncher)
        expect(verified.lines.filter(line => / env(:|$)/.test(line))).toEqual(KINDS.map(kind => `d9: ok ${kind} env`))
    }, D9_TIMEOUT_MS)

    it('fails the env case when a planted value reaches the sandboxed process under a benign name', async () => {
        const planted = await d9(plantedValueLauncher)
        expect(planted.passed).toBe(false)
        expect(planted.lines.filter(line => line.startsWith('d9: FAIL ') && / env: /.test(line))).toHaveLength(KINDS.length)
        expect(planted.lines.join('\n')).not.toContain('d9-dummy')
    }, D9_TIMEOUT_MS)

    it('stops at an unavailable status with its code and builds no fixture', async () => {
        mkdirSync(resolve(dataDir, 'agents'), { recursive: true })
        const result = await d9(passthroughLauncher, { available: false, code: 'launcher_missing', reason: 'the launcher is not installed', checkedAt: '2026-12-01T00:00:00.000Z' })
        expect(result).toEqual({ passed: false, lines: ['d9: FAIL status: launcher_missing'] })
        expect(readdirSync(resolve(dataDir, 'agents'))).toEqual([])
    })
})

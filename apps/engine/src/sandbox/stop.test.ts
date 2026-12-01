import { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SandboxedStdioTransport } from '../tools/mcp-stdio.js'
import { sandboxedClaudeSpawn } from './claude-spawn.js'
import type { Sandbox } from './sandbox-exec.js'

const LONG_SLEEP = '30'
const SPAWN_SETTLE_MS = 200
const CLOSE_TEST_TIMEOUT_MS = 15_000
const STOP_SIGNALS = ['SIGTERM', 'SIGKILL'] as const

function realSandbox(): Sandbox & { closes: number } {
    const sandbox = {
        closes: 0,
        command: '/bin/sh',
        argv: (cmd: string, args: string[]) => ['-c', 'exec "$0" "$@"', cmd, ...args],
        env: (base: Record<string, string>) => ({ PATH: '/usr/bin:/bin', ...base }),
        cwd: tmpdir(),
        runDir: '',
        bridgePorts: '',
        close: async () => {
            sandbox.closes++
        },
    }
    return sandbox
}

const refused: number[] = []

function refuseKills(): void {
    vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess) {
        if (this.pid) refused.push(this.pid)
        this.emit('error', Object.assign(new Error('kill EPERM'), { errno: -1, code: 'EPERM', syscall: 'kill' }))
        return false
    })
}

afterEach(() => {
    vi.restoreAllMocks()
    refused.splice(0).forEach(pid => {
        try {
            process.kill(pid, 'SIGKILL')
        } catch {}
    })
})

describe('stopping a sandboxed process the engine cannot signal', () => {
    it('a refused Claude kill, even repeated, never throws, and the sandbox is released once the process exits', async () => {
        const sandbox = realSandbox()
        const proc = sandboxedClaudeSpawn(async () => sandbox, {})({ command: '/bin/sleep', args: [LONG_SLEEP], cwd: tmpdir(), env: {}, signal: new AbortController().signal })
        await delay(SPAWN_SETTLE_MS)
        refuseKills()
        expect(() => STOP_SIGNALS.forEach(signal => proc.kill(signal))).not.toThrow()
        expect(refused).toHaveLength(STOP_SIGNALS.length)
        vi.restoreAllMocks()
        const exited = once(proc, 'exit')
        proc.kill('SIGKILL')
        await exited
        expect(sandbox.closes).toBe(1)
    })

    it(
        'closes a stdio MCP transport whose kills are refused instead of rejecting, and releases its sandbox',
        async () => {
            const sandbox = realSandbox()
            const transport = new SandboxedStdioTransport({ command: '/bin/sleep', args: [LONG_SLEEP], env: { PATH: '/usr/bin:/bin' }, cwd: tmpdir() }, sandbox)
            await transport.start()
            refuseKills()
            await expect(transport.close()).resolves.toBeUndefined()
            expect(refused).toHaveLength(STOP_SIGNALS.length)
            expect(sandbox.closes).toBe(1)
        },
        CLOSE_TEST_TIMEOUT_MS,
    )
})

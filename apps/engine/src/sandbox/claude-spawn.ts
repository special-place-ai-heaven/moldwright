import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ClaudeCodeSettings } from 'ai-sdk-provider-claude-code'
import { launcherFailure, type Sandbox } from './sandbox-exec.js'

type ClaudeSpawn = NonNullable<ClaudeCodeSettings['spawnClaudeCodeProcess']>
type SpawnRequest = Parameters<ClaudeSpawn>[0]

const STDERR_KEEP_CHARS = 4096
const CLAUDE_NAME_PREFIX = 'CLAUDE_'

class SandboxedProcess extends EventEmitter {
    readonly stdin = new PassThrough()
    readonly stdout = new PassThrough()
    exitCode: number | null = null
    signalCode: NodeJS.Signals | null = null
    killed = false
    private stop: (signal: NodeJS.Signals) => boolean = () => true

    constructor(opening: Promise<Sandbox>, { command, args, signal }: SpawnRequest, base: Record<string, string>) {
        super()
        signal.addEventListener('abort', () => this.kill('SIGTERM'), { once: true })
        void this.begin(opening, command, args, base)
    }

    private async begin(opening: Promise<Sandbox>, command: string, args: string[], base: Record<string, string>): Promise<void> {
        let sandbox: Sandbox
        try {
            sandbox = await opening
        } catch (err) {
            this.refuse(err as Error)
            return
        }
        this.start(sandbox, command, args, base)
    }

    kill(signal: NodeJS.Signals): boolean {
        this.killed = true
        return this.stop(signal)
    }

    private async closeThenFinish(sandbox: Sandbox, code: number | null, signal: NodeJS.Signals | null, refusal?: Error): Promise<void> {
        await sandbox.close()
        if (refusal) this.refuse(refusal)
        else this.finish(code, signal)
    }

    private start(sandbox: Sandbox, command: string, args: string[], base: Record<string, string>): void {
        if (this.killed) {
            void this.closeThenFinish(sandbox, null, 'SIGTERM')
            return
        }
        let env: Record<string, string>
        try {
            env = sandbox.env(base)
        } catch (err) {
            void this.closeThenFinish(sandbox, null, null, err as Error)
            return
        }
        const child = spawn(sandbox.command, sandbox.argv(command, args), { cwd: sandbox.cwd, env, stdio: 'pipe' })
        this.stop = signal => child.kill(signal)
        let stderr = ''
        let spawnError: string | undefined
        child.stderr.on('data', (chunk: Buffer) => {
            if (stderr.length < STDERR_KEEP_CHARS) stderr += chunk.toString()
        })
        child.stdin.on('error', () => {})
        this.stdin.pipe(child.stdin)
        child.stdout.pipe(this.stdout)
        child.on('error', err => {
            const { code, syscall } = err as NodeJS.ErrnoException
            if (syscall?.startsWith('spawn')) spawnError = code
        })
        child.once('close', (code, signal) => {
            void this.closeThenFinish(sandbox, code, signal, launcherFailure(spawnError ?? code, stderr) ?? undefined)
        })
    }

    private refuse(error: Error): void {
        if (this.listenerCount('error') > 0) this.emit('error', error)
        this.finish(null, null)
    }

    private finish(code: number | null, signal: NodeJS.Signals | null): void {
        this.exitCode = code
        this.signalCode = signal
        this.stdout.end()
        this.emit('exit', code, signal)
    }
}

const claudeNames = (env: SpawnRequest['env']): Record<string, string> =>
    Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[0].startsWith(CLAUDE_NAME_PREFIX) && !!entry[1]))

export function sandboxedClaudeSpawn(open: () => Promise<Sandbox>, base: Record<string, string>): ClaudeSpawn {
    return request => new SandboxedProcess(open(), request, { ...claudeNames(request.env), ...base })
}

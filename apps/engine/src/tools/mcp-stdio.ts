import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { launcherFailure, type Sandbox } from '../sandbox/sandbox-exec.js'

type StdioSpawn = { command: string; args: string[]; env: Record<string, string>; cwd: string }

const STDERR_HEAD_BYTES = 4096
const CLOSE_GRACE_MS = 2000

export class SandboxedStdioTransport implements Transport {
    onclose?: Transport['onclose']
    onerror?: Transport['onerror']
    onmessage?: Transport['onmessage']
    private child?: ChildProcessWithoutNullStreams
    private readonly buffer = new ReadBuffer()
    private exit: number | null = null
    private stderrHead = ''

    constructor(
        private readonly options: StdioSpawn,
        private readonly sandbox: Sandbox,
    ) {}

    start(): Promise<void> {
        return new Promise((resolve, reject) => {
            const { command, args, env, cwd } = this.options
            const child = spawn(command, args, { env, cwd, stdio: 'pipe' })
            this.child = child
            child.once('error', error => {
                reject(error)
                this.onerror?.(error)
            })
            child.once('spawn', () => resolve())
            child.once('exit', code => {
                this.exit = code
            })
            child.once('close', () => {
                this.child = undefined
                this.onclose?.()
            })
            child.stderr.on('data', (chunk: Buffer) => {
                if (this.stderrHead.length < STDERR_HEAD_BYTES) this.stderrHead += chunk.toString()
            })
            child.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
            child.stdout.on('error', error => this.onerror?.(error))
            child.stdin.on('error', error => this.onerror?.(error))
        })
    }

    private receive(chunk: Buffer): void {
        try {
            this.buffer.append(chunk)
        } catch (error) {
            this.onerror?.(error as Error)
            this.close().catch(() => {})
            return
        }
        for (;;) {
            try {
                const message = this.buffer.readMessage()
                if (message === null) return
                this.onmessage?.(message)
            } catch (error) {
                this.onerror?.(error as Error)
            }
        }
    }

    send(message: JSONRPCMessage): Promise<void> {
        const stdin = this.child?.stdin
        if (!stdin) return Promise.reject(new Error('Not connected'))
        return new Promise(resolve => {
            if (stdin.write(serializeMessage(message))) resolve()
            else stdin.once('drain', () => resolve())
        })
    }

    async close(): Promise<void> {
        const child = this.child
        this.child = undefined
        try {
            if (child && child.exitCode === null && child.signalCode === null) await this.stop(child)
            this.buffer.clear()
        } finally {
            await this.sandbox.close()
        }
    }

    private async stop(child: ChildProcessWithoutNullStreams): Promise<void> {
        const closed = once(child, 'close').then(() => true)
        const settled = () => Promise.race([closed, delay(CLOSE_GRACE_MS, false, { ref: false })])
        child.stdin.end()
        for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
            if (await settled()) return
            child.kill(signal)
        }
    }

    failureOf(error: unknown): unknown {
        const code = (error as { code?: unknown }).code
        return launcherFailure(typeof code === 'string' ? code : this.exit, this.stderrHead) ?? error
    }
}

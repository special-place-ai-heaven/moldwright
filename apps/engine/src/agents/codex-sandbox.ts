import { chmod, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { APICallError, type wrapLanguageModel } from 'ai'
import { createCodexAppServer, createCodexExec, createLocalMcpServer, type CodexAppServerSettings, type CodexExecSettings, type LocalMcpServer, type SdkMcpServer } from 'ai-sdk-provider-codex-cli'
import { codexWrapperPath } from '../config/paths.js'
import { syncCodexAuth } from '../connections/codex-auth.js'
import { COWORKER_GID } from '../datadir/coworker-user.js'
import { writeFileAtomic } from '../lib/atomic-write.js'
import { codexCommand } from '../runtime/codex-cli.js'
import type { RunLineage } from '../runtime/context.js'
import { ensureCodexHome, projectCodexHome, writeBackCodexHome } from '../sandbox/codex-home.js'
import { launcherFailure, openSandbox, PRELUDE_ARGV, type OpenSandbox } from '../sandbox/sandbox-exec.js'
import type { LoadedAgent } from './types.js'

type LanguageModelV3 = Parameters<typeof wrapLanguageModel>[0]['model']
type CallOptions = Parameters<LanguageModelV3['doStream']>[0]
type StreamResult = Awaited<ReturnType<LanguageModelV3['doStream']>>
type StreamPart = StreamResult['stream'] extends ReadableStream<infer T> ? T : never

const WRAPPER_DIR_MODE = 0o700
const WRAPPER_MODE = 0o700
const COPIED_ARG_MODE = '0640'
const NO_LAST_MESSAGE_FILE = '/dev/null'
const APP_SERVER_EXIT = /codex app-server exited \(code=(\d+), signal=null\) \| stderr \(tail\): ([^…].*)$/

type Spawned = { model: LanguageModelV3; close: () => Promise<void> }

type CodexSpawn = { settings: { codexPath: string; env: Record<string, string>; cwd: string }; close: () => Promise<void> }

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

function wrapperScript(launcher: string, cmd: string, args: string[]): string {
    return [
        '#!/bin/sh',
        'set -euf',
        'n=$#',
        'for name in $MW_SBX_KEEP; do',
        '  case $name in [!A-Za-z_]*|*[!A-Za-z0-9_]*) echo "mw-sbx: refused: wrapper: an environment name is not usable" >&2; exit 125;; esac',
        '  eval "set -- \\"\\$@\\" \\"$name=\\${$name-}\\""',
        'done',
        `set -- "$@" ${[launcher, ...PRELUDE_ARGV].map(shellQuote).join(' ')} "$SBX_RUN_DIR" "$SBX_BRIDGE_PORTS" ${[cmd, ...args].map(shellQuote).join(' ')}`,
        'copy=',
        'while [ "$n" -gt 0 ]; do',
        '  a=$1; shift; n=$((n-1))',
        '  if [ -n "$copy" ]; then',
        '    t="$SBX_RUN_DIR/arg-$n-${a##*/}"',
        `    cp -- "$a" "$t"; chgrp ${COWORKER_GID} -- "$t"; chmod ${COPIED_ARG_MODE} -- "$t"; a=$t`,
        '  fi',
        '  case $a in --output-schema|--image) copy=1;; *) copy=;; esac',
        '  set -- "$@" "$a"',
        'done',
        'exec /usr/bin/env -i "$@"',
        '',
    ].join('\n')
}

async function ensureWrapper(content: string): Promise<string> {
    const path = codexWrapperPath()
    await mkdir(dirname(path), { recursive: true, mode: WRAPPER_DIR_MODE })
    await chmod(dirname(path), WRAPPER_DIR_MODE)
    if ((await readFile(path, 'utf8').catch(() => null)) !== content) await writeFileAtomic(path, content, { mode: WRAPPER_MODE })
    return path
}

async function openCodexSpawn(agent: LoadedAgent, base: Record<string, string>, bridgePorts: number[], open: OpenSandbox, lineage?: RunLineage): Promise<CodexSpawn> {
    const connection = agent.resolved.connection ?? null
    const codexHome = await ensureCodexHome(agent.id, connection)
    const sandbox = await open({ agent, kind: 'codex', codexHome, bridgePorts, lineage })
    const close = async (): Promise<void> => {
        await sandbox.close()
        await writeBackCodexHome(agent.id, connection)
        await syncCodexAuth(connection)
    }
    try {
        await projectCodexHome(agent.id, connection)
        const { cmd, args } = codexCommand()
        const codexPath = await ensureWrapper(wrapperScript(sandbox.command, cmd, args))
        const env = sandbox.env(base)
        return { settings: { codexPath, cwd: sandbox.cwd, env: { ...env, MW_SBX_KEEP: Object.keys(env).join(' '), SBX_RUN_DIR: sandbox.runDir, SBX_BRIDGE_PORTS: sandbox.bridgePorts } }, close }
    } catch (err) {
        await close()
        throw err
    }
}

function codexRefusal(error: unknown): unknown {
    if (APICallError.isInstance(error)) {
        const { exitCode, stderr } = (error.data ?? {}) as { exitCode?: number; stderr?: string }
        if (exitCode !== undefined) return launcherFailure(exitCode, stderr ?? '') ?? error
    }
    const exited = APP_SERVER_EXIT.exec(error instanceof Error ? error.message : String(error))
    return (exited && launcherFailure(Number(exited[1]), exited[2]!)) || error
}

function closingStream(stream: ReadableStream<StreamPart>, close: () => Promise<void>): ReadableStream<StreamPart> {
    const reader = stream.getReader()
    let closing: Promise<void> | undefined
    const finish = (): Promise<void> => (closing ??= close())
    return new ReadableStream<StreamPart>({
        async pull(controller) {
            try {
                const { done, value } = await reader.read()
                if (!done) return controller.enqueue(value.type === 'error' ? { ...value, error: codexRefusal(value.error) } : value)
                await finish()
                controller.close()
            } catch (err) {
                await finish()
                controller.error(codexRefusal(err))
            }
        },
        async cancel(reason) {
            await reader.cancel(reason)
            await finish()
        },
    })
}

function deferredModel(provider: string, modelId: string, acquire: () => Promise<Spawned>, perCall: boolean): LanguageModelV3 {
    const release = async (spawned: Spawned): Promise<void> => {
        if (perCall) await spawned.close()
    }
    return {
        specificationVersion: 'v3',
        provider,
        modelId,
        supportedUrls: {},
        doGenerate: async (options: CallOptions) => {
            const spawned = await acquire()
            try {
                return await spawned.model.doGenerate(options)
            } catch (err) {
                throw codexRefusal(err)
            } finally {
                await release(spawned)
            }
        },
        doStream: async (options: CallOptions) => {
            const spawned = await acquire()
            try {
                const result = await spawned.model.doStream(options)
                return { ...result, stream: closingStream(result.stream, () => release(spawned)) }
            } catch (err) {
                await release(spawned)
                throw codexRefusal(err)
            }
        },
    }
}

export function sandboxedCodexExec(agent: LoadedAgent, modelId: string, settings: CodexExecSettings, base: Record<string, string>, lineage?: RunLineage, open: OpenSandbox = openSandbox): LanguageModelV3 {
    const acquire = async (): Promise<Spawned> => {
        const spawn = await openCodexSpawn(agent, base, [], open, lineage)
        return { model: createCodexExec({ defaultSettings: { ...settings, ...spawn.settings, outputLastMessageFile: NO_LAST_MESSAGE_FILE } })(modelId), close: spawn.close }
    }
    return deferredModel('codex-cli', modelId, acquire, true)
}

const isSdkMcpServer = (server: unknown): server is SdkMcpServer => typeof (server as Partial<SdkMcpServer>)._start === 'function'

async function startAppServer(agent: LoadedAgent, modelId: string, settings: CodexAppServerSettings, base: Record<string, string>, open: OpenSandbox, lineage?: RunLineage): Promise<Spawned> {
    const local: Array<[string, LocalMcpServer]> = []
    let spawn: CodexSpawn | undefined
    const stopLocal = async (): Promise<void> => {
        await Promise.all(local.map(([, server]) => server.stop()))
    }
    try {
        for (const [key, server] of Object.entries(settings.mcpServers ?? {})) {
            if (isSdkMcpServer(server)) local.push([key, await createLocalMcpServer({ name: server.name, tools: server.tools })])
        }
        const opened = await openCodexSpawn(agent, base, local.map(([, server]) => server.port), open, lineage)
        spawn = opened
        const mcpServers = { ...settings.mcpServers, ...Object.fromEntries(local.map(([key, server]) => [key, server.config])) }
        const provider = createCodexAppServer({ defaultSettings: { ...settings, ...opened.settings, mcpServers } })
        const close = async (): Promise<void> => {
            await provider.close()
            await stopLocal()
            await opened.close()
        }
        return { model: provider(modelId), close }
    } catch (err) {
        await stopLocal()
        await spawn?.close()
        throw err
    }
}

export function sandboxedCodexAppServer(agent: LoadedAgent, modelId: string, settings: CodexAppServerSettings, base: Record<string, string>, lineage?: RunLineage, open: OpenSandbox = openSandbox): Spawned {
    let started: Promise<Spawned> | undefined
    const acquire = async (): Promise<Spawned> => {
        started ??= startAppServer(agent, modelId, settings, base, open, lineage)
        try {
            return await started
        } catch (err) {
            started = undefined
            throw err
        }
    }
    const close = async (): Promise<void> => {
        const pending = started
        started = undefined
        const spawned = pending ? await pending.catch(() => null) : null
        await spawned?.close()
    }
    return { model: deferredModel('codex-app-server', modelId, acquire, false), close }
}

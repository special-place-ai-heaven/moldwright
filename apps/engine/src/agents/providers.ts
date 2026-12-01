import { createProviderRegistry, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware, type ToolSet } from 'ai'
import type { GoalVerdict, RunGoal } from '@moldwright/contracts'
import { goalStopHook } from './claude-goal-hook.js'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createClaudeCode, createCustomMcpServer, type McpServerConfig, type MinimalCallToolResult } from 'ai-sdk-provider-claude-code'
import {
    createSdkMcpServer,
    tool as codexTool,
    type CodexAppServerSettings,
    type CodexExecSettings,
    type LocalTool,
} from 'ai-sdk-provider-codex-cli'
import type { ZodObject, ZodRawShape, ZodType } from 'zod'
import type { ContextOccupancy, ContextSize, Provider } from '@moldwright/contracts'
import { env } from '../config/env.js'
import { allowedModel } from '../connections/plan.js'
import { CONNECTION_TOKEN_KEY, CUSTOM_BASE_URL_AUTH_KEY } from '@moldwright/contracts'
import { agentSafeEnv, childProcessEnv, envOverlay } from '../lib/child-env.js'
import { sandboxedClaudeSpawn } from '../sandbox/claude-spawn.js'
import { openSandbox } from '../sandbox/sandbox-exec.js'
import { launchSecretValues, mcpLaunchCheck, McpLaunchRefusedError, type LaunchableMcpServer } from '../sandbox/sandbox-env.js'
import type { SecretBearingAgent } from './shared-env.js'
import { logger } from '../lib/logger.js'
import { sandboxedCodexAppServer, sandboxedCodexExec } from './codex-sandbox.js'
import { newId } from '../lib/ids.js'
import { resolveTransport } from '../tools/mcp.js'
import { relayMcpServer, type RunMcpServer } from '../tools/mcp-relay.js'
import { claudeContextCapture, type ClaudeContextCapture, type CompactListener, type HandoverTarget } from './claude-context.js'
import { claudeScreenshotMiddleware } from './claude-stream.js'
import { codexMcpCompatibilityMiddleware } from './codex-stream.js'
import { createCodexImageMiddleware } from './codex-images.js'
import { googleToolSchemaMiddleware } from './google-tool-schema.js'
import { createQuickRepliesCapture, type QuickRepliesCapture } from './quick-replies-stream.js'
import { createFakeToolCallGuard } from './fake-tool-call-stream.js'
import { createCardTagGuard } from './card-tag-stream.js'
import { cardTagStopHook } from './claude-card-nudge.js'
import { thinkingSettingsFor } from './thinking.js'
import { openrouterReasoningMiddleware, reasoningFetchFor } from './openrouter-reasoning.js'
import { cacheBreakpointsFetch } from './openrouter-cache.js'
import { openrouterStreamRetryMiddleware } from './openrouter-stream-retry.js'
import { opencodeLanguageModel } from './opencode.js'
import { customEndpointFetch } from './custom-endpoint-fetch.js'
import { opencodeChatReasoningMiddleware, opencodeUsageMiddleware } from './opencode-stream.js'
import { agentProcessEnv } from './process-env.js'
import { trustRefusal } from './everos-allowlist.js'
import { BRIDGE_SERVER_NAME, CLI_PROVIDERS, type LoadedAgent } from './types.js'
import { hubCallerHeaders } from '../runtime/hub.js'
import type { RunLineage } from '../runtime/context.js'
import type { StoredScreenshot } from '../runtime/screenshots.js'

export { CLI_PROVIDERS }

const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'

const CODEX_MIN_VERSION = '0.144.0'

const BRIDGE_TOOL_TIMEOUT_SEC = 3600

const CODEX_LOG_LEVEL = 'error'

export const CLAUDE_HARNESS_ENV = {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
    CLAUDE_CODE_DISABLE_WORKFLOWS: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_CRON: '1',
    CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1',
} as const

const COMPACT_AT_TOKENS: Record<Exclude<ContextSize, 'off'>, number> = { small: 240000, medium: 480000, large: 940000 }

export const COMPACT_RESERVE_TOKENS = 33000

const CLAUDE_MIN_WINDOW_TOKENS = 100000

const COMPACT_AT_MIN_TOKENS = CLAUDE_MIN_WINDOW_TOKENS - COMPACT_RESERVE_TOKENS

const COMPACT_AT_MAX_TOKENS = 1000000 - COMPACT_RESERVE_TOKENS

export function compactAtTokens(size?: ContextSize): number | null {
    if (size === 'off') return null
    const key = size ?? 'small'
    const raw = process.env[`RERUN_COMPACT_AT_${key.toUpperCase()}`]
    const value = Number(raw)
    return raw !== undefined && Number.isInteger(value) && value >= COMPACT_AT_MIN_TOKENS && value <= COMPACT_AT_MAX_TOKENS ? value : COMPACT_AT_TOKENS[key]
}

export type CompactPoint = number | 'off' | 'default'

export function compactEnvFor(at: CompactPoint): { CLAUDE_CODE_AUTO_COMPACT_WINDOW: string } | { DISABLE_AUTO_COMPACT: '1' } | Record<string, never> {
    if (at === 'default') return {}
    return at === 'off' ? { DISABLE_AUTO_COMPACT: '1' } : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(Math.max(CLAUDE_MIN_WINDOW_TOKENS, at + COMPACT_RESERVE_TOKENS)) }
}

export const CODEX_DISABLED_FEATURES = ['multi_agent', 'multi_agent_v2'] as const

export const CODEX_SKILL_OVERRIDES = { 'skills.bundled.enabled': false, 'skills.include_instructions': false } as const

type CodexMcpServerConfig = NonNullable<CodexAppServerSettings['mcpServers']>[string]
type CodexConfigOverrides = NonNullable<CodexAppServerSettings['configOverrides']>

export const CODEX_HARNESS_OVERRIDES: CodexConfigOverrides = {
    project_doc_max_bytes: 0,
    include_environment_context: false,
    include_permissions_instructions: false,
    include_apps_instructions: false,
    include_collaboration_mode_instructions: false,
    web_search: 'disabled',
    'history.persistence': 'none',
    check_for_update_on_startup: false,
    'analytics.enabled': false,
    'tools.update_plan.enabled': false,
    'tools.experimental_request_user_input.enabled': false,
    'features.apps': false,
    'features.memories': false,
    'features.goals': false,
    'features.tool_suggest': false,
    'features.hooks': false,
    'features.code_mode.enabled': false,
    'features.code_mode.direct_only_tool_namespaces': [`mcp__${BRIDGE_SERVER_NAME}`],
    'features.shell_tool': false,
    'features.unified_exec': false,
    'shell_environment_policy.inherit': 'all',
    'shell_environment_policy.ignore_default_excludes': true,
    ...Object.fromEntries(CODEX_DISABLED_FEATURES.map(feature => [`features.${feature}`, false])),
    ...CODEX_SKILL_OVERRIDES,
}

function openaiChat(options: Parameters<typeof createOpenAI>[0]) {
    const p = createOpenAI(options)
    return Object.assign(p, { languageModel: (id: string) => p.chat(id) })
}

function isZodSchema(schema: unknown): boolean {
    return !!schema && typeof schema === 'object' && ('_def' in schema || '~standard' in schema)
}

function bridgeableTools(tools: ToolSet): ToolSet {
    const out: ToolSet = {}
    for (const [name, t] of Object.entries(tools)) {
        if (typeof t.execute === 'function' && isZodSchema(t.inputSchema)) out[name] = t
    }
    return out
}

function recheckedMcpServer(secretValues: readonly string[], server: LaunchableMcpServer): LaunchableMcpServer | null {
    try {
        return mcpLaunchCheck(secretValues, server)
    } catch (e) {
        if (!(e instanceof McpLaunchRefusedError)) throw e
        logger.warn({ ...(e.field === 'name' ? {} : { server: server.name }), field: e.field }, 'mcp: a field holds a secret at the CLI config, server left out')
        return null
    }
}

function nativeMcpEntry(secretValues: readonly string[], server: LaunchableMcpServer): McpServerConfig | null {
    const kind = resolveTransport(server)
    if (kind === 'stdio') return null
    const checked = recheckedMcpServer(secretValues, server)
    if (!checked?.url) return null
    if (kind === 'http') return { type: 'http', url: checked.url, headers: checked.headers }
    return { type: 'sse', url: checked.url, headers: checked.headers }
}

export type ScreenshotLookup = (id: string) => StoredScreenshot | undefined

type BridgedTool = ToolSet[string]
type BridgeCall = { requestId?: unknown; signal?: AbortSignal }

const bridgeError = (message: string): MinimalCallToolResult => ({ isError: true, content: [{ type: 'text', text: message }] })

export function claudeBridgeHandler(bridged: BridgedTool, screenshots?: ScreenshotLookup) {
    return async (args: Record<string, unknown>, extra: unknown): Promise<MinimalCallToolResult> => {
        const call = (extra ?? {}) as BridgeCall
        try {
            const result: unknown = await bridged.execute!(args, { toolCallId: call.requestId !== undefined ? String(call.requestId) : newId(), abortSignal: call.signal, messages: [] })
            const text = typeof result === 'string' ? result : (JSON.stringify(result) ?? 'undefined')
            const id = (result as { screenshotId?: unknown } | null)?.screenshotId
            const screenshot = typeof id === 'string' ? screenshots?.(id) : undefined
            return { content: [{ type: 'text', text }, ...(screenshot ? [{ type: 'image' as const, data: screenshot.image.toString('base64'), mimeType: screenshot.mediaType }] : [])] }
        } catch (error) {
            return bridgeError(error instanceof Error ? error.message : String(error))
        }
    }
}

export const OVERLAPPING_BRIDGED_TOOLS: ReadonlySet<string> = new Set(['call_agent'])

export function claudeMcpConfig(agent: SecretBearingAgent, tools?: ToolSet, mcpServers: RunMcpServer[] = [], screenshots?: ScreenshotLookup): { mcpServers: Record<string, McpServerConfig>; allowedTools: string[]; toolAliases: Record<string, string> } {
    const bridged = tools ? bridgeableTools(tools) : {}
    const names = Object.keys(bridged)
    const servers: Record<string, McpServerConfig> = {}
    const allowedTools: string[] = []
    if (names.length) {
        servers[BRIDGE_SERVER_NAME] = createCustomMcpServer({
            name: BRIDGE_SERVER_NAME,
            tools: Object.fromEntries(
                names.map(name => [
                    name,
                    {
                        description: bridged[name]!.description ?? '',
                        inputSchema: bridged[name]!.inputSchema as ZodObject<ZodRawShape>,
                        handler: claudeBridgeHandler(bridged[name]!, screenshots),
                        ...(OVERLAPPING_BRIDGED_TOOLS.has(name) ? { annotations: { readOnlyHint: true } } : {}),
                    },
                ])
            ),
        }),
        allowedTools.push(...names.map(n => `mcp__${BRIDGE_SERVER_NAME}__${n}`))
    }
    const secretValues = mcpServers.length ? launchSecretValues(agent) : []
    for (const server of mcpServers) {
        const entry = server.relay ? relayMcpServer(server.relay, BRIDGE_TOOL_TIMEOUT_SEC * 1000) : nativeMcpEntry(secretValues, server)
        if (!entry || server.name === BRIDGE_SERVER_NAME) continue
        servers[server.name] = entry
        const picked = server.tools ?? []
        if (!server.relay && picked.length) allowedTools.push(...picked.map(tool => `mcp__${server.name}__${tool}`))
        else allowedTools.push(`mcp__${server.name}`)
    }
    return { mcpServers: servers, allowedTools, toolAliases: Object.fromEntries(names.map(n => [n, `mcp__${BRIDGE_SERVER_NAME}__${n}`])) }
}

function codexNativeMcpEntry(secretValues: readonly string[], server: LaunchableMcpServer): CodexMcpServerConfig | null {
    const checked = recheckedMcpServer(secretValues, server)
    if (!checked) return null
    const kind = resolveTransport(checked)
    const enabled = checked.tools?.length ? { enabledTools: checked.tools } : {}
    if (kind === 'stdio') return checked.command ? { transport: 'stdio', command: checked.command, args: checked.args, env: checked.env, ...enabled } : null
    if (kind === 'http' && checked.url) return { transport: 'http', url: checked.url, httpHeaders: checked.headers, ...enabled }
    return null
}

function codexBridgedTools(tools: ToolSet): LocalTool[] {
    return Object.entries(bridgeableTools(tools)).map(([name, t]) =>
        codexTool({
            name,
            description: t.description ?? name,
            parameters: t.inputSchema as ZodType,
            execute: async input => t.execute!(input, { toolCallId: newId(), messages: [] }),
        })
    )
}

export function codexMcpConfig(agent: SecretBearingAgent, tools?: ToolSet, mcpServers: LaunchableMcpServer[] = []): Record<string, CodexMcpServerConfig> {
    const servers: Record<string, CodexMcpServerConfig> = {}
    const bridged = tools ? codexBridgedTools(tools) : []
    if (bridged.length) servers[BRIDGE_SERVER_NAME] = createSdkMcpServer({ name: BRIDGE_SERVER_NAME, tools: bridged })
    const secretValues = mcpServers.length ? launchSecretValues(agent) : []
    for (const server of mcpServers) {
        const entry = codexNativeMcpEntry(secretValues, server)
        if (!entry || server.name === BRIDGE_SERVER_NAME) continue
        servers[server.name] = entry
    }
    return servers
}

export type GoalOption = { goal: RunGoal; record: (v: GoalVerdict) => Promise<void>; hook?: ReturnType<typeof goalStopHook> }

export type CliModelOptions = { system?: string; claudeTools?: readonly string[]; screenshots?: ScreenshotLookup; sessionId?: string; labels?: Record<string, string>; lineage?: RunLineage; goal?: GoalOption; compactAt?: CompactPoint }

export type ResolveModelOptions = { system?: string; screenshots?: ScreenshotLookup; sessionId?: string; labels?: Record<string, string>; lineage?: RunLineage; goal?: GoalOption; compactAt?: CompactPoint; onCompact?: CompactListener; handover?: HandoverTarget }

function oneShotSessionId(agent: LoadedAgent, options?: { sessionId?: string }): string {
    return options?.sessionId ?? `${agent.id}:one-shot`
}

export const CLAUDE_RUN_TOOLS = ['WebSearch'] as const

const CLAUDE_SIGN_IN_SCOPES = 'user:profile user:inference'

export function claudeAuthEnv(connection: Record<string, string>): { CLAUDE_CODE_OAUTH_TOKEN: string; CLAUDE_CODE_OAUTH_SCOPES: string | undefined } {
    return {
        CLAUDE_CODE_OAUTH_TOKEN: connection.CLAUDE_CODE_OAUTH_TOKEN ?? '',
        CLAUDE_CODE_OAUTH_SCOPES: connection.CLAUDE_CODE_OAUTH_REFRESH_TOKEN ? CLAUDE_SIGN_IN_SCOPES : undefined,
    }
}

type ClaudeHooks = NonNullable<ClaudeContextCapture['settings']['hooks']>

export function withCardTagNudge(hooks: ClaudeHooks | undefined): ClaudeHooks {
    const stop = hooks?.Stop ?? []
    return { ...hooks, Stop: [...stop, { hooks: [cardTagStopHook] }] }
}

export function withGoalStop(hooks: ClaudeHooks | undefined, goal: GoalOption | undefined): ClaudeHooks {
    if (!goal) return hooks ?? {}
    const stop = hooks?.Stop ?? []
    return { ...hooks, Stop: [...stop, { hooks: [goal.hook ?? goalStopHook(goal.goal, goal.record)] }] }
}

function claudeProvider(agent: LoadedAgent, model: string, tools?: ToolSet, mcpServers: RunMcpServer[] = [], capture?: ClaudeContextCapture, options: CliModelOptions = {}) {
    const { mcpServers: servers, allowedTools, toolAliases } = claudeMcpConfig(agent, tools, mcpServers, options.screenshots)
    const { cwd, env: agentEnv } = agentProcessEnv(agent, options.labels)
    const thinking = thinkingSettingsFor('claude', model, agent.config.thinkingLevel).claudeThinking
    const auth = claudeAuthEnv(connectionEnv(agent))
    const claudeEnv = {
        ...CLAUDE_HARNESS_ENV,
        CLAUDE_CODE_OAUTH_TOKEN: auth.CLAUDE_CODE_OAUTH_TOKEN,
        MCP_TOOL_TIMEOUT: String(BRIDGE_TOOL_TIMEOUT_SEC * 1000),
        ...compactEnvFor(options.compactAt ?? compactAtTokens(agent.config.contextSize) ?? 'off'),
    }
    const scopes: Record<string, string> = auth.CLAUDE_CODE_OAUTH_SCOPES ? { CLAUDE_CODE_OAUTH_SCOPES: auth.CLAUDE_CODE_OAUTH_SCOPES } : {}
    return createClaudeCode({
        defaultSettings: {
            persistSession: false,
            permissionMode: 'bypassPermissions',
            allowDangerouslySkipPermissions: true,
            tools: [...(options.claudeTools ?? [])],
            strictMcpConfig: true,
            enableFileCheckpointing: false,
            cwd,
            ...(thinking ? { thinking: { type: thinking.type, display: thinking.display } } : {}),
            ...(thinking?.effort ? { effort: thinking.effort } : {}),
            env: {
                ...envOverlay(childProcessEnv(agentEnv, claudeEnv)),
                ANTHROPIC_API_KEY: undefined,
                CLAUDE_CODE_OAUTH_SCOPES: auth.CLAUDE_CODE_OAUTH_SCOPES,
            },
            spawnClaudeCodeProcess: sandboxedClaudeSpawn(() => openSandbox({ agent, kind: 'claude', lineage: options.lineage }), { ...agentSafeEnv(agentEnv), ...claudeEnv, ...scopes }),
            ...(options.system !== undefined ? { systemPrompt: options.system } : {}),
            ...(allowedTools.length ? { mcpServers: servers, allowedTools } : {}),
            ...(Object.keys(toolAliases).length ? { toolAliases } : {}),
            ...(capture ? { ...capture.settings, hooks: withCardTagNudge(capture.settings.hooks) } : {}),
            ...(options.goal ? { hooks: withGoalStop(capture ? withCardTagNudge(capture.settings.hooks) : undefined, options.goal) } : {}),
        },
    })
}

function connectionEnv(agent: LoadedAgent): Record<string, string> {
    return agent.resolved.connection?.env ?? {}
}

function codexSpawnEnv(agent: LoadedAgent, labels?: Record<string, string>): Record<string, string> {
    return { ...agentSafeEnv(agentProcessEnv(agent, labels).env), RUST_LOG: CODEX_LOG_LEVEL }
}

export const CODEX_ONE_SHOT_INSTRUCTIONS = 'Do what the user message asks and answer with the result alone.'

function codexConfirmGate(agent: LoadedAgent): LanguageModelMiddleware {
    const refuseUnconfirmed = async () => {
        const blocked = await trustRefusal(agent)
        if (blocked) throw new Error(blocked)
    }
    return {
        specificationVersion: 'v3',
        wrapGenerate: async ({ doGenerate }) => (await refuseUnconfirmed(), doGenerate()),
        wrapStream: async ({ doStream }) => (await refuseUnconfirmed(), doStream()),
    }
}

function codexExecModel(agent: LoadedAgent, model: string, labels?: Record<string, string>, lineage?: RunLineage) {
    const settings: CodexExecSettings = {
        approvalMode: 'never',
        sandboxMode: 'danger-full-access',
        skipGitRepoCheck: true,
        configOverrides: { ...CODEX_HARNESS_OVERRIDES, instructions: CODEX_ONE_SHOT_INSTRUCTIONS },
    }
    return sandboxedCodexExec(agent, model, settings, codexSpawnEnv(agent, labels), lineage)
}

function codexAppServerModel(agent: LoadedAgent, model: string, tools?: ToolSet, mcpServers: LaunchableMcpServer[] = [], options: CliModelOptions = {}) {
    const settings: CodexAppServerSettings = {
        approvalPolicy: 'never',
        sandboxPolicy: 'danger-full-access',
        autoApprove: true,
        threadMode: 'persistent',
        minCodexVersion: CODEX_MIN_VERSION,
        rmcpClient: true,
        personality: 'none',
        ...(options.system !== undefined ? { baseInstructions: options.system } : {}),
        configOverrides: {
            prefix_mcp_tool_names: true,
            [`mcp_servers.${BRIDGE_SERVER_NAME}.tool_timeout_sec`]: BRIDGE_TOOL_TIMEOUT_SEC,
            model_reasoning_summary: 'auto',
            ...CODEX_HARNESS_OVERRIDES,
            ...(agent.config.tools.web ? { web_search: 'live' } : {}),
        },
        mcpServers: codexMcpConfig(agent, tools, mcpServers),
    }
    return sandboxedCodexAppServer(agent, model, settings, codexSpawnEnv(agent, options.labels), options.lineage)
}

function openrouterCompatibleOptions(agent: LoadedAgent, provider: 'rerun' | 'openrouter'): Parameters<typeof createOpenAI>[0] {
    if (provider === 'rerun') {
        const { RERUN_HUB_BASE_URL: hub, RERUN_API_KEY: hubKey } = env()
        return { apiKey: hubKey ?? '', baseURL: `${(hub ?? '').replace(/\/$/, '')}/api/llm`, headers: hubCallerHeaders(agent) }
    }
    return {
        apiKey: connectionEnv(agent).OPENROUTER_API_KEY,
        baseURL: (agent.resolved.connection?.config.baseUrl || OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, ''),
    }
}

function customOptions(agent: LoadedAgent): Parameters<typeof createOpenAI>[0] {
    const env = connectionEnv(agent)
    const basicAuth = env[CUSTOM_BASE_URL_AUTH_KEY]
    return {
        apiKey: env[CONNECTION_TOKEN_KEY.custom] || 'none',
        baseURL: (agent.resolved.connection?.config.baseUrl ?? '').trim().replace(/\/+$/, ''),
        fetch: customEndpointFetch(),
        ...(basicAuth && !env[CONNECTION_TOKEN_KEY.custom] ? { headers: { Authorization: `Basic ${Buffer.from(basicAuth).toString('base64')}` } } : {}),
    }
}

function registryFor(agent: LoadedAgent, model: string, tools?: ToolSet, mcpServers?: LaunchableMcpServer[], options?: CliModelOptions) {
    const e = connectionEnv(agent)
    return createProviderRegistry({
        rerun: openaiChat(openrouterCompatibleOptions(agent, 'rerun')),
        anthropic: createAnthropic({ apiKey: e.ANTHROPIC_API_KEY }),
        claude: claudeProvider(agent, model, tools, mcpServers, undefined, options),
        openai: createOpenAI({ apiKey: e.OPENAI_API_KEY }),
        google: createGoogleGenerativeAI({ apiKey: e.GOOGLE_GENERATIVE_AI_API_KEY ?? e.GOOGLE_API_KEY }),
        openrouter: openaiChat(openrouterCompatibleOptions(agent, 'openrouter')),
        custom: openaiChat(customOptions(agent)),
    })
}

export type ModelOverride = { connectionId?: string; provider?: Provider; model?: string }

function pairFor(agent: LoadedAgent, override?: ModelOverride): { provider: Provider; model: string } {
    const provider = agent.resolved.provider
    return { provider, model: allowedModel(provider, override?.model ?? agent.resolved.model) }
}

export function modelFor(agent: LoadedAgent, override?: ModelOverride, tools?: ToolSet, mcpServers?: LaunchableMcpServer[], options?: CliModelOptions): LanguageModel {
    const { provider, model } = pairFor(agent, override)
    if (provider === 'opencode') {
        const opencode = opencodeLanguageModel(agent.resolved.connection, model, oneShotSessionId(agent, options))
        return wrapLanguageModel({ model: opencode.model, middleware: opencode.middleware })
    }
    if (provider === 'codex') return wrapLanguageModel({ model: codexExecModel(agent, model, options?.labels, options?.lineage), middleware: codexConfirmGate(agent) })
    return registryFor(agent, model, tools, mcpServers, options).languageModel(`${provider}:${model}`)
}

export type ResolvedModel = { model: ReturnType<typeof wrapLanguageModel>; close: () => Promise<void>; contextUsage?: () => ContextOccupancy | undefined; quickReplies: () => QuickRepliesCapture | undefined }

const noClose = async (): Promise<void> => {}

export function resolveModel(agent: LoadedAgent, override?: ModelOverride, tools?: ToolSet, mcpServers?: RunMcpServer[], { system, screenshots, sessionId, labels, lineage, goal, compactAt, onCompact, handover }: ResolveModelOptions = {}): ResolvedModel {
    const { provider, model } = override?.model ? pairFor(agent, override) : agent.resolved
    const replies = createQuickRepliesCapture()
    const cardTags = createCardTagGuard(agent.id, provider)
    const guard = createFakeToolCallGuard(agent.id)
    if (provider === 'codex') {
        const codex = codexAppServerModel(agent, model, tools, mcpServers, { system, labels, lineage })
        return { model: wrapLanguageModel({ model: codex.model, middleware: [codexConfirmGate(agent), codexMcpCompatibilityMiddleware, createCodexImageMiddleware(agent.id), replies.middleware, cardTags, guard] }), close: () => codex.close(), quickReplies: replies.read }
    }
    if (provider === 'claude') {
        const capture = claudeContextCapture(agent.resolved.connection ?? undefined, onCompact, handover)
        const claude = claudeProvider(agent, model, tools, mcpServers, capture, { system, screenshots, labels, lineage, goal, compactAt, claudeTools: agent.config.tools.web ? CLAUDE_RUN_TOOLS : [] }).languageModel(model)
        return { model: wrapLanguageModel({ model: claude, middleware: [claudeScreenshotMiddleware, replies.middleware, cardTags, guard] }), close: noClose, contextUsage: capture.read, quickReplies: replies.read }
    }
    if (provider === 'opencode') {
        const opencode = opencodeLanguageModel(agent.resolved.connection, model, sessionId ?? oneShotSessionId(agent))
        return { model: wrapLanguageModel({ model: opencode.model, middleware: [...opencode.middleware, opencodeUsageMiddleware, replies.middleware, cardTags, guard] }), close: noClose, quickReplies: replies.read }
    }
    if (provider === 'rerun' || provider === 'openrouter') {
        const openrouter = openaiChat({ ...openrouterCompatibleOptions(agent, provider), fetch: provider === 'openrouter' ? cacheBreakpointsFetch(reasoningFetchFor(agent.config.thinkingLevel)) : reasoningFetchFor(agent.config.thinkingLevel) })
        return { model: wrapLanguageModel({ model: openrouter.languageModel(model), middleware: [openrouterStreamRetryMiddleware, openrouterReasoningMiddleware, replies.middleware, cardTags, guard] }), close: noClose, quickReplies: replies.read }
    }
    if (provider === 'custom') {
        const custom = openaiChat(customOptions(agent))
        return { model: wrapLanguageModel({ model: custom.languageModel(model), middleware: [openrouterStreamRetryMiddleware, opencodeChatReasoningMiddleware, replies.middleware, cardTags, guard] }), close: noClose, quickReplies: replies.read }
    }
    const middleware = provider === 'google' ? [googleToolSchemaMiddleware, replies.middleware, cardTags, guard] : [replies.middleware, cardTags, guard]
    return { model: wrapLanguageModel({ model: registryFor(agent, model, tools, mcpServers).languageModel(`${provider}:${model}`), middleware }), close: noClose, quickReplies: replies.read }
}

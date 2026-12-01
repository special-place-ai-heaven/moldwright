import { SANDBOX_UNAVAILABLE, type McpServerStatus } from '@moldwright/contracts'
import type { McpServer } from '../agents/types.js'
import type { SecretBearingAgent } from '../agents/shared-env.js'
import { isAuthError } from './mcp-auth.js'
import { SHELL_NEEDS_CONFIRM } from '../agents/everos-allowlist.js'
import { probeMcp, resolveTransport, type McpProbe, type McpSpawn } from './mcp.js'

export const MCP_STATUS_TIMEOUT_MS = 15_000

export function classifyProbe(name: string, probe: McpProbe): McpServerStatus {
    if (probe.ok) return { name, status: 'connected', transport: probe.transport, toolCount: probe.toolNames.length }
    if (probe.code === 'launch_refused_secret') return { name, status: 'config_error', code: probe.code, transport: probe.transport, toolCount: 0, error: probe.error }
    if (probe.code === 'env_ref_unresolved') return { name, status: 'config_error', code: probe.code, missingEnv: probe.missingEnv, transport: probe.transport, toolCount: 0, error: probe.error }
    if (probe.error === SHELL_NEEDS_CONFIRM || probe.error?.startsWith(`${SANDBOX_UNAVAILABLE}:`)) return { name, status: 'config_error', transport: probe.transport, toolCount: 0, error: probe.error }
    return { name, status: isAuthError(probe.error) ? 'needs_auth' : 'error', transport: probe.transport, toolCount: 0, error: probe.error }
}

export async function probeMcpStatuses(agent: SecretBearingAgent, servers: McpServer[], spawn: McpSpawn): Promise<McpServerStatus[]> {
    return Promise.all(
        servers.map(async server =>
            server.disabledReason
                ? { name: server.name, status: 'disabled' as const, code: server.disabledReason, transport: resolveTransport(server), toolCount: 0 }
                : classifyProbe(server.name, await probeMcp(agent, server, { spawn, timeoutMs: MCP_STATUS_TIMEOUT_MS })),
        ),
    )
}

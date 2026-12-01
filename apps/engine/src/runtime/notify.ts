import type { MessageAuthor, NotificationKind } from '@moldwright/contracts'
import { env } from '../config/env.js'
import { nowIso } from '../lib/ids.js'
import { logger } from '../lib/logger.js'

export type { NotificationKind }

export type NotificationEvent =
    | 'agent.notification'
    | 'agent.message.completed'
    | 'agent.schedule.completed'
    | 'agent.trigger.completed'
    | 'agent.session.created'
    | 'agent.schedule.created'
    | 'agent.trigger.created'
    | 'box.connection.connected'

export type NotificationPayload = {
    event: NotificationEvent
    kind: NotificationKind
    agentId: string | null
    sessionId: string | null
    runId: string | null
    message: string
    metadata: Record<string, unknown> | null
    title: string | null
    source: string | null
    originAgentId: string | null
    timestamp: string
}

export type NotificationInput = {
    event?: NotificationEvent
    kind: NotificationKind
    agentId: string | null
    sessionId?: string | null
    runId?: string | null
    message: string
    metadata?: Record<string, unknown> | null
    title?: string | null
    source?: string | null
    originAgentId?: string | null
}

export function authorMetadata(author: MessageAuthor | undefined): { authorId?: string } {
    return author ? { authorId: author.id } : {}
}

const TIMEOUT_MS = 5000

export async function sendNotification(input: NotificationInput): Promise<{ delivered: boolean; reason?: string }> {
    const { RERUN_HUB_BASE_URL: hub, RERUN_API_KEY: token } = env()
    if (!hub || !token) {
        logger.debug({ agent: input.agentId }, 'notification skipped: webhook not configured')
        return { delivered: false, reason: 'webhook not configured' }
    }
    const url = `${hub.replace(/\/$/, '')}/api/webhooks/engine`

    const payload: NotificationPayload = {
        event: input.event ?? 'agent.notification',
        kind: input.kind,
        agentId: input.agentId,
        sessionId: input.sessionId ?? null,
        runId: input.runId ?? null,
        message: input.message,
        metadata: input.metadata ?? null,
        title: input.title ?? null,
        source: input.source ?? null,
        originAgentId: input.originAgentId ?? null,
        timestamp: nowIso(),
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify(payload),
            signal: controller.signal,
        })
        if (!res.ok) {
            logger.warn({ agent: input.agentId, status: res.status }, 'notification delivery failed')
            return { delivered: false, reason: `status ${res.status}` }
        }
        return { delivered: true }
    } catch (err) {
        logger.warn({ agent: input.agentId, err: String(err) }, 'notification delivery error')
        return { delivered: false, reason: err instanceof Error ? err.message : String(err) }
    } finally {
        clearTimeout(timer)
    }
}

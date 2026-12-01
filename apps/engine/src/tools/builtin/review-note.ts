import { REVIEW_NOTE_MAX_CHARS, reviewNoteBodySchema } from '@moldwright/contracts'
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { agentSecretValues } from '../../agents/shared-env.js'
import type { RunContext } from '../../runtime/context.js'

export function reviewNoteTools(ctx: RunContext): ToolSet {
    const slot = ctx.reviewNote
    if (!slot) return {}
    return {
        stage_review_note: tool({
            description:
                `Hand your review note to the dispatcher, which posts it on the pull request after this run ends and counts its EVIDENCE lines when your final answer accepts commit ${slot.head}. Call it once, with the final note: calling it again with a different note withdraws the note for this whole run, and then only the EVIDENCE lines of your answer count. Do not post the same note yourself.`,
            inputSchema: z.object({
                head: z.string().describe('The full 40-character head commit you reviewed.'),
                body: z.string().describe(`The note to post, with one EVIDENCE line per ask, at most ${REVIEW_NOTE_MAX_CHARS} characters.`),
            }),
            execute: async ({ head, body }) => {
                if (head !== slot.head) return `Not staged: this review is for commit ${slot.head}, not ${head}.`
                if (!reviewNoteBodySchema.safeParse(body).success) return `Not staged: the note must be 1 to ${REVIEW_NOTE_MAX_CHARS} characters of well-formed text.`
                if (agentSecretValues(ctx.agent).some(secret => body.includes(secret))) return 'Not staged: the note contains a secret. Nothing was kept; write it without the secret.'
                const staging = slot.stage(body)
                if (staging === 'staged') return 'Staged. The dispatcher posts it once your run ends with your verdict.'
                if (staging === 'unchanged') return 'Already staged with this exact text.'
                return 'Withdrawn: this run staged a different note before, so no note will be posted. Write every EVIDENCE line in your final answer.'
            },
        }),
    }
}

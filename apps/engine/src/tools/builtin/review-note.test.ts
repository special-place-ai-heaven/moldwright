import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-review-note-tool-'))
process.env.RERUN_API_KEY = ''

const { describe, expect, it } = await import('vitest')
const { reviewNoteTools } = await import('./review-note.js')
const { reviewNoteSlot } = await import('../../runtime/review-note.js')
const { REVIEW_NOTE_MAX_CHARS } = await import('@moldwright/contracts')

type StageTool = { execute: (args: { head: string; body: string }, options: { toolCallId: string; messages: [] }) => Promise<string> }

const head = 'c'.repeat(40)
const secret = 'sk-review-secret-0123456789'

function reviewer(slot = reviewNoteSlot(head)) {
    const tools = reviewNoteTools({ agent: { id: 'reviewer', env: { GITHUB_TOKEN: secret } }, sessionId: 's', reviewNote: slot } as never)
    const stage = tools.stage_review_note as unknown as StageTool
    return { slot, stage: (args: { head: string; body: string }) => stage.execute(args, { toolCallId: 'c', messages: [] }) }
}

describe('stage_review_note', () => {
    it('is offered only to a run launched with a review note', () => {
        expect(reviewNoteTools({ agent: { id: 'reviewer', env: {} }, sessionId: 's' } as never)).toEqual({})
        expect(Object.keys(reviewNoteTools({ agent: { id: 'reviewer', env: {} }, sessionId: 's', reviewNote: reviewNoteSlot(head) } as never))).toEqual(['stage_review_note'])
    })

    it('stages the note of the launch head once and keeps an identical retry', async () => {
        const { slot, stage } = reviewer()
        expect(await stage({ head, body: 'EVIDENCE 1: a' })).toMatch(/^Staged/)
        expect(await stage({ head, body: 'EVIDENCE 1: a' })).toMatch(/^Already staged/)
        expect(slot.committed()).toEqual({ head, body: 'EVIDENCE 1: a' })
    })

    it('refuses another head, an empty or oversized body, ill-formed text and a body carrying a secret', async () => {
        const { slot, stage } = reviewer()
        expect(await stage({ head: 'd'.repeat(40), body: 'EVIDENCE 1: a' })).toMatch(/^Not staged/)
        expect(await stage({ head: head.toUpperCase(), body: 'EVIDENCE 1: a' })).toMatch(/^Not staged/)
        expect(await stage({ head, body: '' })).toMatch(/^Not staged/)
        expect(await stage({ head, body: 'x'.repeat(REVIEW_NOTE_MAX_CHARS + 1) })).toMatch(/^Not staged/)
        expect(await stage({ head, body: 'EVIDENCE 1: \ud800' })).toMatch(/^Not staged/)
        expect(await stage({ head, body: `EVIDENCE 1: ${secret}` })).toMatch(/^Not staged: the note contains a secret/)
        expect(slot.committed()).toBeNull()
    })

    it('withdraws the note for the whole run once a different body is staged', async () => {
        const { slot, stage } = reviewer()
        await stage({ head, body: 'EVIDENCE 1: a' })
        expect(await stage({ head, body: 'EVIDENCE 1: b' })).toMatch(/^Withdrawn/)
        expect(await stage({ head, body: 'EVIDENCE 1: a' })).toMatch(/^Withdrawn/)
        expect(slot.committed()).toBeNull()
    })
})

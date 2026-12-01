import { z } from 'zod'

export const REVIEW_NOTE_MAX_CHARS = 30000

export const reviewNoteHeadSchema = z.string().regex(/^[0-9a-f]{40}$/, 'head must be the 40 lowercase hex characters of the commit')
export const reviewNoteBodySchema = z
    .string()
    .min(1)
    .max(REVIEW_NOTE_MAX_CHARS)
    .refine(body => body.isWellFormed(), 'body must be well-formed text')

export const reviewNoteRequestSchema = z.object({ head: reviewNoteHeadSchema }).strict()
export const reviewNoteSchema = z.object({ head: reviewNoteHeadSchema, body: reviewNoteBodySchema }).strict()

export type ReviewNoteRequest = z.infer<typeof reviewNoteRequestSchema>
export type ReviewNote = z.infer<typeof reviewNoteSchema>

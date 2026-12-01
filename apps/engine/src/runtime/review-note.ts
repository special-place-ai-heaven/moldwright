import type { ReviewNote } from '@moldwright/contracts'

export type ReviewNoteStaging = 'staged' | 'unchanged' | 'conflict' | 'withdrawn'

export type ReviewNoteSlot = {
    readonly head: string
    stage: (body: string) => ReviewNoteStaging
    committed: () => ReviewNote | null
}

export function reviewNoteSlot(head: string): ReviewNoteSlot {
    let staged: ReviewNote | null = null
    let withdrawn = false
    return Object.freeze({
        head,
        stage: (body: string): ReviewNoteStaging => {
            if (withdrawn) return 'withdrawn'
            if (staged === null) {
                staged = Object.freeze({ head, body })
                return 'staged'
            }
            if (staged.body === body) return 'unchanged'
            staged = null
            withdrawn = true
            return 'conflict'
        },
        committed: () => staged,
    })
}

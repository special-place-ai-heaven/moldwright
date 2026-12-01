import { z } from 'zod'

const storedPasskeySchema = z.object({
    id: z.string(),
    credentialId: z.string(),
    publicKey: z.string(),
    counter: z.number(),
    transports: z.array(z.string()).optional(),
    name: z.string(),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
})

const twoStepRecordSchema = z.object({
    recovery: z.object({ factorId: z.string(), sealedSecret: z.string() }).optional(),
    salt: z.string().optional(),
    codes: z.array(z.object({ hash: z.string(), usedAt: z.string().nullable() })).optional(),
    passkeys: z.array(storedPasskeySchema).optional(),
    challenge: z.object({ value: z.string(), purpose: z.enum(['register', 'sign-in']), expiresAt: z.string() }).optional(),
})

export type TwoStepRecord = z.infer<typeof twoStepRecordSchema>
export type StoredPasskey = z.infer<typeof storedPasskeySchema>

export function readTwoStepRecord(raw: unknown): TwoStepRecord {
    if (raw === null || raw === undefined) return {}
    const parsed = twoStepRecordSchema.safeParse(raw)
    if (!parsed.success) throw new Error('The stored two-step record cannot be read.')
    return parsed.data
}

export const PASSKEY_NAME_MAX = 60

export const PASSKEY_MAX = 10

export const BACKUP_CODE_COUNT = 10

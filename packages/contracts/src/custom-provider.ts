import { z } from 'zod'
import { discoveredModelSchema } from './connection.js'

export const CUSTOM_DEFAULT_CONTEXT_WINDOW = 128_000

export const customProbeInputSchema = z.object({
    baseUrl: z.url(),
    apiKey: z.string().trim().optional(),
    model: z.string().trim().min(1).optional(),
})
export type CustomProbeInput = z.infer<typeof customProbeInputSchema>

export const customProbeProblemSchema = z.enum(['unreachable', 'unauthorized', 'not_listed', 'model_refused'])
export type CustomProbeProblem = z.infer<typeof customProbeProblemSchema>

export const customProbeResultSchema = z.object({
    baseUrl: z.string(),
    models: z.array(discoveredModelSchema),
    problem: customProbeProblemSchema.nullable(),
    detail: z.string().nullable(),
})
export type CustomProbeResult = z.infer<typeof customProbeResultSchema>

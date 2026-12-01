import englishKit from '@moldwright/i18n/messages/en/kit.json'
import { z } from 'zod'

import { EXPERT_PROFILE_OPTIONS } from '@moldwright/contracts'
import { EXPERT_AVAILABILITIES, EXPERT_TYPES } from './options'

export { EXPERT_AVAILABILITIES, EXPERT_TYPES } from './options'

const budgetValues: readonly string[] = EXPERT_PROFILE_OPTIONS.budgets
const skillValues: readonly string[] = EXPERT_PROFILE_OPTIONS.skills
const languageValues: readonly string[] = EXPERT_PROFILE_OPTIONS.languages

export type ExpertValidationMessage = keyof typeof englishKit.experts.validation

export function buildEditExpertSchema(message: (key: ExpertValidationMessage) => string) {
    return z.object({
        name: z
            .string()
            .trim()
            .min(1, message('nameRequired'))
            .max(80, message('nameTooLong'))
            .refine(value => !/[<>]/.test(value), message('nameInvalid')),
        type: z.enum(EXPERT_TYPES),
        email: z.string().trim().min(1, message('emailRequired')).email(message('emailInvalid')),
        location: z.string().trim(),
        bio: z.string().trim().max(4000, message('bioTooLong')),
        availability: z.enum(EXPERT_AVAILABILITIES),
        budget: z.string().trim().refine(value => value === '' || budgetValues.includes(value), message('budgetInvalid')),
        avatar_url: z.string().trim(),
        banner_url: z.string().trim(),
        skills: z.array(z.string()).refine(values => values.every(value => skillValues.includes(value)), message('skillInvalid')),
        languages: z.array(z.string()).refine(values => values.every(value => languageValues.includes(value)), message('languageInvalid')),
        x_url: z.string().trim(),
        linkedin_url: z.string().trim(),
        github_url: z.string().trim(),
        website_url: z.string().trim(),
    })
}

export const editExpertSchema = buildEditExpertSchema(key => englishKit.experts.validation[key])

export type EditExpertValues = z.infer<typeof editExpertSchema>

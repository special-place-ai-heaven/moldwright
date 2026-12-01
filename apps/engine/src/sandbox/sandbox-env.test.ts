import { describe, expect, it } from 'vitest'
import { envSpecLines, sandboxChildEnv } from './sandbox-env.js'

describe('sandboxChildEnv secret deny classes', () => {
    const base = {
        GITHUB_PAT: 'probe-dummy',
        github_pat: 'probe-dummy',
        MY_CLIENT_SECRET_ID: 'probe-dummy',
        SMTP_PASSWD: 'probe-dummy',
        DATABASE_URL: 'postgres://u:p@db.example/x',
        SENTRY_URL: 'https://abc@o1.example/2',
        BROKEN_URL: '::not a url',
        SIGNING_KEY_PEM: 'probe-dummy',
        GOOGLE_APPLICATION_CREDENTIALS: '/probe/dummy.json',
        STATUS_URL: 'https://api.example/v1',
        PATTERN_MODE: 'x',
    }
    const denied = ['GITHUB_PAT', 'github_pat', 'MY_CLIENT_SECRET_ID', 'SMTP_PASSWD', 'DATABASE_URL', 'SENTRY_URL', 'BROKEN_URL', 'SIGNING_KEY_PEM', 'GOOGLE_APPLICATION_CREDENTIALS']

    it('keeps secret-shaped names and credentialed URLs out of the env and the spec lines', () => {
        const env = sandboxChildEnv('shell', base)
        const specLines = envSpecLines(env)
        expect(denied.filter(name => name in env)).toEqual([])
        expect(denied.filter(name => specLines.includes(`env ${name}`))).toEqual([])
    })

    it('keeps a URL without credentials, a PAT-prefixed name and PATH', () => {
        const env = sandboxChildEnv('shell', base)
        expect(env).toMatchObject({ STATUS_URL: 'https://api.example/v1', PATTERN_MODE: 'x', PATH: expect.any(String) })
        expect(envSpecLines(env)).toEqual(expect.arrayContaining(['env STATUS_URL', 'env PATTERN_MODE']))
    })

    it('emits no spec line for a credentialed URL handed straight to envSpecLines', () => {
        expect(envSpecLines({ DATABASE_URL: 'postgres://u:p@db.example/x', STATUS_URL: 'https://api.example/v1' })).toEqual(['env STATUS_URL'])
    })
})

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
        const env = sandboxChildEnv('shell', base, [])
        const specLines = envSpecLines(env, [])
        expect(denied.filter(name => name in env)).toEqual([])
        expect(denied.filter(name => specLines.includes(`env ${name}`))).toEqual([])
    })

    it('keeps a URL without credentials, a PAT-prefixed name and PATH', () => {
        const env = sandboxChildEnv('shell', base, [])
        expect(env).toMatchObject({ STATUS_URL: 'https://api.example/v1', PATTERN_MODE: 'x', PATH: expect.any(String) })
        expect(envSpecLines(env, [])).toEqual(expect.arrayContaining(['env STATUS_URL', 'env PATTERN_MODE']))
    })

    it('emits no spec line for a credentialed URL handed straight to envSpecLines', () => {
        expect(envSpecLines({ DATABASE_URL: 'postgres://u:p@db.example/x', STATUS_URL: 'https://api.example/v1' }, [])).toEqual(['env STATUS_URL'])
    })
})

describe('sandboxChildEnv agent secret values, aligned name classes and URL values', () => {
    const secretValues = ['p9-dummy-ghtok-0001', 'p9-dummy-stripe-0001']
    const base = {
        MY_SETTING: 'p9-dummy-ghtok-0001',
        STRIPE_SK: 'p9-dummy-stripe-0001',
        NPM_AUTH: 'plain-value',
        X_TOKENS: 'plain-value',
        MY_COOKIE: 'plain-value',
        AUTH_HEADER: 'plain-value',
        SENTRY_DSN: 'plain-value',
        DATABASE_URL: 'postgres://db.example/x',
        STATUS_URL: 'https://api.example/v1?password=plain',
        LINK: 'https://api.example/v1?token=plain',
        DOCS_LINK: 'https://api.example/v1?api_key=plain',
        GITHUB_PAT: 'plain-value',
        PAT: 'plain-value',
        FOO_COMPAT: 'plain-value',
        COMPAT: 'plain-value',
        HOME_URL: 'https://api.example/v1?page=2',
    }
    const denied = ['MY_SETTING', 'STRIPE_SK', 'NPM_AUTH', 'X_TOKENS', 'MY_COOKIE', 'AUTH_HEADER', 'SENTRY_DSN', 'DATABASE_URL', 'STATUS_URL', 'LINK', 'DOCS_LINK', 'GITHUB_PAT', 'PAT']

    it('drops agent secret values under any name, the aligned secret names and URLs with a secret query from the env and the spec lines', () => {
        const env = sandboxChildEnv('shell', base, secretValues)
        const specLines = envSpecLines(env, secretValues)
        expect(denied.filter(name => name in env)).toEqual([])
        expect(denied.filter(name => specLines.includes(`env ${name}`))).toEqual([])
    })

    it('keeps COMPAT, FOO_COMPAT and a URL without userinfo or a secret query', () => {
        const env = sandboxChildEnv('shell', base, secretValues)
        expect(env).toMatchObject({ FOO_COMPAT: 'plain-value', COMPAT: 'plain-value', HOME_URL: 'https://api.example/v1?page=2' })
        expect(envSpecLines(env, secretValues)).toEqual(expect.arrayContaining(['env FOO_COMPAT', 'env COMPAT', 'env HOME_URL']))
    })

    it('emits no spec line for an agent secret value handed straight to envSpecLines', () => {
        expect(envSpecLines({ MY_SETTING: 'p9-dummy-ghtok-0001', PLAIN: 'ok' }, secretValues)).toEqual(['env PLAIN'])
    })
})

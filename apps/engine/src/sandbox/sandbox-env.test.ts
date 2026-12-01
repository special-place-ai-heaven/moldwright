import { describe, expect, it, vi } from 'vitest'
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

describe('sandboxChildEnv containment, URL credentials in any value, kept names and engine settings', () => {
    const secretValues = ['p9-dummy-ghtok-0001']
    const base = {
        HEADER_LINE: 'Bearer p9-dummy-ghtok-0001',
        PADDED_SETTING: 'p9-dummy-ghtok-0001 ',
        JSON_SETTING: '{"headers":{"x":"p9-dummy-ghtok-0001"}}',
        REDIS_URL: 'user:pw@host:6379',
        DB_LINK: 'jdbc:postgresql://u:pw@db.example/x',
        SPACED_LINK: '  https://u:pw@db.example/x',
        TOKEN_ONLY_LINK: 'https://tok@db.example/x',
        S3_LINK: 'https://bucket.example/o?X-Amz-Signature=abc',
        S3_CRED_LINK: 'https://bucket.example/o?X-Amz-Credential=abc',
        GCS_LINK: 'https://storage.example/o?X-Goog-Signature=abc',
        CALLBACK_LINK: 'https://app.example/cb#access_token=abc',
        LC_API_TOKEN: 'plain-value',
        LC_DB_URL: 'postgres://u:pw@db.example/x',
        STATUS_URL: 'https://api.example/v1',
        PLAIN: 'ok',
    }
    const denied = ['HEADER_LINE', 'PADDED_SETTING', 'JSON_SETTING', 'REDIS_URL', 'DB_LINK', 'SPACED_LINK', 'TOKEN_ONLY_LINK', 'S3_LINK', 'S3_CRED_LINK', 'GCS_LINK', 'CALLBACK_LINK', 'LC_API_TOKEN', 'LC_DB_URL']

    it.each(denied)('keeps %s out of the env and the spec lines', name => {
        const env = sandboxChildEnv('shell', base, secretValues)
        expect(name in env).toBe(false)
        expect(envSpecLines({ [name]: base[name as keyof typeof base] }, secretValues)).toEqual([])
    })

    it('keeps a URL without credentials and a plain value', () => {
        const env = sandboxChildEnv('shell', base, secretValues)
        expect(env).toMatchObject({ STATUS_URL: 'https://api.example/v1', PLAIN: 'ok' })
        expect(envSpecLines(env, secretValues)).toEqual(expect.arrayContaining(['env STATUS_URL', 'env PLAIN']))
    })

    it('keeps the engine networking settings when an agent secret value collides with them', () => {
        const colliding = ['127.0.0.1,localhost', 'http://127.0.0.1:3128']
        const env = sandboxChildEnv('shell', { PLAIN: 'ok' }, colliding)
        expect(env).toMatchObject({ NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:3128', HTTPS_PROXY: 'http://127.0.0.1:3128' })
        expect(envSpecLines(env, colliding)).toEqual(expect.arrayContaining(['env NO_PROXY', 'env no_proxy', 'env HTTP_PROXY', 'env HTTPS_PROXY']))
    })

    it('keeps the engine locale, PATH, HOME and TMPDIR when an agent secret value collides with them', () => {
        vi.stubEnv('LANG', 'en_US.UTF-8')
        try {
            const env = sandboxChildEnv('shell', { PLAIN: 'ok' }, ['en_US.UTF-8', '/tmp/home', '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'])
            expect(env).toMatchObject({ LANG: 'en_US.UTF-8', HOME: '/tmp/home', TMPDIR: '/tmp', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' })
        } finally {
            vi.unstubAllEnvs()
        }
    })

    it('drops an engine LC_ name that is a secret name', () => {
        vi.stubEnv('LC_API_TOKEN', 'plain-value')
        try {
            expect('LC_API_TOKEN' in sandboxChildEnv('shell', {}, [])).toBe(false)
        } finally {
            vi.unstubAllEnvs()
        }
    })
})

describe('sandboxChildEnv URL value shapes and webhook names', () => {
    const base = {
        JSON_LINKS: '{"a":"https://x.example","b":"https://y.example/?token=t"}',
        JSON_QUERY_LINKS: '{"a":"https://x.example/?p=1","b":"https://y.example/?token=t"}',
        COMMA_LINKS: 'https://x.example,https://y.example/?token=t',
        COMMA_QUERY_LINKS: 'https://x.example/?p=1,https://y.example/?token=t',
        PIPE_LINKS: 'https://x.example/?p=1|https://y.example/?token=t',
        NESTED_LINK: 'https://x.example/?next=https%3A%2F%2Fu%3Apw%40h.example',
        ENCODED_SETTING: 'next=https%3A%2F%2Fu%3Apw%40h.example',
        ENCODED_QUERY_SETTING: 'next=https%3A%2F%2Fh.example%2F%3Ftoken%3Dt',
        BROKEN_ESCAPE: 'https://x.example/?next=%E0%A4%A',
        BARE_PASSWORD: ':pw@host:6379',
        EMPTY_USER_LINK: 'redis://:pw@h.example',
        SLASH_PASSWORD: 'u:pa/ss@host',
        SLASH_PASSWORD_LINK: 'redis://u:pa/ss@h.example',
        SLACK_WEBHOOK_URL: 'https://hooks.example/services/T0/B0/x',
        DISCORD_WEBHOOK: 'plain-value',
        REPO_REMOTE: 'git@github.com:o/r.git',
        CONTACT: 'a@b.example',
        STATUS_URL: 'https://api.example/v1',
        MIRRORS: 'https://x.example,https://y.example/',
        PROFILE_LINK: 'https://social.example/@user',
        SPACE_PATH: 'https://x.example/a%20b',
        DATE_FORMAT: '%Y-%m-%d',
        PROGRESS: '100% done',
    }
    const denied = ['JSON_LINKS', 'JSON_QUERY_LINKS', 'COMMA_LINKS', 'COMMA_QUERY_LINKS', 'PIPE_LINKS', 'NESTED_LINK', 'ENCODED_SETTING', 'ENCODED_QUERY_SETTING', 'BROKEN_ESCAPE', 'BARE_PASSWORD', 'EMPTY_USER_LINK', 'SLASH_PASSWORD', 'SLASH_PASSWORD_LINK', 'SLACK_WEBHOOK_URL', 'DISCORD_WEBHOOK']
    const kept = ['REPO_REMOTE', 'CONTACT', 'STATUS_URL', 'MIRRORS', 'PROFILE_LINK', 'SPACE_PATH', 'DATE_FORMAT', 'PROGRESS']

    it.each(denied)('keeps %s out of the env and the spec lines', name => {
        expect(name in sandboxChildEnv('shell', base, [])).toBe(false)
        expect(envSpecLines({ [name]: base[name as keyof typeof base] }, [])).toEqual([])
    })

    it.each(kept)('keeps %s in the env and the spec lines', name => {
        expect(sandboxChildEnv('shell', base, [])[name]).toBe(base[name as keyof typeof base])
        expect(envSpecLines({ [name]: base[name as keyof typeof base] }, [])).toEqual([`env ${name}`])
    })

    it('drops a URL whose secret parameter comes after a comma, under a plain name and under a _URL name', () => {
        const comma = 'https://mcp.example/mcp?ids=1,2&access_token=t0k-0001'
        const env = sandboxChildEnv('shell', { SETTING: comma, SERVICE_URL: comma }, [])
        expect('SETTING' in env).toBe(false)
        expect('SERVICE_URL' in env).toBe(false)
        expect(envSpecLines({ SETTING: comma, SERVICE_URL: comma }, [])).toEqual([])
    })

    it('drops a percent-encoded agent secret value under a plain name', () => {
        const punctuated = 'p9+dummy/ghtok=0003'
        const encoded = encodeURIComponent(punctuated)
        expect('PLAIN_SETTING' in sandboxChildEnv('shell', { PLAIN_SETTING: encoded }, [punctuated])).toBe(false)
        expect(envSpecLines({ PLAIN_SETTING: encoded }, [punctuated])).toEqual([])
    })

    it('keeps the engine proxy settings', () => {
        const env = sandboxChildEnv('shell', {}, [])
        expect(envSpecLines(env, [])).toEqual(expect.arrayContaining(['env HTTP_PROXY', 'env HTTPS_PROXY', 'env ALL_PROXY', 'env npm_config_proxy', 'env NO_PROXY']))
    })
})

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-shared-env-'))

const { describe, expect, it } = await import('vitest')
const { agentSecretValues, secretValuesOf, writeSharedEnv } = await import('./shared-env.js')

describe('agentSecretValues', () => {
    it('collects every shared.env value, whatever its name, except the known non-secret ones', async () => {
        await writeSharedEnv({ GITHUB_PAT: 'p9-dummy-pat-0001', DB_PASSWD: 'p9-dummy-passwd-0001', AWS_REGION_NAME: 'p9-dummy-aws-0001', GH_TOKEN: 'p9-dummy-ghtok-0001', PLAIN_SETTING: 'p9-dummy-plain-0001', EVEROS_URL: 'https://everos.example', GIT_AUTHOR_EMAIL: 'dev@example.test' })
        const values = agentSecretValues({ id: 'shared-env-agent', env: {} })
        expect(values).toEqual(expect.arrayContaining(['p9-dummy-pat-0001', 'p9-dummy-passwd-0001', 'p9-dummy-aws-0001', 'p9-dummy-ghtok-0001', 'p9-dummy-plain-0001', 'dev@example.test']))
        expect(values).not.toContain('https://everos.example')
    })
})

describe('secretValuesOf', () => {
    it('collects the values of names holding WEBHOOK', () => {
        expect(secretValuesOf({ SLACK_WEBHOOK_URL: 'https://hooks.example/p9-dummy-hook-0001', DISCORD_WEBHOOK: 'p9-dummy-discord-0001', team_webhook: 'p9-dummy-team-0001', PLAIN_SETTING: 'p9-dummy-plain-0001' })).toEqual([
            'https://hooks.example/p9-dummy-hook-0001',
            'p9-dummy-discord-0001',
            'p9-dummy-team-0001',
        ])
    })
})

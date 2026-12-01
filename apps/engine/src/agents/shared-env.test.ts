import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-shared-env-'))

const { describe, expect, it } = await import('vitest')
const { agentSecretValues, writeSharedEnv } = await import('./shared-env.js')

describe('agentSecretValues', () => {
    it('collects the shared.env values whose name the sandbox secret-name list flags', async () => {
        await writeSharedEnv({ GITHUB_PAT: 'p9-dummy-pat-0001', DB_PASSWD: 'p9-dummy-passwd-0001', AWS_REGION_NAME: 'p9-dummy-aws-0001', GH_TOKEN: 'p9-dummy-ghtok-0001', PLAIN_SETTING: 'p9-dummy-plain-0001' })
        const values = agentSecretValues({ id: 'shared-env-agent', env: {} })
        expect(values).toEqual(expect.arrayContaining(['p9-dummy-pat-0001', 'p9-dummy-passwd-0001', 'p9-dummy-aws-0001', 'p9-dummy-ghtok-0001']))
        expect(values).not.toContain('p9-dummy-plain-0001')
    })
})

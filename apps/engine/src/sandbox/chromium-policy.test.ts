import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const engineRoot = new URL('../../', import.meta.url)
const MANAGED_DIRS = ['/etc/chromium/policies/managed', '/etc/opt/chrome/policies/managed', '/etc/opt/chrome_for_testing/policies/managed']

describe('managed Chromium policy (C7)', () => {
    it('blocks local and internal pages, devtools, file pickers and download prompts', () => {
        const policy = JSON.parse(readFileSync(new URL('sandbox/chromium-policy.json', engineRoot), 'utf8'))
        expect(policy).toEqual({
            URLBlocklist: ['file://*', 'chrome://*', 'devtools://*', 'view-source:*', 'chrome-extension://*'],
            DeveloperToolsAvailability: 2,
            AllowFileSelectionDialogs: false,
            PromptForDownloadLocation: false,
            DownloadDirectory: expect.stringMatching(/^\/tmp\//),
        })
    })

    it('is installed by the image as root, 0644 in root-owned 0755 folders, before the engine user takes over', () => {
        const lines = readFileSync(new URL('Dockerfile', engineRoot), 'utf8').split('\n')
        const userAt = lines.indexOf('USER rerun')
        const installAt = lines.findIndex(line => line.startsWith('RUN install -d -o root -g root -m 0755 ') && MANAGED_DIRS.every(dir => line.includes(dir)))
        expect(installAt).toBeGreaterThan(-1)
        expect(installAt).toBeLessThan(userAt)
        for (const dir of MANAGED_DIRS) {
            const copyAt = lines.indexOf(`COPY --chown=root:root --chmod=0644 apps/engine/sandbox/chromium-policy.json ${dir}/moldwright.json`)
            expect(copyAt).toBeGreaterThan(installAt)
            expect(copyAt).toBeLessThan(userAt)
        }
    })
})

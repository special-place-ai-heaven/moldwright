import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-selftest-'))
const { capabilityFault } = await import('./selftest.js')

const status = (capEff: string): string => `Name:\tmw-sbx\nUid:\t1000\t1000\t1000\t1000\nCapInh:\t0000000000000000\nCapPrm:\t${capEff}\nCapEff:\t${capEff}\n`
const KILL_ONLY = '0000000000000020'
const NONE = '0000000000000000'

describe('capabilityFault', () => {
    it('passes a supervisor holding exactly CAP_KILL and a sandboxed process holding nothing', () => {
        expect(capabilityFault({ supervisor: status(KILL_ONLY), sandboxed: status(NONE) })).toBeNull()
    })

    it.each([
        ['the supervisor also holds CAP_SETUID', status('00000000000000a0'), status(NONE)],
        ['the supervisor holds nothing', status(NONE), status(NONE)],
        ['the supervisor holds everything', status('000001ffffffffff'), status(NONE)],
        ['the supervisor status has no CapEff line', 'Name:\tmw-sbx\n', status(NONE)],
        ['the sandboxed process holds CAP_KILL', status(KILL_ONLY), status(KILL_ONLY)],
        ['the sandboxed process status has no CapEff line', status(KILL_ONLY), ''],
    ])('fails when %s', (_case, supervisor, sandboxed) => {
        expect(capabilityFault({ supervisor, sandboxed })).toEqual(expect.any(String))
    })
})

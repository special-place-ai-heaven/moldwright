import { runSandboxSelftest } from '../../sandbox/selftest.js'
import { probeSecrets } from '../../sandbox/status.js'

const printLines = (lines: string[]): void => {
    process.stdout.write(lines.map(line => `${line}\n`).join(''))
}

export async function sandboxSelftestCommand(): Promise<void> {
    const selftest = await runSandboxSelftest()
    printLines(selftest.output)
    const result = selftest.passed ? await probeSecrets() : selftest
    if (result !== selftest) printLines(result.output)
    if (result.passed) {
        process.stdout.write('sandbox: available\n')
        return
    }
    process.stdout.write(`sandbox: unavailable: ${result.reason}\n`)
    process.exitCode = 1
}

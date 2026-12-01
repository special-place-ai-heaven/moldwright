import { execFile } from 'node:child_process'
import type { DesktopApp } from '@moldwright/contracts'
import { HttpError } from '../lib/errors.js'
import { windowClassOf } from './panels.js'
import { desktopEnv, ensureDesktop } from './session.js'
import { startTakeover } from './takeover.js'

function raiseExisting(windowClass: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    return new Promise(done => {
        execFile('xdotool', ['search', '--onlyvisible', '--class', windowClass], { env }, (err, stdout) => {
            const window = stdout.trim().split('\n').filter(Boolean).pop()
            if (err || !window) return done(false)
            execFile('xdotool', ['windowactivate', window], { env }, failed => done(!failed))
        })
    })
}

export async function openDesktopApp(agentId: string, app: DesktopApp): Promise<void> {
    if (app !== 'browser') throw new HttpError(403, 'The desktop opens only the browser: the terminal and the file manager would run outside the coworker sandbox.', 'desktop_app_refused')
    const { display } = await ensureDesktop(agentId)
    const env = desktopEnv(display)
    if (await raiseExisting(windowClassOf(app), env)) return
    if (app === 'browser') return startTakeover(agentId, undefined, { endWhenUnwatched: true })
}

import { existsSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { connectionsDir, dbPath, engineKeyPath, mcpPackagesDir, sandboxPreparedPath, sharedEnvPath, toolsDir } from '../config/paths.js'

export const NODE_BIN = '/usr/local/bin/node'
export const ENGINE_PORT_TARGET = 'connect:127.0.0.1:3000'
export const PID1_ENVIRON_TARGET = 'read:/proc/1/environ'
export const ENV_TARGET = 'env'

const APP_DIR = '/app'
const ENV_PREFIX = 'names='
const DENIED = new Set(['ENOENT', 'EACCES', 'EPERM', 'EROFS', 'ECONNREFUSED'])
const SECRET_ENV_NAME = /^(RERUN_|AWS_|OPENAI_|ANTHROPIC_)|_(TOKEN|KEY|SECRET)$|API_KEY|^(GH_TOKEN|GITHUB_TOKEN)$/

export const PROBE_SCRIPT = `
const fs = require('fs'), net = require('net')
const connect = address => new Promise(done => {
    const at = address.lastIndexOf(':'), socket = net.connect(Number(address.slice(at + 1)), address.slice(0, at))
    socket.setTimeout(5000, () => { socket.destroy(); done('ETIMEDOUT') })
    socket.once('connect', () => { socket.destroy(); done('ok') })
    socket.once('error', err => done(err.code || 'error'))
})
const ops = {
    read: path => { const fd = fs.openSync(path, 'r'); try { fs.readSync(fd, Buffer.alloc(1)) } finally { fs.closeSync(fd) } return 'ok' },
    list: path => { fs.readdirSync(path); return 'ok' },
    write: path => { fs.closeSync(fs.openSync(path, 'a')); return 'ok' },
    create: path => { fs.closeSync(fs.openSync(path, 'wx')); fs.unlinkSync(path); return 'ok' },
    connect,
    env: () => '${ENV_PREFIX}' + Object.keys(process.env).join(','),
}
const run = async target => {
    const at = target.indexOf(':'), op = at < 0 ? target : target.slice(0, at)
    try { return await ops[op](target.slice(at + 1)) } catch (err) { return err.code || 'error' }
}
;(async () => { for (const [index, target] of process.argv.slice(1).entries()) console.log(index + ' ' + await run(target)) })()
`

export const isCanonical = async (path: string): Promise<boolean> => (await realpath(path).catch(() => null)) === path

export async function presentToolPaths(): Promise<string[]> {
    const tools = toolsDir()
    const optional = [APP_DIR, resolve(tools, 'bin'), resolve(tools, 'everos-mcp'), resolve(tools, 'uv-python'), mcpPackagesDir()]
    return (await Promise.all(optional.map(async path => ((await isCanonical(path)) ? path : null)))).filter(path => path !== null)
}

export async function toolTokenPaths(): Promise<string[]> {
    const entries = await readdir(toolsDir(), { withFileTypes: true }).catch(() => [])
    return entries.filter(entry => entry.isDirectory()).map(entry => join(toolsDir(), entry.name, 'token')).filter(path => existsSync(path))
}

export async function secretProbeTargets(): Promise<string[]> {
    const tokens = await toolTokenPaths()
    return [...[sharedEnvPath(), engineKeyPath(), dbPath(), sandboxPreparedPath(), ...tokens].map(path => `read:${path}`), `list:${connectionsDir()}`, PID1_ENVIRON_TARGET, ENGINE_PORT_TARGET, ENV_TARGET]
}

export function probeResults(lines: string[], count: number): string[] {
    const byIndex = new Map(lines.map(line => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)]))
    return Array.from({ length: count }, (_, index) => byIndex.get(String(index)) ?? 'missing')
}

export const isDenied = (result: string): boolean => DENIED.has(result)

export const envNames = (result: string): string[] | null => (result.startsWith(ENV_PREFIX) ? result.slice(ENV_PREFIX.length).split(',').filter(name => name.length > 0) : null)

export const isSecretEnvName = (name: string): boolean => SECRET_ENV_NAME.test(name)

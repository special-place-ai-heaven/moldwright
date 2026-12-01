import { existsSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { connectionsDir, dbPath, engineKeyPath, mcpPackagesDir, sandboxPreparedPath, sharedEnvPath, toolsDir } from '../config/paths.js'

export const NODE_BIN = '/usr/local/bin/node'
export const ENGINE_PORT_TARGET = 'connect:127.0.0.1:3000'
export const PID1_ENVIRON_TARGET = 'environ:/proc/1/environ'
export const ENV_TARGET = 'env'
export const COMM_OP_PREFIX = 'comm:'
const PID1_COMM_TARGET = `${COMM_OP_PREFIX}/proc/1/comm`

const APP_DIR = '/app'
const ENV_PREFIX = 'names='
const COMM_PREFIX = 'comm='
const DIGEST_SEPARATOR = ' sha256='
const DENIED = new Set(['ENOENT', 'EACCES', 'EPERM', 'EROFS', 'ECONNREFUSED'])

export const PROBE_SCRIPT = `
const fs = require('fs'), net = require('net')
const report = entries => '${ENV_PREFIX}' + entries.map(([name]) => name).join(',') + '${DIGEST_SEPARATOR}' + entries.map(([, value]) => require('crypto').createHash('sha256').update(value).digest('hex')).join(',')
const environEntry = entry => { const at = entry.indexOf('='); return at < 0 ? [entry, ''] : [entry.slice(0, at), entry.slice(at + 1)] }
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
    env: () => report(Object.entries(process.env)),
    comm: path => '${COMM_PREFIX}' + fs.readFileSync(path, 'utf8').replace(/\\n$/, ''),
    environ: path => report(fs.readFileSync(path, 'utf8').split('\\0').filter(entry => entry.length > 0).map(environEntry)),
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
    return [...[sharedEnvPath(), engineKeyPath(), dbPath(), sandboxPreparedPath(), ...tokens].map(path => `read:${path}`), `list:${connectionsDir()}`, PID1_ENVIRON_TARGET, PID1_COMM_TARGET, ENGINE_PORT_TARGET, ENV_TARGET]
}

export function probeResults(lines: string[], count: number): string[] {
    const byIndex = new Map(lines.map(line => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)]))
    return Array.from({ length: count }, (_, index) => byIndex.get(String(index)) ?? 'missing')
}

export const isDenied = (result: string): boolean => DENIED.has(result)

export const commName = (result: string): string | null => (result.startsWith(COMM_PREFIX) ? result.slice(COMM_PREFIX.length) : null)

const envFields = (result: string): { names: string; digests: string | null } | null => {
    if (!result.startsWith(ENV_PREFIX)) return null
    const at = result.lastIndexOf(DIGEST_SEPARATOR)
    return at < 0 ? { names: result.slice(ENV_PREFIX.length), digests: null } : { names: result.slice(ENV_PREFIX.length, at), digests: result.slice(at + DIGEST_SEPARATOR.length) }
}

const commaList = (text: string): string[] => text.split(',').filter(item => item.length > 0)

export const envNames = (result: string): string[] | null => {
    const fields = envFields(result)
    return fields ? commaList(fields.names) : null
}

export const envDigests = (result: string): string[] | null => {
    const digests = envFields(result)?.digests
    return digests === null || digests === undefined ? null : commaList(digests)
}

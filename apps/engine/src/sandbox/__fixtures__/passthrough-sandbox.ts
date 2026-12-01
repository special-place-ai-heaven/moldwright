import { mcpCwdDir, workspaceDir } from '../../config/paths.js'
import type { OpenSandbox } from '../sandbox-exec.js'

export const PASSTHROUGH_LAUNCHER = 'mw-sbx'

export const passthroughSandbox: OpenSandbox = async ({ agent, kind }) => ({
    command: PASSTHROUGH_LAUNCHER,
    argv: (cmd, args) => [cmd, ...args],
    env: base => base,
    cwd: kind === 'mcp' ? mcpCwdDir(agent.id) : workspaceDir(agent.id),
    runDir: '',
    bridgePorts: '',
    close: async () => {},
})

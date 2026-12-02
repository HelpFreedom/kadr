import { execFile, spawn } from 'node:child_process'
import { promises as fs, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export const CODEX_CRITIC = 'kadr-critic'

const HOOKS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse'] as const
const SESSION_SOURCE = '/<session-flags>/config.toml'
const quote = (value: string) => JSON.stringify(value).replace(/\x7f/g, '\\u007f')
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

interface HookEntry {
  source?: string
  sourcePath?: string
  eventName?: string
  command?: string
  key?: string
  currentHash?: string
  enabled?: boolean
}

/** Ask the installed CLI for the hashes of the exact hooks it parsed. */
function listHooks(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<HookEntry[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, [...args, 'app-server', '--stdio'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
    const lines = createInterface({ input: proc.stdout })
    const timer = setTimeout(() => fail('timed out discovering session hooks'), 12_000)
    let done = false
    const finish = () => {
      if (done) return false
      done = true
      clearTimeout(timer)
      lines.close()
      proc.stdin.destroy()
      proc.kill()
      return true
    }
    const fail = (message: string) => {
      if (finish()) reject(new Error(message))
    }
    const send = (message: object) => proc.stdin.write(`${JSON.stringify(message)}\n`)
    proc.once('error', (err) => fail(err.message))
    proc.once('exit', (code) => fail(`app-server exited (${code ?? 'signal'})`))
    proc.stdin.on('error', (err) => fail(err.message))
    let bytes = 0
    proc.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 2_000_000) fail('app-server hook response is too large')
    })
    // Catch terminal errors before the first request (including a missing CLI).
    lines.on('line', (line) => {
      try {
        const reply = JSON.parse(line)
        if ((reply.id === 0 || reply.id === 1) && reply.error) {
          fail(`app-server rejected ${reply.id === 0 ? 'initialize' : 'hooks/list'}`)
          return
        }
        if (reply.id === 0) {
          send({ method: 'initialized' })
          send({ id: 1, method: 'hooks/list', params: { cwds: [cwd] } })
        } else if (reply.id === 1) {
          const hooks = reply.result?.data?.[0]?.hooks
          if (!Array.isArray(hooks)) return fail('app-server did not list hooks for the project')
          if (finish()) resolve(hooks)
        }
      } catch {
        fail('invalid app-server hook response')
      }
    })
    send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'kadr', version: '1' }, capabilities: { experimentalApi: true } } })
  })
}

export function hookTrust(entries: HookEntry[], commands: Map<string, string>): string {
  const trusted: string[] = []
  for (const [event, command] of commands) {
    const matches = entries.filter((h) => h.source === 'sessionFlags' && h.command === command
      && h.eventName === event[0].toLowerCase() + event.slice(1))
    if (matches.length !== 1 || !matches[0].enabled) throw new Error(`missing session hook ${event}`)
    const { sourcePath, key, currentHash } = matches[0]
    if (sourcePath !== SESSION_SOURCE || !key?.startsWith(`${SESSION_SOURCE}:`)
      || !currentHash || !/^sha256:[a-f0-9]{64}$/.test(currentHash)) {
      throw new Error(`invalid trust metadata for ${event}`)
    }
    trusted.push(`${quote(key)}={trusted_hash=${quote(currentHash)}}`)
  }
  return `hooks.state={${trusted.join(',')}}`
}

interface CodexLaunch {
  bin: string
  node: string
  cwd: string
  env: NodeJS.ProcessEnv
  assets: string
  port: number
  token: string
  hint: string
  critic: { description: string; prompt: string; tools?: string[] }
}

export async function prepareCodexSession(options: CodexLaunch): Promise<{ args: string[]; dispose: () => void }> {
  const { bin, node, cwd, env, assets, port, token, hint, critic } = options
  const dir = await fs.mkdtemp(join(tmpdir(), 'kadr-codex-'))
  let disposed = false
  const dispose = () => {
    if (disposed) return
    try {
      rmSync(dir, { recursive: true, force: true })
      disposed = true
    } catch (err) { console.warn('[codex] session cleanup:', err) }
  }
  try {
    const handshake = join(dir, 'session.json')
    const tools = critic.tools?.filter((tool) => tool.startsWith('mcp__kadr__')) ?? []
    if (!tools.includes('mcp__kadr__kadr_review_frames')) throw new Error('the Kadr critic definition is incomplete')
    await fs.writeFile(handshake, JSON.stringify({ port, token, hint, tools }), { mode: 0o600, flag: 'wx' })
    const role = join(dir, 'critic.toml')
    const instructions = `${critic.prompt}\n\nThe kadr_review_frames MCP result includes the contact sheet images. ` +
      'Inspect those images, request smaller batches for close-ups, and return the result in your final answer.'
    await fs.writeFile(role, `name=${quote(CODEX_CRITIC)}\ndescription=${quote(critic.description)}\n` +
      `developer_instructions=${quote(instructions)}\n\n[features]\nshell_tool=false\napps=false\nplugins=false\n` +
      'request_permissions_tool=false\nmemories=false\n', { mode: 0o600, flag: 'wx' })
    const args: string[] = []
    const config = (setting: string) => args.push('-c', setting)
    config(`mcp_servers.kadr={command=${quote(node)},args=[${quote(join(assets, 'mcp-bridge.cjs'))},${quote(String(port))}],` +
      `env={KADR_MCP_HANDSHAKE=${quote(handshake)}},startup_timeout_sec=30,tool_timeout_sec=1800}`)
    config(`agents.${CODEX_CRITIC}={config_file=${quote(role)},description=${quote(critic.description)}}`)
    const commands = new Map<string, string>()
    for (const event of HOOKS) {
      const command = [node, join(assets, 'codex-hook.cjs'), handshake, event].map(shellQuote).join(' ')
      const setting = event === 'SessionStart' ? ',additionalContextLimit=0' : event === 'PreToolUse' ? ',onFailure="block"' : ''
      config(`hooks.${event}=[{hooks=[{type="command",command=${quote(command)},timeout=10${setting}}]}]`)
      commands.set(event, command)
    }
    const [entries, standalone] = await Promise.all([
      listHooks(bin, args, cwd, env),
      new Promise<boolean>((resolve) => execFile(bin, ['--help'], { cwd, env, timeout: 3000 }, (err, help) =>
        resolve(!err && help.includes('--no-daemon'))))
    ])
    config(hookTrust(entries, commands))
    // Keep the editor's proxy when a separately started daemon has a different one.
    return { args: standalone ? ['--no-daemon', ...args] : args, dispose }
  } catch (err) {
    dispose()
    throw new Error(`Codex session integration failed (${String(err)}). Use a Codex CLI with session hooks (tested with 0.173.0).`)
  }
}

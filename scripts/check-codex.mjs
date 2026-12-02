// Run with node scripts/check-codex.mjs. No CLI login or editor window is needed.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

const hook = fileURLToPath(new URL('../electron/codex-hook.cjs', import.meta.url))
const source = await readFile(new URL('../electron/codex.ts', import.meta.url), 'utf8')
const { hookTrust } = await import('data:text/javascript;base64,' + Buffer.from(transformSync(source, { loader: 'ts', format: 'esm' }).code).toString('base64'))

test('only the exact session hook can be trusted', () => {
  const sourcePath = '/<session-flags>/config.toml'
  const command = "'/usr/bin/node' '/tmp/kadr hook.cjs'"
  const commands = new Map([['SessionStart', command]])
  const entry = { source: 'sessionFlags', sourcePath, key: `${sourcePath}:session_start:0:0`, command,
    currentHash: 'sha256:' + 'a'.repeat(64), enabled: true, eventName: 'sessionStart' }
  const project = { ...entry, source: 'project', key: '/project/.codex/hooks.json:session_start:0:0' }
  assert.equal(hookTrust([project, entry], commands), `hooks.state={"${entry.key}"={trusted_hash="${entry.currentHash}"}}`)
  for (const bad of [project, { ...entry, enabled: false }, { ...entry, sourcePath: '/elsewhere' },
    { ...entry, command: 'some other command' }, { ...entry, currentHash: 'unknown' }]) {
    assert.throws(() => hookTrust([bad], commands))
  }
  assert.throws(() => hookTrust([entry, entry], commands))
})

test('startup skills, reviewer allowlist and user-only ledger updates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kadr-codex-test-'))
  const auth = join(dir, 'session.json')
  const token = 'test-secret'
  const posted = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8').on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      posted.push({ route: request.url, token: request.headers['x-kadr-token'], body: JSON.parse(body) })
      response.writeHead(200).end()
    })
  })
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const frames = 'mcp__kadr__kadr_review_frames'
    await writeFile(auth, JSON.stringify({ port: server.address().port, token, tools: [frames], hint: 'test Kadr system hint' }), { mode: 0o600 })
    function run(event, input = {}) {
      return new Promise((resolve, reject) => {
        const proc = execFile(process.execPath, [hook, auth, event], (err, stdout) => {
          if (err) reject(err)
          else resolve(stdout.trim() ? JSON.parse(stdout) : null)
        })
        Readable.from([JSON.stringify(input)]).pipe(proc.stdin)
      })
    }
    for (const source of ['startup', 'resume', 'compact']) {
      const { hookSpecificOutput } = await run('SessionStart', { source })
      assert.match(hookSpecificOutput.additionalContext, /test Kadr system hint/)
      assert.match(hookSpecificOutput.additionalContext, /LOOK → ACT → VERIFY/)
      assert.match(hookSpecificOutput.additionalContext, /kadr-music.*kadr-motion.*kadr-3d/)
    }
    const reviewer = { agent_type: 'kadr-critic' }
    const guard = (input) => run('PreToolUse', input)
    assert.equal(await guard({ ...reviewer, tool_name: frames }), null)
    assert.equal((await guard({ tool_name: frames })).decision, 'block')
    assert.equal((await guard({ ...reviewer, tool_name: 'mcp__kadr__kadr_eval' })).decision, 'block')
    assert.equal(await guard({ tool_name: 'mcp__kadr__kadr_eval' }), null)
    assert.equal((await guard({ tool_name: 'collaborationspawn_agent', tool_input: reviewer })).decision, 'block')
    assert.equal(await guard({ tool_name: 'collaborationspawn_agent', tool_input: { ...reviewer, fork_turns: 'none' } }), null)
    assert.equal(await guard({ ...reviewer, tool_name: 'collaborationsend_message', tool_input: { target: '/root' } }), null)
    assert.equal((await guard({ ...reviewer, tool_name: 'collaborationsend_message', tool_input: { target: '/root/other' } })).decision, 'block')
    await run('UserPromptSubmit', { ...reviewer, agent_id: 'child', prompt: 'a child task' })
    const prompt = 'начало'.repeat(100) + 'конец'
    await run('UserPromptSubmit', { prompt })
    assert.deepEqual(posted, [{ route: '/turn', token, body: { head: prompt.slice(0, 256), tail: prompt.slice(-256) } }])
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

#!/usr/bin/env node
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const http = require('node:http')

const CRITIC = 'kadr-critic'
const FRESH = 'Start kadr-critic with a fresh context. Set fork_turns to "none" (fork_context to false in the older tool).'
const block = (reason) => ({ decision: 'block', reason })

function guard(data, tools) {
  const name = data.tool_name
  const args = data.tool_input
  if (data.agent_type === CRITIC) {
    if (tools.includes(name) || (name === 'collaborationsend_message' && args?.target === '/root')) return
    return block('The Kadr critic can use the review, state and measurement tools for the live timeline.')
  }
  if (args?.agent_type === CRITIC && (
    (name === 'collaborationspawn_agent' && args.fork_turns !== 'none') ||
    (name === 'spawn_agent' && args.fork_context === true)
  )) return block(FRESH)
  if (typeof name === 'string' && name.startsWith('mcp__kadr__kadr_review_')) {
    return block('Run the independent kadr-critic to open or submit a Kadr review.')
  }
}

function turn(session, data) {
  if (data.agent_id || data.agent_type || typeof data.prompt !== 'string') return
  const body = JSON.stringify({ head: data.prompt.slice(0, 256), tail: data.prompt.slice(-256) })
  const req = http.request({
    host: '127.0.0.1', port: session.port, path: '/turn', method: 'POST', timeout: 1500,
    headers: { 'Content-Type': 'application/json', 'x-kadr-token': session.token }
  }, (res) => { res.resume() })
  req.on('error', () => {})
  req.on('timeout', () => req.destroy())
  req.end(body)
}

function startup(session, data) {
  if (data.agent_id || data.agent_type) return
  const src = readFileSync(join(__dirname, 'skills', 'kadr-editor', 'SKILL.md'), 'utf8')
  const base = src.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
    `${session.hint}\n${FRESH}\n` +
    'Load the relevant specialist guide using kadr_skill (kadr-music for music, kadr-motion for graphics, ' +
    'kadr-3d for 3D work). Use kadr_skill to open the linked references. View the PNGs from kadr_snapshot ' +
    'and kadr_sheet with your image tool. The critic sees the rendered sheets in kadr_review_frames.\n\n' + base } }
}

function main() {
  const session = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const data = JSON.parse(readFileSync(0, 'utf8'))
  const event = process.argv[3]
  if (event === 'UserPromptSubmit') return turn(session, data)
  const result = event === 'PreToolUse' ? guard(data, session.tools) : startup(session, data)
  if (result) process.stdout.write(`${JSON.stringify(result)}\n`)
}

try { main() } catch (err) {
  console.error(`Kadr Codex hook failed (${err.name})`)
  process.exitCode = 1
}

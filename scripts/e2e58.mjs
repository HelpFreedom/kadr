// Real Electron + FFmpeg. No project mutations. Compare the worker result
// to the direct implementation, including every curve and every beat.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { buildSync } from 'esbuild'
import { connectEditor } from './editor-cdp.mjs'

const code = buildSync({
  entryPoints: ['electron/audioRange.ts'], tsconfig: 'tsconfig.node.json',
  bundle: true, write: false, platform: 'node', format: 'cjs'
}).outputFiles[0].text
const m = { exports: {} }
new Function('module', 'require', code)(m, createRequire(import.meta.url))
const file = resolve('resources/music/happy-beats-business-moves-vol-10-by-ende-dot-app.mp3')
const req = { duration: 15, audioSegments: [
  { path: file, inPoint: 0, start: 0, duration: 15, gain: 1, speed: 1, fadeIn: 0, fadeOut: 0 }
] }
const { ws, ev } = await connectEditor()
try {
  const run = request => ev(`window.kadr.audioAnalyze(${JSON.stringify(request)})`, true)
  const expected = await m.exports.analyzeRange(req)
  assert(expected.beats.length > 10)
  const [first, failed, next] = await Promise.allSettled([run(req), run({ ...req, duration: -1 }), run(req)])
  assert.equal(first.status, 'fulfilled', String(first.reason))
  assert.deepEqual(first.value, JSON.parse(JSON.stringify(expected)))
  console.log('PASS  worker matches direct analysis for music, beats, rhythm and curves')
  assert.equal(failed.status, 'rejected')
  assert.match(failed.reason.message, /bad duration/)
  assert.deepEqual(next.value, first.value)
  console.log('PASS  failed analysis leaves the queue usable')
  const silence = await run({ duration: 300, audioSegments: [] })
  assert.equal(silence.curves.rms.length, 1 + Math.floor(300 * 44100 / 512))
  assert(!silence.curves.rms.some(Boolean) && !silence.beats.length)
  console.log('PASS  silent five-minute range')
} finally { ws.close() }

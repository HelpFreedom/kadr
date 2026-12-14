// Run from the Kadr root. Optional .kadr arguments are opened read-only.
// node scripts/check-state-pages.mjs [project.kadr ...]
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { Readable } from 'node:stream'
import { buildSync, transformSync } from 'esbuild'
import { z } from 'zod'

const source = readFileSync('electron/mcp-bridge.cjs', 'utf8')
const slice = (first, end) => {
  const i = source.indexOf(first), j = source.indexOf(end, i)
  assert(i >= 0 && j > i)
  return source.slice(i, j)
}
const code = buildSync({
  stdin: { contents: ['src/state/store', 'src/presets', 'src/engine/voiceDefects']
    .map(x => 'export * from "./' + x + '.ts"').join('\n'), resolveDir: process.cwd(), loader: 'ts' },
  tsconfig: 'tsconfig.web.json', bundle: true, write: false, platform: 'node', format: 'cjs'
}).outputFiles[0].text
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null } })
globalThis.window = { kadr: {} }
const ed = (new Function('module', 'require', code + '\nreturn module.exports'))({ exports: {} }, createRequire(import.meta.url))
const state = ed.useEditor.getState
const tools = {}
let evaluate = body => runInNewContext('(async()=>{' + body + '})()', { window: { kadrEditor: ed } })
const server = { registerTool(name, spec, fn) { tools[name] = opts => fn(z.object(spec.inputSchema).parse(opts)) } }
runInNewContext(slice('const MAX_TEXT', 'const server = new McpServer') +
  slice('function statePage(', "server.registerTool('kadr_eval'") +
  slice("server.registerTool('kadr_export'", "server.registerTool('kadr_transcribe'"),
  { z, server, Buffer, editorEval: code => evaluate(code) })

async function page(opts = {}) {
  const response = await tools.kadr_state(opts)
  assert(!response.isError, response.content[0].text.slice(0, 200))
  return JSON.parse(response.content[0].text)
}

// Compare ALL list elements after restoring the defaults, including mixed
// standard and animated clips. The pipeline must not mutate the live project.
async function verifyRoundTrip(opts = {}) {
  const p = state().project
  const expected = JSON.stringify(p)
  let offset = 0, pages = 0, bytes = 0
  const selection = [], placed = []
  const restored = { tracks: p.tracks.map(() => []), assets: [], markers: [], texts: [], voiceRuns: [], defects: [] }
  do {
    const reply = await page({ ...opts, offset })
    const { project, clipDefaults, page: info } = reply
    assert.equal(info.offset, offset)
    assert.equal(info.totals.selection, state().selection.length)
    selection.push(...reply.selection)
    placed.push(...reply.voiceDefects)
    assert.deepEqual(project.tracks.map(({ clips, ...track }) => track),
      JSON.parse(JSON.stringify(p.tracks.map(({ clips, ...track }) => track))))
    assert(reply.exportPresets.length)
    assert(info.nextOffset === null || info.nextOffset > offset)
    if (opts.mode === 'full') assert(!clipDefaults)
    for (let i = 0; i < project.tracks.length; i++) {
      for (const c of project.tracks[i].clips) restored.tracks[i].push({ ...clipDefaults, ...c })
    }
    for (const key of Object.keys(restored).slice(1)) restored[key].push(...(project[key] ?? []))
    bytes += Buffer.byteLength(JSON.stringify(reply))
    offset = info.nextOffset
    pages++
  } while (offset !== null)
  const parsed = JSON.parse(expected)
  assert.deepEqual(selection, JSON.parse(JSON.stringify(state().selection)))
  assert.deepEqual(placed.map(d => [d.id, d.clipId]), JSON.parse(JSON.stringify(
    ed.placeDefects(p).map(pl => [pl.defect.id, pl.clipId]))))
  assert.deepEqual(restored.tracks, parsed.tracks.map(t => t.clips))
  for (const key of ['markers','texts','voiceRuns','defects']) assert.deepEqual(restored[key], parsed[key] ?? [])
  assert.deepEqual(restored.assets, parsed.assets.map(({ waveform, thumbnail, thumbnailEnd, ...a }) =>
    ({ ...a, hasWaveform: !!waveform, hasThumbnail: !!thumbnail })))
  assert.equal(JSON.stringify(state().project), expected)
  return { bytes, pages }
}

const p = ed.newProject()
p.assets = [{ id: 'asset001', path: 'virtual/a.mp4', kind: 'video', name: 'a.mp4', duration: 1, width: 1920, height: 1080, codec: 'h264' }]
state().setProject(p)
state().insertClipsFromAssets(Array(5100).fill('asset001'), null, 0)
state().select(state().project.tracks.flatMap(t => t.clips.slice(0, 410).map(c => c.id)))
const active = state().project.tracks.find(t => t.clips.length)
const chosen = active.clips[4]
state().updateClip(chosen.id, { muted: true, gain: { value: 0.51 }, effects: [{ type:'blur', enabled: true, params: { size: 3 } }] })
const compact = await verifyRoundTrip()
const full = await verifyRoundTrip({ mode:'full', limit: 1000 })
assert(compact.bytes < full.bytes * 0.45)
console.log('PASS 5100 clips round trip, bytes and pages', { compact, full })
const filtered = await page({ clipIds: [chosen.id], trackId: active.id, start: 4.5, end: 5 })
assert.equal(filtered.page.totals.clips, 1)
assert.equal(filtered.project.tracks[0].clips[0].gain.value, 0.51)
assert.equal((await page({ start: 1, end: 2 })).page.totals.clips, 1)
console.log('PASS clip, track and time filters')
let extra = 0
for (const file of process.argv.slice(2).filter(f => f.endsWith('.kadr'))) {
  state().setProject(JSON.parse(readFileSync(file, 'utf8')))
  const a = await verifyRoundTrip()
  const b = await verifyRoundTrip({ mode: 'full', limit: 1000 })
  console.log('PASS file', ++extra, { compact: a, full: b })
}
const template = JSON.stringify({ ok: 'Кадр 🎞' })
const response = raw => Object.assign(Readable.from([...Buffer.from(raw)].map(b => Buffer.from([b]))), { statusCode: 200 })
const http = { request: (_, cb) => ({ on() {}, end() { cb(response(template)) } }) }
const post = runInNewContext(slice('function post(', '// claude kills') + ';post', { Buffer, http, PORT: 1, TOKEN: 'mock' })
assert.equal(await post('/eval', {}), 'Кадр 🎞')
const claude = readFileSync('electron/claude.ts','utf8')
const body = claude.slice(claude.indexOf('function evalInPage('), claude.indexOf('function which('))
let handle, received
const start = runInNewContext(transformSync(body, { loader:'ts' }).code + ';startBridge', {
  randomBytes: () => Buffer.from('mock'),
  createServer: handler => { handle = handler; return { on() {}, listen(_p,_host,cb) { cb() }, address: () => ({port:1}) } }
})
const { token } = await start({ webContents: { executeJavaScript: str => { received = str; return '{}' } } })
const req = Object.assign(response(JSON.stringify({ code: 'return "Кадр 🎞"' })), {
  headers: { 'x-kadr-token': token }, method:'POST', url:'/eval'
})
await new Promise(end => handle(req, { writeHead() { return this }, end }))
assert(received.includes('Кадр 🎞'))
console.log('PASS split UTF-8 on request and response')
let calls = 0
evaluate = () => { calls++; return {} }
for (const range of [{start:10}, {end:15}, {start:1,end:1}, {start:4,end:1}]) {
  assert((await tools.kadr_export({ outputPath:'virtual.mp4', ...range })).isError)
}
assert.equal(calls, 0)
await tools.kadr_export({ outputPath:'virtual.mp4', start:1, end:3 })
assert.equal(calls, 1)
evaluate = () => 'Ж'.repeat(2_000_001)
const large = await tools.kadr_state({ limit:1 })
assert(large.isError && JSON.parse(large.content[0].text).truncated)
console.log('PASS invalid ranges rejected and oversized replies remain valid JSON')

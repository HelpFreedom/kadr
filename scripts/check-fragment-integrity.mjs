// Run with node scripts/check-fragment-integrity.mjs [--ffmpeg].
// Use real files and renderer state, with an isolated workspace and stub IPC.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, transformSync } from 'esbuild'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const tmp = fs.mkdtempSync(join(tmpdir(), 'kadr-integrity-'))
const workspace = process.env.KADR_FRAGMENTS_DIR = join(tmp, 'ws')
const mkdir = dir => fs.mkdirSync(dir, { recursive: true })
const read = path => fs.readFileSync(path, 'utf8')
const write = fs.writeFileSync
const bridge = {}
globalThis.window = { kadr: bridge }
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null } })

async function load() {
  const entry = ['electron/fragments', 'electron/hdr', 'electron/sounds', 'shared/sfxFeatures',
    'src/state/store', 'src/engine/audioReact', 'src/engine/checks', 'src/engine/critic', 'src/engine/fragmentParams']
  const outfile = join(tmp, 'bundle.cjs')
  await build({
    stdin: { contents: entry.map(path => 'export * from "./' + path + '.ts"').join('\n'), resolveDir: root },
    platform: 'node', format: 'cjs', outfile, bundle: true, tsconfig: join(root, 'tsconfig.web.json'),
    plugins: [{ name: 'fixtures', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const ipcMain={}, BrowserWindow={}, app={ getPath:()=>' + JSON.stringify(tmp) +
          ', getAppPath:()=>' + JSON.stringify(root) + ' }'
      }))
      b.onResolve({ filter: /\?raw$/ }, args => ({ path: resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'raw' }))
      b.onLoad({ filter: /.*/, namespace: 'raw' }, args => ({ contents: read(args.path), loader: 'text' }))
      b.onLoad({ filter: /electron\/fragments\.ts$/ }, args => ({
        contents: read(args.path) + '\nexport { WS_DEPS, WS_DEV_DEPS, PATCHED_WS, migrateWorkspace, createFragment, relocateFragments, projectDirOf, ' +
          'fragmentHash, fragmentAudioHash, writeRenderEntry, fragmentTemplate, writeFragmentFile, writeFragmentParams }',
        loader: 'ts'
      }))
    } }]
  })
  const E = createRequire(import.meta.url)(outfile)
  assert.equal(E.WORKSPACE, workspace)
  // ensureWorkspace must never install packages during this test.
  const packages = { ...E.WS_DEPS, ...E.WS_DEV_DEPS,
    '@remotion/renderer': E.WS_DEPS.remotion, ws: E.PATCHED_WS }
  for (const [name, version] of Object.entries(packages)) {
    const dir = join(workspace, 'node_modules', name)
    mkdir(dir)
    write(join(dir, 'package.json'), JSON.stringify({ name, version }))
  }
  write(join(workspace, 'node_modules/@remotion/renderer/index.js'), '')
  write(join(workspace, 'package.json'), JSON.stringify({
    name: 'kadr-fragments', dependencies: { ...E.WS_DEPS, remotion: '4.0.247' },
    devDependencies: E.WS_DEV_DEPS
  }))
  assert.equal(await E.migrateWorkspace(), true)
  assert.equal(JSON.parse(read(join(workspace, 'package.json'))).dependencies.remotion, E.WS_DEPS.remotion)
  assert.equal(await E.migrateWorkspace(), false)
  console.log('PASS  old workspace migrates and the matched install stays offline')
  return E
}

// Same URL, different project. Simulate a request before the periodic scan.
function preview(id) {
  const require = createRequire(import.meta.url)
  const mod = { exports: {} }
  const js = transformSync(read(join(workspace, 'vite.config.ts')), { loader: 'ts', format: 'cjs' })
  new Function('module', 'exports', 'require', js.code)(mod, mod.exports, name => {
    if (name === 'vite') return { defineConfig: x => x }
    if (name === '@vitejs/plugin-react') return () => ({})
    return require(name)
  })
  const plugin = mod.exports.default.plugins.find(p => p.name === 'kadr-follow-links')
  let handler, close
  const invalidated = []
  const file = join(workspace, 'src/fragments', id, 'nested/theme.ts')
  plugin.configureServer({
    config: { root: workspace },
    watcher: { getWatched: () => ({}), on() {}, add() {}, unwatch() {} },
    ws: { send() {} },
    httpServer: { once: (_, fn) => { close = fn } },
    middlewares: { use: fn => { handler = fn } },
    moduleGraph: { idToModuleMap: new Map([[file, { file }]]), invalidateModule: m => invalidated.push(m.file) }
  })
  return () => {
    close()
    handler({ url: '/?comp=' + id }, null, () => {})
    assert.deepEqual(invalidated, [file])
  }
}

async function fragments(E) {
  const A = join(tmp, 'a'), B = join(tmp, 'b'), C = join(tmp, 'c')
  const { id, dir } = await E.createFragment({
    name: 'До < После {2026} "Тест"\nЗаголовок', width: 960, height: 540, fps: 60, durationInFrames: 240
  }, A)
  const entry = join(dir, 'index.tsx')
  transformSync(read(entry), { loader: 'tsx' })
  const lib = join(A, 'kadr-lib')
  mkdir(join(dir, 'nested'))
  fs.appendFileSync(entry, "\nimport './nested/theme'")
  write(join(dir, 'nested/theme.ts'), "import '@lib/colors'")
  write(join(lib, 'colors.ts'), "export const bg='red'")
  const hash = () => E.fragmentHash(id)
  const red = hash()
  write(join(lib, 'colors.ts'), "export const bg='blue'")
  const blue = hash()
  assert.notEqual(red, blue)
  write(join(lib, 'unused.ts'), '// ignored')
  assert.equal(blue, hash())
  mkdir(join(lib, 'fonts'))
  const font = join(lib, "fonts/O'Brien.ttf")
  write(font, 'one')
  const firstFont = hash()
  assert.notEqual(firstFont, blue)
  write(font, 'two')
  assert.notEqual(firstFont, hash())
  transformSync(read(await E.writeRenderEntry(id)), { loader: 'tsx' })
  const beforeConfig = hash()
  write(join(workspace, 'remotion.config.ts'), '// render settings')
  assert.notEqual(beforeConfig, hash())

  fs.cpSync(A, B, { recursive: true })
  const verifyPreview = preview(id)
  assert.deepEqual(await E.relocateFragments(B, [id]), [id])
  verifyPreview()
  assert.equal(await E.projectDirOf(id), B)
  assert.deepEqual(await E.relocateFragments(B, [id]), [])
  await E.writeFragmentFile(id, 'marker.ts', 'copy')
  assert.ok(!fs.existsSync(join(dir, 'marker.ts')))
  mkdir(C)
  await assert.rejects(E.relocateFragments(C, [id]), /исходник/)
  assert.equal(await E.projectDirOf(id), B)
  const D = join(tmp, 'd')
  mkdir(D)
  await E.relocateFragments(D, [id], B)
  const copy = join(D, 'kadr-fragments', id)
  assert.equal(await E.projectDirOf(id), D)
  assert.equal(read(join(copy, 'marker.ts')), 'copy')
  assert.equal(read(join(D, 'kadr-lib/colors.ts')), "export const bg='blue'")
  await assert.rejects(E.relocateFragments(B, [id], D), /существует/)
  assert.equal(await E.projectDirOf(id), D)
  fs.symlinkSync(join(A, 'kadr-fragments'), join(C, 'kadr-fragments'), 'dir')
  await assert.rejects(E.relocateFragments(C, [id]), /перенаправлена/)
  assert.equal(await E.projectDirOf(id), D)

  const second = await E.createFragment({ name: 'second', width: 800, height: 600, fps: 60, durationInFrames: 60 }, D)
  fs.cpSync(second.dir, join(A, 'kadr-fragments', second.id), { recursive: true })
  const rename = fs.promises.rename
  fs.promises.rename = async (from, to) => {
    if (to === join(workspace, 'src/fragments', second.id)) throw new Error('simulated switch failure')
    return rename(from, to)
  }
  try {
    await assert.rejects(E.relocateFragments(A, [id, second.id]), /simulated switch failure/)
  } finally {
    fs.promises.rename = rename
  }
  assert.equal(await E.projectDirOf(id), D)
  assert.equal(await E.projectDirOf(second.id), D)
  console.log('PASS  template, dependency hash, fonts, project copy and Save As')
  return { id, dir: copy }
}

async function params(E, { id, dir }) {
  const path = join(dir, 'params.json')
  bridge.fragmentParamsWrite = E.writeFragmentParams
  write(path, '{incomplete')
  E.setParam(id, 'foo', 4)
  await E.flushParamSaves(new Set(['other']))
  assert.ok(E.hasPendingFragmentParams())
  await assert.rejects(E.flushParamSaves(), /параметры/)
  assert.ok(E.hasPendingFragmentParams())
  assert.equal(read(path), '{incomplete')
  write(path, '{"bar":2}')
  await E.flushParamSaves()
  assert.deepEqual(JSON.parse(read(path)), { foo: 4, bar: 2 })
  await Promise.all([E.writeFragmentParams(id, { a: 1 }), E.writeFragmentParams(id, { b: 2 })])
  assert.deepEqual(JSON.parse(read(path)), { foo: 4, bar: 2, a: 1, b: 2 })
  assert.ok(!E.hasPendingFragmentParams())
  E.resetFragmentParams()
  assert.deepEqual(E.paramValues(id, { foo: { value: 0 } }), { foo: 0 })
  console.log('PASS  failed parameter save, retry, scoped flush and session reset')
}

async function audio(E, { id, dir }) {
  const state = E.useEditor.getState
  const project = E.newProject()
  project.assets = [{ id: 'q', path: 'sound.wav', kind: 'audio', duration: 24, hasAudio: true }]
  project.tracks[2].clips = [{ ...E.newClipDefaults(), id: 's', assetId: 'q', kind: 'media', start: 0, duration: 24, inPoint: 0 }]
  state().setProject(project)
  state().insertFragmentClip(id, { fps: 60, durationInFrames: 240 }, 0, 4)
  const clipId = state().selection[0]
  const clip = () => E.findClip(state().project, clipId).clip
  const data = () => JSON.parse(read(join(dir, 'audio.json')))
  bridge.fragmentWriteFile = E.writeFragmentFile
  bridge.fragmentAudioHash = E.fragmentAudioHash
  bridge.audioAnalyze = async ({ duration }) => ({ tempo: 0, beats: [], duration, frameRate: 1,
    curves: { rms: [], treble: [], bass: [], mid: [] } })
  await E.bakeAudio(clipId)
  assert.equal(data().timeline.start, 0)
  state().pushHistory('hMove')
  state().updateClip(clipId, { start: 10 })
  assert.equal(await E.refreshStaleBakes(state().project), 1)
  assert.equal(data().timeline.start, 10)
  state().undo()
  assert.equal(E.bakeState(state().project, clip()), 'stale')
  assert.equal(await E.refreshStaleBakes(state().project), 1)
  assert.equal(data().timeline.start, 0)
  assert.equal(E.bakeState(state().project, clip()), 'fresh')
  fs.unlinkSync(join(dir, 'audio.ts'))
  assert.equal(await E.refreshStaleBakes(state().project), 1)
  const copy = structuredClone(state().project)
  const other = { ...clip(), id: 'second', start: 10 }
  copy.tracks[0].clips.push(other)
  assert.equal(await E.refreshStaleBakes(copy), 0) // code does not import audio
  fs.appendFileSync(join(dir, 'nested/theme.ts'), "\nimport '../audio'")
  await assert.rejects(E.refreshStaleBakes(copy), /разные звуковые данные/)
  assert.equal(await E.refreshStaleBakes(copy, new Set([clipId])), 0)
  Object.assign(other, { start: 2, inPoint: 2, duration: 2 })
  assert.equal(await E.refreshStaleBakes(copy), 0) // split with a shared plan
  const analyze = bridge.audioAnalyze
  let complete
  bridge.audioAnalyze = req => new Promise(resolve => { complete = () => resolve(analyze(req)) })
  state().updateClip(clipId, { start: 10 })
  const pending = E.bakeAudio(clipId)
  assert.equal(E.isBakingAudio(), true)
  await assert.rejects(E.bakeAudio(clipId), /уже обновляет/)
  state().setProject(E.newProject())
  complete()
  await assert.rejects(pending, /Проект сменился/)
  assert.equal(E.isBakingAudio(), false)
  assert.equal(data().timeline.start, 0)
  console.log('PASS  audio files after Undo, missing file, repeated fragments, splits and export range')
}

async function checks(E) {
  const q = E.newProject()
  q.assets = [{ id: 's', name: 'hit', path: 'hit.ogg', kind: 'audio', duration: 2 }]
  q.tracks[0].clips = [{ ...E.newClipDefaults(), id: 'v', fragmentId: 'f', kind: 'remotion', start: 0, duration: 4, inPoint: 1 }]
  q.tracks[2].clips = [{ ...E.newClipDefaults(), id: 'sfx', assetId: 's', kind: 'audio', start: 2, duration: 1, inPoint: 1 }]
  bridge.soundLibrary = async () => ({ sfx: [{ path: 'hit.ogg', hit: 0.2 }] })
  bridge.fragmentInspect = async () => ({ ok: true, events: [{ t: 2.2, kind: 'big' }],
    texts: [{ from: 0.8, to: 1.1, text: 'Important title here', path: [] }], camera: [] })
  E.useEditor.getState().setProject(q)
  const plan = await E.criticPlan({ mode: 'review', from: 0, to: 4 })
  assert.equal(plan.sound.events[0].sound, null)
  assert.ok(plan.frames.some(f => f.why.includes('Important title')))
  const result = await E.runChecks()
  assert.equal(result.checked.texts, 1)
  assert.ok(result.issues.some(x => x.kind === 'textShort' && x.t === 0 && Math.abs(x.end - 0.1) < 1e-6))
  const repeated = { start: 2, duration: 2, inPoint: 1, loopStart: 0, speed: 2 }
  assert.deepEqual(E.visibleSpans(repeated, 0.5, 0.5, 2).map(x => x.start), [2.75, 3.75])
  assert.deepEqual(E.visibleSpans(repeated, 1, 1, 2).map(x => x.start), [2, 3])
  console.log('PASS  trimmed title, removed hit and repeated events')
}

async function library(E) {
  const dir = join(tmp, 'sfx')
  mkdir(join(dir, 'test'))
  const file = join(dir, 'kadr-sfx.json')
  const files = ['test/a.mp3', 'test/b.mp3'].map(path => {
    write(join(dir, path), 'test')
    const { mtimeMs, size } = fs.statSync(join(dir, path))
    return { path, labels: {}, v: E.SFX_ANALYSIS_VERSION, size, mtimeMs, duration: 1, hit: 0 }
  })
  write(file, JSON.stringify({ files }))
  await Promise.all([E.soundLibrary(true), ...files.map((f, i) => E.setUserSoundMeta('user:' + f.path, { tags: ['tag' + i] }))])
  assert.deepEqual(JSON.parse(read(file)).files.map(f => f.tags), [['tag0'], ['tag1']])
  const silence = await E.analyzeRange({ audioSegments: [], duration: 300 })
  assert.equal(silence.tempo, 0)
  assert.equal(silence.beats.length, 0)
  for (const c of Object.values(silence.curves)) {
    assert.equal(c.length, 1 + Math.floor(300 * 44100 / 512))
    assert.ok(c.every(x => x === 0))
  }
  console.log('PASS  parallel sound metadata updates, rescan and silent audio')
}

async function media(E) {
  const run = args => execFileSync('ffmpeg', ['-v', 'error', ...args])
  const make = (name, color) => {
    const file = join(tmp, name + '.mp4')
    run(['-f', 'lavfi', '-i', 'color=c=' + color + ':s=320x240:d=0.3', '-c:v', 'libx264', file])
    return file
  }
  const red = make('красный', 'red'), blue = make('синий', 'blue')
  const [r, b, again] = await Promise.all([red, blue, red].map(src => E.fragmentMedia(src, tmp)))
  assert.notEqual(r.import, b.import)
  assert.equal(again.path, r.path)
  assert.notEqual(again.cached, r.cached)
  const pixel = p => run(['-i', p, '-frames:v', '1', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'])
  assert.ok(pixel(r.path)[0] > 245 && pixel(b.path)[2] > 245)
  console.log('PASS  simultaneous FFmpeg imports with colliding names, output pixel colors')
}

try {
  const E = await load()
  const fragment = await fragments(E)
  await params(E, fragment)
  await audio(E, fragment)
  await checks(E)
  await library(E)
  if (process.argv.includes('--ffmpeg')) await media(E)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

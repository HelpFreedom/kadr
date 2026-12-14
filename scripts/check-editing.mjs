// In-memory regression checks for edits and asynchronous commands.
// Run from any directory with node scripts/check-editing.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
// Run the actual shape pointer handler. Stub the coordinate conversion and
// window events only, so this catches stale snapshots across pointer moves.
const editor = readFileSync(new URL('../src/components/AnimEditor.tsx', import.meta.url), 'utf8')
const shapeHelpers = ['defAnim', 'shapesOf', 'patchShapes'].map((name) =>
  editor.split('\n').find((line) => line.startsWith('const ' + name + ' = '))).join('\n')
const shapeHandler = editor.slice(editor.indexOf('  const startDrawShape ='), editor.indexOf('  const startShapeMove ='))
const contents = `
export * from './src/state/store'
export * from './src/components/animUtils'
export * from './src/engine/mediaImport'
export * from './src/engine/models'
export * from './src/engine/normalize'
export { waveColumns } from './src/engine/timelineMath'
export { sourceTimeAt } from './shared/clipTime'
import {useEditor, findClip} from './src/state/store'
${shapeHelpers}
export function draw(clip, tool) {
  const push = useEditor.getState().pushHistory
  const toLayerUV = (u,v) => ({u,v})
  const setSelShape = () => {}
  let drag
  const windowDrag = (_, fn) => {drag = fn}
  ${shapeHandler}
  startDrawShape({clientX: 0.1, clientY: 0.2})
  return (clientX, clientY) => drag(0, 0, {clientX, clientY})
}
`
const code = buildSync({
  absWorkingDir: root, stdin: { contents, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', tsconfig: 'tsconfig.web.json'
}).outputFiles[0].text
const kadr = { readUserStore: async () => [] }
const bundle = { exports: {} }
new Function('module', 'require', 'localStorage', 'window', code)(
  bundle, createRequire(import.meta.url), { getItem: () => null }, { kadr })
const {
  useEditor, newProject, newClipDefaults, findClip, sourceTimeAt, applyValue, keyTimes, evalAnim, waveColumns,
  draw, importFiles, importDrop, dropPayload, useImportUi, refreshModels, importModels, useModelsUi,
  normalizeClip, useNormalizeUi
} = bundle.exports
const st = useEditor.getState
const project = () => st().project
const clip = (id) => findClip(project(), id)?.clip
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`)
const asset = { id: 'src', path: '/fake/only.mp4', name: 'AV', duration: 5, kind: 'video', hasAudio: true }
function setup(length = 12) {
  const p = newProject()
  p.assets = [{ ...asset }]
  st().setProject(p, '/fake/demo.kadr')
  st().insertClipFromAsset(asset.id, null, 0)
  const [v, a] = st().selection
  st().setClipDuration(v, length)
  return { v, a }
}
for (const fps of [24, 30, 60, 120]) {
  const a = applyValue({ value: 0 }, 1, 10, true)
  const b = applyValue(a, 1 + 1 / fps, 20, true)
  const c = applyValue(b, 1 + 1 / fps + 1e-13, 30, false)
  assert.equal(c.keyframes.length, 2)
  assert.equal(keyTimes([a, b, c]).length, 2)
  assert.equal(evalAnim(c, 1), 10)
  near(evalAnim(c, 1 + 1 / fps), 30)
  const { v } = setup()
  st().setProject({ ...project(), fps })
  st().setPlayhead(1 / fps)
  st().splitAtPlayhead()
  near(clip(v).duration, 1 / fps)
  st().setRange({ start: 0, end: 1 / fps })
  near(st().range.end, 1 / fps)
  st().trimClip(v, 'in', 0)
  near(clip(v).start, 0)
}
{
  const { v } = setup()
  const rect = draw(clip(v), 'rect')
  rect(0.3, 0.4)
  rect(0.6, 0.7)
  const ellipse = draw(clip(v), 'ellipse')
  ellipse(0.9, 0.7)
  assert.deepEqual(clip(v).maskShapes.map((s) => s.type), ['rect', 'ellipse'])
  near(clip(v).maskShapes[0].w.value, 0.5)
  near(clip(v).maskShapes[1].w.value, 0.8)
  st().undo()
  assert.equal(clip(v).maskShapes.length, 1)
}
console.log('PASS  Adjacent keys through 120 fps and mask drags over existing shapes')

for (const cut of [2, 5, 7]) {
  const { v } = setup()
  st().updateClip(v, { transitionIn: { type: 'zoom', duration: 0.5 }, transitionOut: { type: 'zoom', duration: 0.5 } })
  const before = clip(v)
  st().setPlayhead(cut)
  st().splitAtPlayhead()
  const [right, audio] = st().selection.map(clip)
  assert.ok(right.linkId && right.linkId !== before.linkId && right.linkId === audio.linkId)
  assert.equal(clip(v).transitionOut, undefined)
  assert.equal(right.transitionIn, undefined)
  assert.deepEqual(clip(v).transitionIn, before.transitionIn)
  assert.deepEqual(right.transitionOut, before.transitionOut)
  for (let i = cut * 60; i < 12 * 60; i++) {
    near(sourceTimeAt(right, 5, i / 60 - cut), (i / 60) % 5)
  }
  st().trimClip(right.id, 'in', 8)
  near(clip(right.id).inPoint, 3)
  st().trimClip(right.id, 'in', cut)
  near(clip(right.id).inPoint, cut % 5)
  st().updateClip(right.id, { assetId: 'other-source' })
  assert.equal(clip(right.id).loopStart, undefined)
}
{
  const { v } = setup()
  st().updateClip(v, { inPoint: 1, speed: 2 })
  st().setRange({ start: 5, end: 11 })
  st().copyRange()
  const part = st().clipboard[0].clip
  assert.equal(part.loopStart, 1)
  assert.equal(part.inPoint, 3)
  assert.equal(sourceTimeAt(part, 5, 1), 1)
  const bins = Uint8Array.from([1, 2, 3, 4, 5])
  const wave = waveColumns({ rate: 1, max: bins, rms: bins, windows: new Map() },
    { cw: 5, vis0: 0, dpr: 1, zoom: 2, speed: 2, inPoint: 3, loopStart: 1, span: 4 })
  assert.deepEqual([...wave.peak], [4, 5, 2, 3, 4])
}
{
  const { v } = setup()
  st().setRange({ start: 3, end: 7 })
  st().deleteRange()
  const right = project().tracks[0].clips[1]
  const audio = project().tracks[2].clips[1]
  assert.ok(right.linkId && right.linkId === audio.linkId && right.linkId !== clip(v).linkId)
  assert.equal(right.inPoint, 2)
  st().setClipSpeed(right.id, 2, 2.5)
  assert.equal(clip(audio.id).speed, 2)
  st().undo()
  assert.equal(clip(v).duration, 12)
}
{
  const p = newProject()
  p.assets.push({ ...asset, kind: 'audio' })
  p.tracks[2].clips.push({ ...newClipDefaults(), kind: 'media', id: 'voice', assetId: asset.id,
    inPoint: 2, loopStart: 1, duration: 9, start: 0 })
  st().setProject(p)
  const result = st().applyVoiceSplice({runId: 'run', oldAssetId: 'src', newAsset: { ...asset, id: 'new', duration: 6 },
    units: [{ cut0: 3, cut1: 4, patchDur: 2, ids: [] }], newDuration: 6, ripple: false, rippleAllTracks: false})
  assert.ok(!result.error)
  assert.equal(clip('voice').duration, 11)
  assert.equal(clip('voice').loopStart, 1)
}
console.log('PASS  Split and trimmed loops, linked range cuts, transitions, waveform and voice timing')

{
  const { v } = setup()
  const [top, bottom, audio] = project().tracks
  st().insertClipFromAsset(asset.id, bottom.id, 8)
  const [other, twin] = st().selection
  st().updateTrack(audio.id, { locked: true })
  const before = JSON.stringify(project())
  const previous = project()
  st().setClipStarts([
    { id: v, start: 3, trackId: bottom.id },
    { id: other, start: 2, trackId: top.id },
    { id: twin, start: 20 }
  ])
  assert.deepEqual(project().tracks[0].clips.map((c) => c.id), [other])
  assert.deepEqual(project().tracks[1].clips.map((c) => c.id), [v])
  assert.equal(clip(twin).start, 8)
  assert.equal(JSON.stringify(previous), before)
}
{
  const { v } = setup()
  const marker = st().addMarker(1)
  const original = project()
  const originalJSON = JSON.stringify(original)
  st().pushHistory('hMove')
  const snap = st().past.at(-1).project
  st().moveMarker(marker, 3)
  assert.equal(project().tracks, original.tracks)
  st().updateClip(v, { label: 'new' })
  assert.equal(project().tracks[2], original.tracks[2])
  st().setClipStarts([{ id: v, start: 3, trackId: original.tracks[1].id }])
  assert.equal(project().tracks[0].clips.length, 0)
  assert.equal(project().tracks[1].clips[0].start, 3)
  assert.equal(project().assets, original.assets)
  assert.equal(JSON.stringify(original), originalJSON)
  assert.equal(JSON.stringify(snap), originalJSON)
  st().undo()
  assert.equal(JSON.stringify(project()), originalJSON)
  st().redo()
  assert.equal(clip(v).start, 3)
  st().select([v])
  st().copySelection()
  const session = st().projectSession
  st().setProject(newProject())
  st().pasteAtPlayhead()
  assert.equal(st().projectSession, session + 1)
  assert.equal(st().clipboard.length, 0)
  assert.equal(project().tracks.flatMap(t => t.clips).length, 0)
}
{
  const meta = { fps: 60, durationInFrames: 60, name: 'demo' }
  const a = st().insertFragmentClip('same', meta, 0, 2)
  const b = st().insertFragmentClip('same', meta, 0, 2)
  const tid = findClip(project(), a).track.id
  st().updateTrack(tid, { locked: true })
  const count = st().past.length
  assert.throws(() => st().removeFragmentClips('same'), /заблокирована/)
  assert.ok(clip(a) && clip(b))
  assert.equal(st().past.length, count)
  st().updateTrack(tid, { locked: false })
  st().removeFragmentClips('same')
  assert.ok(!clip(a) && !clip(b))
  assert.equal(st().past.length, count + 1)
  st().undo()
  assert.ok(clip(a) && clip(b))
}
console.log('PASS  Immutable edits, undo/redo, session boundaries and atomic fragment removal')

{
  const dataTransfer = {
    files: [],
    getData: (k) => k === 'text/uri-list'
      ? '# files\r\nfile:///one.mp4\r\nfile:///two%20two.mp4\nfile:///three.mp4\n' : ''
  }
  assert.deepEqual(dropPayload({ dataTransfer }).paths, ['/one.mp4', '/two two.mp4', '/three.mp4'])
  kadr.pathForFile = (f) => f.path
  dataTransfer.files.push({ path: '/one.mp4' })
  assert.deepEqual(dropPayload({ dataTransfer }).paths, ['/one.mp4'])
  const working = Promise.withResolvers()
  kadr.probeMedia = () => working.promise
  const pending = importFiles(['/script.txt', asset.path], { trackId: null, at: 2 })
  st().setProject(newProject())
  working.resolve({ asset })
  assert.deepEqual(await pending, [])
  assert.equal(project().assets.length, 0)
  assert.equal(project().texts?.length ?? 0, 0)
  assert.equal(st().past.length, 0)

  kadr.portalFiles = async () => [asset.path]
  const pendingDrop = importDrop({ paths: [], urls: [], blobs: [], portalKey: 'test' }, null)
  st().setProject(newProject())
  await pendingDrop
  assert.equal(project().assets.length, 0)
  assert.equal(useImportUi.getState().active, 0)
}
{
  const old = Promise.withResolvers()
  kadr.modelList = (dir) => dir === '/A' ? old.promise : Promise.resolve([{ name: 'B' }])
  st().setProject(newProject(), '/A/test.kadr')
  const first = refreshModels()
  const queued = []
  kadr.modelImport = async (file) => { queued.push(file); return { name: 'old' } }
  const importing = importModels(['x.glb', 'y.glb'])
  st().setProject(newProject(), '/B/test.kadr')
  await refreshModels()
  old.resolve([{ name: 'A' }])
  await first
  assert.deepEqual(await importing, [])
  assert.deepEqual(queued, ['x.glb'])
  assert.equal(useModelsUi.getState().busy, 0)
  assert.deepEqual(useModelsUi.getState().models, [{ name: 'B' }])
}
console.log('PASS  URI lists and stale probes, drops, model lists and model imports')

kadr.measureLoudness = async () => ({ i: -18, tp: -10 })
for (const edit of ['gain', 'keys', 'duration', 'source', 'reopen']) {
  const { v, a } = setup()
  const pending = normalizeClip(v)
  if (edit === 'gain') st().updateClip(a, { gain: { value: 0.5 } })
  if (edit === 'keys') st().updateClip(a, { gain: applyValue(clip(a).gain, 0, 1, true) })
  if (edit === 'duration') st().setClipDuration(a, 1)
  if (edit === 'source') st().updateAsset(asset.id, { path: '/replaced.mp4' })
  if (edit === 'reopen') st().setProject(structuredClone(project()))
  const before = JSON.stringify(project())
  const count = st().past.length
  await assert.rejects(pending, /Нормализация отменена/)
  assert.equal(JSON.stringify(project()), before)
  assert.equal(st().past.length, count)
  assert.equal(useNormalizeUi.getState().busy[a], undefined)
}
{
  const { v, a } = setup()
  const pending = normalizeClip(v)
  st().addMarker(1) // unrelated edit should not abort normalization
  const result = await pending
  assert.equal(result.clipId, a)
  near(clip(a).gain.value, 10 ** 0.2)
}
console.log('PASS  Stale loudness results cannot overwrite subsequent edits')

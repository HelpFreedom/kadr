// Non-destructive regression checks with real file IO and simulated Electron IPC.
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const dir = mkdtempSync(join(tmpdir(), 'kadr-documents-'))
const handlers = {}, trash = []
const K = { readUserStore: async () => [], writeUserStore: async () => {}, onProxyProgress() {} }
const stateModules = [
  'electron/projectFiles', 'electron/storage', 'src/state/saveUi', 'src/state/store', 'src/engine/documents',
  'src/engine/fragmentCapture', 'src/engine/fragments', 'src/engine/subtitles', 'src/engine/storage',
  'src/engine/proxy', 'src/engine/autosave', 'src/engine/voiceRegen', 'src/engine/voiceCheck'
]
const code = buildSync({
  stdin: { contents: stateModules.map(m => 'export * from "./' + m + '"').join('\n'), resolveDir: process.cwd(), loader:'ts' },
  tsconfig:'tsconfig.web.json', bundle:true, write:false, platform:'node', format:'cjs', external:['electron']
}).outputFiles[0].text
const require = createRequire(import.meta.url)
const mock = { app: { getPath: () => dir }, ipcMain: { handle: (k,f) => { handlers[k] = f } },
  shell: { trashItem: async path => { trash.push(path) } } }
const m = { exports:{} }, api = { kadr:K }
new Function('module','require','localStorage','window',code)(
  m, name => name === 'electron' ? mock : require(name), { getItem: () => null, setItem() {} }, api)
const E = m.exports, state = E.useEditor.getState
const tick = () => new Promise(resolve => setImmediate(resolve))
const doc = name => ({ ...E.newProject(), name })
try {
  const a = join(dir,'A.kadr'), b = join(dir,'B.kadr')
  await Promise.all([E.writeProjectFile(a, doc('old')), E.writeProjectFile(a, doc('A'))])
  await E.writeProjectFile(b, doc('B'))
  const broken = doc('broken')
  broken.circular = broken
  await assert.rejects(E.writeProjectFile(a, broken))
  K.readProject = async path => JSON.parse(readFileSync(path,'utf8'))
  assert.equal((await K.readProject(a)).name, 'A')
  assert(!readdirSync(dir).some(f => f.endsWith('.tmp')))
  console.log('PASS ordered atomic writes and rollback on serialization failure')

  await E.openProjectAt(a)
  let finish
  K.writeProject = () => new Promise(resolve => { finish = resolve })
  const saving = E.saveProject()
  await tick()
  state().setProject(doc('B'), b)
  finish()
  assert.equal(await saving, false)
  assert.equal(state().projectPath, b)
  await assert.rejects(E.openProjectAt(a), /несохранённые/)
  K.confirmProject = async () => 'cancel'
  assert.equal(await E.createProject(), false)
  K.writeProject = E.writeProjectFile
  K.confirmProject = async () => 'save'
  assert.equal(await E.createProject(), true)
  assert.equal((await K.readProject(b)).name, 'B')
  assert.equal((await K.readProject(a)).name, 'A')
  assert.equal(state().projectPath, null)
  console.log('PASS save A → open B → delayed reply, cancellation and explicit save')

  const imported = join(dir,'imported')
  mkdirSync(imported)
  const base = join(imported,'interview')
  const video = base + '.mp4', text = base + '.txt'
  writeFileSync(video, 'test')
  writeFileSync(text, 'my typed script')
  const project = doc('test')
  project.assets = [{ id:'a', name:'interview.mp4', kind:'video', path:video, hasAudio:true, duration:10 }]
  project.texts = [{ id:'manual', name:'interview.txt', path:text, format:'txt' }]
  state().setProject(project, a)
  K.transcribe = async () => ({ segments:[{start:0,end:1,text:'machine words'}], language:'en' })
  K.writeTranscriptPair = E.writeTranscriptPair
  const first = await E.transcribeFlow({target:{kind:'asset', assetId:'a'}})
  assert.equal(readFileSync(text,'utf8'), 'my typed script')
  assert.equal(first.srtPath, base + '.1.srt')
  assert.equal(first.txtPath, base + '.1.txt')
  assert(!existsSync(base + '.srt'))
  const pairs = await Promise.all([1,2].map(() => E.writeTranscriptPair(base,'srt','txt')))
  assert.notEqual(pairs[0].srtPath,pairs[1].srtPath)
  console.log('PASS transcript reserves a fresh pair without touching handwritten text')

  E.registerStorageIpc()
  const prune = (open, extra = {}) => handlers['storage:prune'](null, {
    group:'imported',scope:'stale',projects:[a],open,only:['interview.mp4','interview.txt','interview.1.srt','interview.1.txt'],
    dryRun:true,...extra
  })
  await E.writeProjectFile(a, state().project)
  state().removeAssets(['a'])
  const current = { ...E.openProjectInfo(), assets:[] }
  const readCount = await E.savedProjectSources([a])
  assert(readCount.includes(video))
  assert.deepEqual(await E.savedProjectSources([a]), readCount)
  assert.equal((await prune(current)).removed,0)
  await E.writeProjectFile(a, state().project)
  assert(!(await E.savedProjectSources([a])).includes(video))
  assert.equal((await prune(E.openProjectInfo())).removed,0)
  state().undo()
  assert(E.openProjectInfo().assets.includes(video))
  await E.writeProjectFile(join(dir,'A.autosave.kadr'), state().project)
  assert.equal((await prune(current)).removed,0)
  const orphan = join(imported,'orphan')
  writeFileSync(orphan,'recoverable')
  await prune(E.openProjectInfo(), {dryRun:false,only:['orphan']})
  assert.deepEqual(trash,[])
  await prune(E.openProjectInfo(), {confirm:true,dryRun:false,only:['orphan','interview.txt']})
  assert.deepEqual(trash,[orphan])
  assert(existsSync(orphan))
  console.log('PASS disk, history, transcripts, autosave, confirmation and trash-only removal')

  const p = doc('preview')
  const c = { ...E.newClipDefaults(), kind:'remotion', id:'clip1',fragmentId:'shared',inPoint:0,
    start:0,duration:2,fragmentMeta:{fps:60,durationInFrames:60} }
  p.tracks[0].clips = [c,{...c,id:'clip2',start:0.5}]
  state().setProject(p)
  const targets = E.captureTargets(p,1.25)
  assert.deepEqual(targets.map(t => t.expectedFrame), [15,45])
  assert.notEqual(targets[0].captureId, targets[1].captureId)
  assert.equal(E.fragmentFrameAt(c, 1),0)
  await E.deleteFragment('shared')
  assert.equal(state().project.tracks[0].clips.length,0)
  state().undo()
  assert.equal(state().project.tracks[0].clips.length,2)
  console.log('PASS independent capture clocks, looping and undoable fragment deletion')

  const proxies = doc('proxies')
  proxies.assets = Array.from({length:100},(_,i) => ({
    id:'v'+i,kind:'video',width:1920,height:1080,duration:10,codec:'h264',path:'v'+i,proxyPath:'v'+i+'.proxy'
  }))
  state().setProject(proxies)
  E.useSaveUi.setState({savedProject: state().project})
  let stats = 0, requests = 0
  K.statFile = async () => {stats++;return 1}
  K.requestProxy = async path => {requests++;return path+'.proxy'}
  E.wireProxies()
  await tick()
  assert.equal(requests,100)
  let autosaves = 0
  K.autosaveProject = async () => { autosaves++ }
  E.activity.claude = true
  await E.autosaveNow()
  await E.autosaveNow()
  assert.equal(autosaves, 1)
  E.activity.claude = false
  console.log('PASS media-only project autosaves once even with a terminal open')
  K.requestProxy = async path => {requests++;return path+'.rebuilt'}
  E.ensureProxies()
  await tick()
  assert.equal(E.useSaveUi.getState().savedProject, state().project)
  K.requestProxy = async path => {requests++;return path+'.proxy'}
  stats = requests = 0
  for(let i=0;i<60;i++) {state().addMarker(i); await tick()}
  assert.deepEqual([stats,requests],[0,0])
  state().updateAsset('v1',{path:'changed'})
  await tick()
  assert.equal(requests,1)
  assert.notEqual(E.useSaveUi.getState().savedProject, state().project)
  assert.equal(state().project.assets[1].proxyPath,'changed.proxy')
  console.log('PASS 60 marker edits × 100 proxies do no IO, one changed path triggers one job')

  const v = doc('voice')
  v.assets = [{id:'v',kind:'audio',duration:21,path:'original'}]
  v.voiceRuns = [{id:'r',assetId:'v',scriptPath:'script',scriptHash:''}]
  v.defects = [{id:'d',runId:'r',assetId:'v',state:'confirmed',src:[10,11],words:[10,11],
    phrase:{t0:0,t1:21,charFrom:7,charTo:13,cut:['fileStart','fileEnd'],text:'second'}}]
  state().setProject(v)
  K.readTextFile = async () => 'first. second. third.'
  await assert.rejects(E.regenerateDefects({ runId:'r' }), /Границы фразы/)
  assert.equal(E.useVoiceUi.getState().phase,'idle')
  assert(!E.activity.voiceCheck)
  console.log('PASS unsafe legacy phrase blocked before synthesis and state released')
} finally {
  rmSync(dir,{recursive:true,force:true})
}

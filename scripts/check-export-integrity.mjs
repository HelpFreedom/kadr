// node scripts/check-export-integrity.mjs
// Real Kadr functions, MP4Box, front-end store and FFmpeg on synthetic media.
// The DOM, compositor and IPC are fakes. Count rendering passes, not GPU time.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, linkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'kadr-export-check-'))
const file = name => join(dir, name)
const ff = (...args) => promisify(execFile)(process.env.KADR_FFMPEG || 'ffmpeg', ['-v', 'error', ...args], { encoding: 'buffer' })
const deadline = async (p) => {
  let timer
  try {
    return await Promise.race([p, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('timeout')), 1000)
    })])
  } finally { clearTimeout(timer) }
}

try {
  await build({
    stdin: { resolveDir: root, contents: `
      export * from './src/engine/exporter'
      export { activity } from './autosave'
      export { Player, previewPoolStats, clipSourceTime } from './src/engine/player'
      export { Mp4FrameSource } from './src/engine/demux'
      export { getTextLayer, clearTextCache } from './src/engine/text'
      export { collectRangeAudio } from './src/engine/subtitles'
      export { reverseClip } from './src/engine/reverse'
      export { useEditor, findClip, newProject, newClipDefaults } from './src/state/store'
      export { mixdownWav, ExportMuxer, makeReversed, probeBasic } from './electron/ffmpeg'` },
    bundle: true, platform: 'node', format: 'cjs', outfile: file('kadr.cjs'),
    alias: { '@shared': join(root, 'shared'), '@': join(root, 'src') },
    plugins: [{ name: 'stand-ins', setup(b) {
      b.onResolve({ filter: /^(?:@\/gl\/compositor|\.\/(?:autosave|fragmentParams|audioReact|fragmentCapture|log))$/ },
        ({path}) => ({path, namespace: 'stand-in'}))
      b.onLoad({ filter: /.*/, namespace: 'stand-in' }, () => ({ contents: `
        export const activity = {exporting:false,switching:false}, logWarn=()=>{}, logError=()=>{}, logInfo=()=>{},
          flushParamSaves=()=>{}, refreshStaleBakes=()=>{}, getCaptureFrame=()=>null
        export class Compositor {
          setSize(){} begin(){global.draws++} collect(){} drawLayer(){} drawLayerFx(){} startRead(){} finishRead(){}
          setRenderTarget(){} accumBlit(){} holdSources(){} dispose(){} contextLost(){return false}
        }` }))
    }}]
  })
  let job
  const renders = []
  Object.defineProperty(global, 'localStorage', {value: {getItem:()=>null, setItem(){}}})
  global.window = {kadr:{
    fileUrl: p => p, readUserStore:async()=>[], exportBegin:async data=>{job=data},
    rawEncodeStart:async()=>file('mock.mp4'), rawEncodeFrame:async()=>{}, rawEncodeEnd:async()=>{},
    exportUseVideo:async()=>{}, exportVideoDone:async()=>({ok:true}), exportCancel:async()=>{},
    rawEncodeKill(){}, rawEncodeDiscard(){}, onReverseProgress:()=>()=>{}, reverseMedia:async()=>file('mock.wav'),
    onFragmentProgress:()=>()=>{}, fragmentRender:async(id,{range})=>{
      renders.push([id,range])
      return {path:file('mock.wav'), start:range[0], duration:range[1]-range[0]}
    },
    probeMedia:async path=>({asset:{path,duration:3,kind:'audio',hasAudio:true}})
  }}
  global.HTMLVideoElement = class {currentTime = 0; readyState = 4; paused = true; seeking = false}
  global.document = {createElement:()=>({ getContext:()=>({clearRect(){},fillText(){}}) })}
  global.Image = class {complete=true; naturalWidth=2; naturalHeight=2}
  const k = createRequire(import.meta.url)(file('kadr.cjs'))
  const p = k.newProject()
  p.width=p.height=2
  const c = {...k.newClipDefaults(),id:'clip',kind:'media',assetId:'a',start:0,duration:2,inPoint:0}
  const a = {id:'a',kind:'audio',hasAudio:true,duration:0.3,path:file('input.wav')}
  p.assets.push(a)
  p.tracks[0].clips.push(c)
  const collect = (from=0,to=c.duration) => k.collectRangeAudio(p,from,to)
  const segs = collect()
  assert.equal(segs.length,7)
  assert.ok(Math.abs(segs.reduce((sum,s)=>sum+s.duration,0)-2)<1e-9)
  Object.assign(c,{speed:2, inPoint:0.15, loopStart:0.1})
  const mid = collect(0.12,0.4)
  assert.ok(Math.abs(mid[0].inPoint-0.19)<1e-9)
  assert.equal(mid[1].inPoint,0.1)
  assert.ok(Math.abs(mid.reduce((sum,s)=>sum+s.duration/s.speed,0)-0.28)<1e-9)
  Object.assign(c,{speed:1, inPoint:0, loopStart:undefined, fadeIn:2, fadeOut:1.5})
  await ff('-f','lavfi','-i','sine=f=1000:d=0.3:sample_rate=48000','-ac','2',a.path)
  const pcm = async (from,to) => {
    const path = file('mix.wav')
    await k.mixdownWav(collect(from,to),to-from,path)
    const b=readFileSync(path)
    return b.subarray(b.indexOf('data')+8)
  }
  const whole=await pcm(0,2), cut=await pcm(1,2)
  assert.ok(whole.length===2*48000*4 && cut.length===48000*4)
  // amix normalization differs by input count and can round one PCM unit either way.
  for (let q = 0; q < cut.length; q += 2) {
    assert.ok(Math.abs(whole.readInt16LE(48000*4+q) - cut.readInt16LE(q)) <= 1)
  }
  // Check the absolute level too: a fade must not start over on every lap.
  const tone=readFileSync(a.path)
  const i=1.05*48000+12, sample=tone.readInt16LE(tone.indexOf('data')+8+4*(i%14400))
  assert.ok(Math.abs(whole.readInt16LE(i*4)/sample-(i/48000/2)*((2-i/48000)/1.5))<0.001)
  console.log('PASS  loop boundaries, rate, in-point, fade phase and PCM range equality')

  const output=file('out.mp4'), source=file('source.mp4')
  await ff('-f','lavfi','-i','testsrc2=s=160x90:r=30:d=0.3','-c:v','libx264',output)
  await ff('-f','lavfi','-i','testsrc2=s=320x180:r=30:d=4','-c:v','libx264',source)
  const before=readFileSync(output)
  const preset={width:2,height:2,fps:30,ffmpegVideo:'copy',audioCodec:'aac',audioBitrate:'192k'}
  const spec={preset, duration:2, audioSegments:segs, outputPath:output}
  const muxer=new k.ExportMuxer()
  await assert.rejects(muxer.run(spec,source,()=>muxer.cancel()),/cancelled/)
  assert.ok(before.equals(readFileSync(output)))
  const run = data => new k.ExportMuxer().run(data,source,()=>{})
  await assert.rejects(run({...spec,preset:{...preset,audioCodec:'invalid_codec'}}),/ffmpeg exited/)
  assert.ok(before.equals(readFileSync(output)))
  const alias=file('source-alias.mp4')
  linkSync(source,alias)
  await assert.rejects(run({...spec,outputPath:alias,sourcePaths:[source]}),/исходника/)
  await run(spec)
  assert.ok(readFileSync(output).length>before.length)
  assert.ok(!readdirSync(dir).some(s=>s.startsWith('.kadr-mux-')))
  console.log('PASS  cancel, failure, alias, replacement and cleanup')

  // Deterministically replay a delayed 'close' from the child killed by a
  // cancel. The replacement child has already reached 'spawn' by then.
  await build({
    entryPoints:[join(root,'electron/preload.ts')], bundle:true, platform:'node',
    format:'cjs', outfile:file('preload.cjs'), alias:{'@shared':join(root,'shared')},
    plugins:[{name:'fake-child',setup(b){
      b.onResolve({filter:/^(electron|child_process)$/},({path})=>({path,namespace:'child'}))
      b.onLoad({filter:/.*/,namespace:'child'},()=>({contents:`
        export const ipcRenderer={sendSync:()=>''}, contextBridge={}, webUtils={}
        export const spawn=()=>global.spawnVideo()
      `}))
    }}]
  })
  const children=[]
  global.spawnVideo=()=>{
    const child=new EventEmitter()
    Object.assign(child,{stderr:new EventEmitter(),stdin:new EventEmitter(),kill(){child.killed=true}})
    child.stdin.write=(bytes,cb)=>{child.bytes=bytes.length; cb()}
    child.stdin.end=()=>child.emit('close',0)
    children.push(child)
    queueMicrotask(()=>child.emit('spawn'))
    return child
  }
  createRequire(import.meta.url)(file('preload.cjs'))
  const direct=global.kadr
  const startRaw=()=>direct.rawEncodeStart({width:2,height:2,fps:30,codec:'libx264',bitrate:1e6,outputPath:output})
  const now=Date.now
  try {
    Date.now=()=>400
    const existing=file('kadr-export-raw-400.mp4')
    writeFileSync(existing,'old')
    await assert.rejects(async()=>startRaw(),/EEXIST/)
    assert.equal(readFileSync(existing,'utf8'),'old')
    Date.now=()=>401
    await startRaw()
    direct.rawEncodeDiscard()
    assert.ok(children[0].killed)
    Date.now=()=>402
    await startRaw()
    children[0].emit('close',null)
    await direct.rawEncodeFrame(new Uint8Array(16))
    assert.equal(children[1].bytes,16)
    await direct.rawEncodeEnd()
  } finally { Date.now=now }
  console.log('PASS  temporary name collision and delayed close after direct encoder cancel')

  const src=file('alpha.webm'), out=file('reversed.webm')
  await ff('-f','lavfi','-i','color=red@0.4:size=160x90:rate=10:duration=1,format=yuva420p',
    '-f','lavfi','-i','sine=f=1000:d=1','-c:v','libvpx-vp9','-c:a','libopus',src)
  await k.makeReversed(src,0,1,out,{kind:'video',hasAudio:true,width:160,height:90,fps:10,
    ...await k.probeBasic(src)},file('chunks'))
  assert.ok((await k.probeBasic(out)).hasAlpha)
  const {stdout:alpha}=await ff('-c:v','libvpx-vp9','-i',out,'-frames:v','1','-vf','alphaextract','-f','rawvideo','-')
  assert.ok(Math.abs(alpha[0]-102)<=2)
  Object.assign(c,{fadeIn:0,fadeOut:0,inPoint:2,duration:5})
  a.duration=5
  k.useEditor.getState().setProject(structuredClone(p))
  const clip=()=>k.findClip(k.useEditor.getState().project,c.id).clip
  await k.reverseClip(c.id)
  assert.equal(clip().inPoint,1)
  assert.equal(clip().loopStart,0)
  await k.reverseClip(c.id)
  assert.equal(clip().inPoint,2)
  console.log('PASS  alpha pixels and reverse of a partial last lap')

  Object.assign(c,{inPoint:0,duration:2})
  Object.assign(a,{kind:'video',hasAudio:false,probeV:2,codec:'h264'})
  const el=new HTMLVideoElement()
  const player=new k.Player({setLoading(){}})
  player.pool.dispose()
  player.pool={get:()=>el,setVolume(){},pauseAllExcept(){}}
  for (const fps of [30,60,120]) {
    p.fps=a.fps=fps
    for (const n of [0,1,2,3,2,1,0]) {
      player.syncMedia(p,n/fps,false)
      assert.equal(el.currentTime,n/fps)
    }
  }
  el.play=async()=>{el.paused=false}
  a.duration=0.1
  c.inPoint=0.04
  player.syncMedia(p,0,true)
  assert.equal(el.currentTime,0.04)
  el.currentTime=0.09
  player.syncMedia(p,0.05,true)
  player.syncMedia(p,0.06,true)
  assert.equal(el.currentTime,0.04)
  c.inPoint=0
  a.duration=5
  const decoded=Object.create(k.Mp4FrameSource.prototype)
  Object.assign(decoded,{started:true,current:{timestamp:66667,duration:33333},outFrames:[],flushedAll:true,
    jump(){this.current={timestamp:0,duration:33333}}})
  assert.equal((await decoded.frameAt(1/60)).timestamp,0)
  global.fetch=async url=>url==='empty'?new Response(new Uint8Array()):
    url==='partial'?new Response(before.subarray(0,1500)):new Response('not found',{status:404})
  for (const name of ['empty','partial','missing']) {
    assert.equal(await deadline(k.Mp4FrameSource.open({path:name})),null)
  }
  // A whole MP4 can fit in the first read. On seek MP4Box can report the
  // end of the already-buffered bytes (= file size), not a valid Range.
  const tiny=file('tiny.mp4')
  await ff('-f','lavfi','-i','color=s=160x90:r=60','-frames:v','121',
    '-c:v','libx264','-bf','0','-g','60','-movflags','faststart',tiny)
  const bytes=readFileSync(tiny)
  const requests=[]
  global.fetch=async (_,{headers})=>{
    const start=Number(headers?.Range?.match(/\d+/)?.[0] || 0)
    requests.push(start)
    return start>=bytes.length ? new Response(null,{status:416}) :
      new Response(bytes.subarray(start),{headers:{'Content-Length':String(bytes.length-start)}})
  }
  global.EncodedVideoChunk=class { constructor(data){Object.assign(this,data)} }
  global.VideoDecoder=class {
    static async isConfigSupported(){return {supported:true}}
    constructor({output}){this.output=output}
    decodeQueueSize=0
    configure(){this.state='configured'}
    close(){this.state='closed'}
    decode({timestamp,duration}){this.output({timestamp,duration,close(){}})}
    async flush(){}
  }
  const buffered=await deadline(k.Mp4FrameSource.open({path:tiny}))
  assert.ok(buffered)
  for (const t of [1.008,0.508,0.008]) {
    const f=await deadline(buffered.frameAt(t))
    assert.equal(f.timestamp,Math.floor(60*t)/60*1e6)
  }
  buffered.close()
  assert.ok(requests.every(n=>n<bytes.length))
  let started
  const pending=new Promise(resolve=>{started=resolve})
  global.fetch=(_url,{signal})=>new Promise((_resolve,reject)=>{
    started()
    signal.addEventListener('abort',()=>reject(Error('aborted')))
  })
  const render=(range=null,progress=()=>{},audioOnly=false)=>k.startExport(p,{...preset,audioOnly},file('mock'),progress,range,{motionBlur:true})
  k.activity.switching=true
  await assert.rejects(render().done,/переноса исходников/)
  assert.equal(k.activity.exporting,false)
  k.activity.switching=false
  const stalled=render()
  await deadline(pending)
  stalled.cancel()
  await assert.rejects(deadline(stalled.done),/cancelled/)
  a.kind='image'
  const good=Image
  global.Image=class {complete=false;naturalWidth=0;async decode(){throw Error('missing')}}
  await assert.rejects(render().done,/input.wav.*missing/)
  global.Image=good
  // A blocked pipe must wake up on cancel, even before the frame writer
  // has acknowledged ownership of the first buffer.
  const original={...window.kadr}
  const pendingWrites=[]
  const blocked=new Promise(resolve=>{
    window.kadr.rawEncodeFrame=()=>new Promise((_ok,reject)=>{pendingWrites.push(reject);resolve()})
    window.kadr.rawEncodeKill=()=>pendingWrites.forEach(reject=>reject(Error('encoder killed')))
  })
  c.duration=0.05
  const interrupted=render()
  await deadline(blocked)
  interrupted.cancel()
  await assert.rejects(deadline(interrupted.done),/cancelled/)
  Object.assign(window.kadr,original)
  console.log('PASS  paused seek, short loop, MP4 EOF, abort, retry, image decode errors')

  p.fps=30
  c.duration=1
  c.effects=[{id:'blur',type:'blur',enabled:true,params:{size:10}}]
  global.draws=0
  await render().done
  assert.equal(global.draws,30)
  c.effects=[{id:'glow',type:'glow',enabled:true,params:{smoke:1,speed:1}}]
  global.draws=0
  await render().done
  assert.equal(global.draws,240)
  c.effects=[]
  p.tracks[0].clips=Array.from({length:300},(_,i)=>({...c,id:'c'+i,start:i/30,duration:1/30}))
  let peak=0
  await render(null,()=>{peak=Math.max(peak,k.previewPoolStats().elements)}).done
  assert.ok(peak<=61)
  const canvases=Array.from({length:100},(_,i)=>k.getTextLayer('text'+i,'x',{fontSize:36},3840,2160).canvas)
  assert.equal(canvases.filter(c=>c.width).length,4)
  k.clearTextCache()
  assert.ok(canvases.every(c=>!c.width))
  console.log('PASS  static blur, animated glow, bounded slideshow and text cache')

  const frag={...c,kind:'remotion',fragmentId:'A',duration:600,start:30,
    fragmentMeta:{fps:30,durationInFrames:18000}}
  p.tracks[0].clips=[frag]
  await render({start:0,end:0.25}).done
  p.tracks[0].muted=true
  await render({start:31,end:32}).done
  p.tracks[0].muted=false
  frag.muted=true
  await assert.rejects(render({start:31,end:32},()=>{},true).done,/нет звука/)
  assert.equal(renders.length,0)
  frag.muted=false
  await render({start:330,end:331},()=>{},true).done
  assert.deepEqual(renders,[['A',[299.5,301.5]]])
  assert.equal(job.audioSegments[0].inPoint,0.5)
  assert.equal(frag.inPoint,0)
  Object.assign(frag,{loopStart:0,inPoint:599,duration:15})
  await render({start:32,end:33},()=>{},true).done
  assert.deepEqual(renders[1],['A',[0.5,2.5]])
  assert.equal(job.audioSegments[0].inPoint,0.5)
  await render({start:30,end:32},()=>{},true).done
  assert.deepEqual(job.audioSegments.map(s=>s.inPoint),[599,0])
  console.log('PASS  fragment filtering, partial audio ranges and repeat phase')
} finally {
  rmSync(dir,{recursive:true,force:true})
}

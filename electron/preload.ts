import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { spawn, type ChildProcess } from 'child_process'
import { rm, accessSync, openSync, closeSync, constants as fsConstants } from 'fs'
import { tmpdir } from 'os'
import type { KadrApi, ExportProgress, CriticView } from '@shared/types'
import { rawEncodeArgs } from '@shared/rawEncode'
import { exportTempPath } from '@shared/exportTemp'

// Direct export encoder: ffmpeg is spawned HERE, in the renderer process
// (sandbox is off), so raw frames go straight from JS memory into its stdin
// through one kernel pipe. Every cross-process route (IPC invoke, WebSocket)
// tops out near ~350 MB/s in Electron — ~20 ms of main-thread per 1080p
// frame, slower than the encode itself.
let rawEnc: ChildProcess | null = null
let rawEncErr = ''
let rawEncExit: Promise<void> | null = null
/** the file the current direct encode writes — this module's own, so
 *  rawEncodeDiscard can remove it without taking a path from anyone */
let rawEncOut: string | null = null

function killRawEncoder() {
  try { rawEnc?.kill('SIGKILL') } catch { /* gone */ }
  rawEnc = null
  rawEncExit = null
}

// capability token for the kadr:// media protocol (issue #13). Sync on purpose:
// fileUrl must work from the renderer's very first frame.
const MEDIA_TOKEN: string = ipcRenderer.sendSync('media:token')

const api: KadrApi = {
  rawEncodeStart: ({ outputPath, ...o }) => {
    // next to the output, not in a tmpfs /tmp (shared/exportTemp.ts, kadr#17)
    const out = exportTempPath(outputPath, 'raw', tmpdir(), (dir) => {
      try { accessSync(dir, fsConstants.W_OK); return true } catch { return false }
    })
    // The timestamp in a temporary name is not a guarantee of ownership.
    // Reserve it before allowing ffmpeg -y or the cancel path to touch it.
    closeSync(openSync(out, 'wx'))
    let child: ChildProcess
    try {
      child = spawn(process.env.KADR_FFMPEG || 'ffmpeg', rawEncodeArgs({ ...o, out }), {
        stdio: ['pipe', 'ignore', 'pipe']
      })
    } catch (err) {
      rm(out, { force: true }, () => {})
      throw err
    }
    rawEncOut = out
    rawEnc = child
    rawEncErr = ''
    // A cancelled encoder can still send data and close after the next
    // export has started. Its callbacks must never clear the new child.
    let message = ''
    child.stderr!.on('data', (c) => {
      message = (message + c).slice(-1600)
      if (rawEnc === child) rawEncErr = message
    })
    // a killed or crashed ffmpeg breaks its stdin (EPIPE). That failure
    // reaches the export already — through the write callback and the exit
    // code — but a stream with no 'error' listener ALSO throws it as an
    // uncaught exception: one more failure in the log for every cancel (kadr#17)
    child.stdin!.on('error', () => { /* reported by rawEncodeFrame / rawEncExit */ })
    rawEncExit = new Promise<void>((resolve, reject) => {
      child.on('close', (code) => {
        if (rawEnc === child) rawEnc = null
        if (code === 0) resolve()
        else reject(new Error(`raw encoder exited ${code}: ${message.slice(-800)}`))
      })
    })
    rawEncExit.catch(() => { /* surfaced via frame/end */ })
    return new Promise((resolve, reject) => {
      let spawned = false
      child.once('spawn', () => { spawned = true; resolve(out) })
      child.once('error', (e) => {
        if (rawEnc === child) rawEnc = null
        if (!spawned) rm(out, { force: true }, () => {})
        reject(e)
      })
    })
  },
  // with contextIsolation off the view arrives BY REFERENCE — zero copies;
  // resolve = ffmpeg's stdin accepted the memory, only then reuse the buffer
  rawEncodeFrame: (view) =>
    new Promise((resolve, reject) => {
      const stdin = rawEnc?.stdin
      if (!stdin || stdin.destroyed) {
        reject(new Error(`raw encoder gone: ${rawEncErr.slice(0, 300)}`))
        return
      }
      // The frame buffer is handed over BY REFERENCE (contextIsolation is
      // off exactly to avoid an 8 MB copy per frame) and the exporter reuses
      // it as soon as this promise resolves. `write()` returning true only
      // means "you may keep writing" — the chunk itself can still sit in the
      // stream's queue, still pointing at our buffer, so resolving on it let
      // the next frame overwrite data ffmpeg had not read yet: exports came
      // out with occasional TORN frames (half frame k, half frame k+2) and
      // no two runs were pixel-identical. The write callback fires only once
      // the chunk has actually been flushed to the pipe.
      stdin.write(view, (err) => (err ? reject(err) : resolve()))
    }),
  rawEncodeEnd: async () => {
    rawEnc?.stdin?.end()
    const exit = rawEncExit
    await exit
    if (rawEncExit === exit) rawEncExit = null
  },
  rawEncodeKill: () => killRawEncoder(),
  // A cancelled or failed export used to leave its partial video in the temp
  // folder — on a tmpfs /tmp that is RAM, held until reboot, one file per
  // cancel. Only for a stream main has NOT taken over (exportUseVideo): after
  // that, a failed mux keeps the file on purpose and names it to the user.
  rawEncodeDiscard: () => {
    const out = rawEncOut
    rawEncOut = null
    killRawEncoder()
    if (out) rm(out, { force: true }, () => { /* nothing to remove */ })
  },

  openMediaDialog: () => ipcRenderer.invoke('media:open-dialog'),
  probeMedia: (path) => ipcRenderer.invoke('media:probe', path),
  fileUrl: (path) => {
    // Windows paths (D:\dir\file) must become /D:/dir/file — a raw drive
    // letter glued after the host ('kadr://mediaD:\…') is an INVALID URL:
    // the element never loads and the preview spins forever (issue #6)
    const posix = path.replace(/\\/g, '/')
    const abs = posix.startsWith('/') ? posix : `/${posix}`
    // ?t= is the capability token gating the protocol (issue #13, see main.ts);
    // ? and # are escaped above, so the query can only be this one
    return `kadr://media${encodeURI(abs).replace(/[?#]/g, encodeURIComponent)}?t=${MEDIA_TOKEN}`
  },
  pathForFile: (f) => {
    try { return webUtils.getPathForFile(f) } catch { return '' }
  },
  downloadMedia: (url) => ipcRenderer.invoke('media:download', url),
  saveBlobMedia: (name, mime, data) => ipcRenderer.invoke('media:save-blob', name, mime, data),
  portalFiles: (key) => ipcRenderer.invoke('media:portal-files', key),
  clipboardMedia: () => ipcRenderer.invoke('media:clipboard-paste'),
  dropLog: (entry) => ipcRenderer.send('debug:drop-log', entry),

  saveProjectDialog: (name) => ipcRenderer.invoke('project:save-dialog', name),
  openProjectDialog: () => ipcRenderer.invoke('project:open-dialog'),
  readProject: (path) => ipcRenderer.invoke('project:read', path),
  onBlockedUnload: cb => {
    const handler = (_e: Electron.IpcRendererEvent, closing: boolean) => cb(closing)
    ipcRenderer.on('project:blocked', handler)
    return () => ipcRenderer.removeListener('project:blocked', handler)
  },
  closeEditor: () => ipcRenderer.send('project:close'),
  confirmProject: (name, ru) => ipcRenderer.invoke('project:confirm', name, ru),
  writeTranscriptPair: (base, srt, txt) => ipcRenderer.invoke('file:write-transcript', base, srt, txt),
  writeProject: (path, project) => ipcRenderer.invoke('project:write', path, project),
  autosaveProject: (project, mainPath) => ipcRenderer.invoke('project:autosave', project, mainPath),

  storageScan: (projects, open) => ipcRenderer.invoke('storage:scan', projects, open),
  storagePrune: (req) => ipcRenderer.invoke('storage:prune', req),
  readUserStore: (name) => ipcRenderer.invoke('store:read', name),
  writeUserStore: (name, data) => ipcRenderer.invoke('store:write', name, data),

  reverseMedia: (path, start, duration, info) =>
    ipcRenderer.invoke('media:reverse', path, start, duration, info),
  onReverseProgress: (cb) => {
    const handler = (_e: unknown, p: { path: string; start: number; duration: number; progress: number }) => cb(p)
    ipcRenderer.on('reverse:progress', handler)
    return () => ipcRenderer.removeListener('reverse:progress', handler)
  },
  requestProxy: (path, duration, opts) => ipcRenderer.invoke('proxy:request', path, duration, opts),
  requestDecoded: (path, duration, opts) => ipcRenderer.invoke('media:decoded', path, duration, opts),
  pickDirectory: (title) => ipcRenderer.invoke('dialog:pick-dir', title),
  saveSnapshot: (dir, baseName, png) => ipcRenderer.invoke('snapshot:save', dir, baseName, png),
  measureLoudness: (path, start, duration) => ipcRenderer.invoke('media:loudness', path, start, duration),
  meanVolume: (path, start, duration) => ipcRenderer.invoke('media:mean-volume', path, start, duration),
  audioEnvelope: (req) => ipcRenderer.invoke('audio:envelope', req),
  audioAnalyze: (req) => ipcRenderer.invoke('audio:analyze', req),
  soundLibrary: (rescan) => ipcRenderer.invoke('sounds:library', !!rescan),
  soundSetMeta: (id, meta) => ipcRenderer.invoke('sounds:set-meta', id, meta),
  onProxyProgress: (cb) => {
    const handler = (_e: unknown, p: { path: string; progress: number }) => cb(p)
    ipcRenderer.on('proxy:progress', handler)
    return () => ipcRenderer.removeListener('proxy:progress', handler)
  },

  exportDialog: (name, ext) => ipcRenderer.invoke('export:dialog', name, ext),
  exportBegin: (job) => ipcRenderer.invoke('export:begin', job),
  exportVideoChunk: (data, position) => ipcRenderer.invoke('export:video-chunk', data, position),
  exportRawBegin: (width, height, fps, outWidth, outHeight) =>
    ipcRenderer.invoke('export:raw-begin', width, height, fps, outWidth, outHeight),
  exportRawFrame: (data) => ipcRenderer.invoke('export:raw-frame', data),
  exportRawEnd: () => ipcRenderer.invoke('export:raw-end'),
  exportUseVideo: (path) => ipcRenderer.invoke('export:use-video', path),
  exportVideoDone: () => ipcRenderer.invoke('export:video-done'),
  exportCancel: () => ipcRenderer.invoke('export:cancel'),
  onExportProgress: (cb) => {
    const handler = (_e: unknown, p: ExportProgress) => cb(p)
    ipcRenderer.on('export:progress', handler)
    return () => ipcRenderer.removeListener('export:progress', handler)
  },

  fragmentEnsure: () => ipcRenderer.invoke('fragment:ensure'),
  fragmentServer: () => ipcRenderer.invoke('fragment:server'),
  fragmentCreate: (spec, projectDir) => ipcRenderer.invoke('fragment:create', spec, projectDir),
  fragmentDelete: (id) => ipcRenderer.invoke('fragment:delete', id),
  fragmentRelocate: (projectDir, ids, source) => ipcRenderer.invoke('fragment:relocate', projectDir, ids, source),
  fragmentAudioHash: (id, checkUsage) => ipcRenderer.invoke('fragment:audio-hash', id, checkUsage),
  fragmentWriteFile: (id, name, content) => ipcRenderer.invoke('fragment:write-file', id, name, content),
  fragmentParamsWrite: (id, patch) => ipcRenderer.invoke('fragment:params-write', id, patch),
  fragmentCaptureStart: (id, url, w, h, fps) =>
    ipcRenderer.invoke('fragment:capture-start', id, url, w, h, fps),
  fragmentCaptureStop: (id) => ipcRenderer.invoke('fragment:capture-stop', id),
  fragmentCaptureSync: (id, msg) => ipcRenderer.send('fragment:capture-sync', id, msg),
  fragmentCaptureQuery: (id) => ipcRenderer.invoke('fragment:capture-query', id),
  onFragmentFrame: (cb) => {
    const handler = (_e: unknown, p: { id: string; w: number; h: number; data: Uint8Array }) => cb(p)
    ipcRenderer.on('fragment:frame', handler)
    return () => ipcRenderer.removeListener('fragment:frame', handler)
  },
  fragmentTypecheck: (id) => ipcRenderer.invoke('fragment:typecheck', id),
  probeBasic: (path) => ipcRenderer.invoke('media:probe-basic', path),
  fragmentMedia: (path, projectDir, opts) => ipcRenderer.invoke('media:fragment-media', path, projectDir, opts),
  fragmentInspect: (id) => ipcRenderer.invoke('fragment:inspect', id),
  fragmentCollide: (id, step) => ipcRenderer.invoke('fragment:collide', id, step),
  modelImport: (path, projectDir, opts) => ipcRenderer.invoke('model:import', path, projectDir, opts),
  modelList: (projectDir) => ipcRenderer.invoke('model:list', projectDir),
  fragmentCaptureResize: (id, w, h) => ipcRenderer.invoke('fragment:capture-resize', id, w, h),
  onFragmentCaptureLog: (cb) => {
    const handler = (_e: unknown, p: { id: string; level: 'error' | 'warn'; msg: string }) => cb(p)
    ipcRenderer.on('fragment:capture-log', handler)
    return () => ipcRenderer.removeListener('fragment:capture-log', handler)
  },
  fragmentRender: (id, opts) => ipcRenderer.invoke('fragment:render', id, opts),
  fragmentCancelRender: () => ipcRenderer.invoke('fragment:cancel-render'),
  gpuGet: () => ipcRenderer.invoke('gpu:get'),
  gpuSet: (pref: string) => ipcRenderer.invoke('gpu:set', pref),
  gpuReport: (renderer: string) => ipcRenderer.invoke('gpu:report', renderer),
  onFragmentProgress: (cb) => {
    const handler = (_e: unknown, p: { id: string; phase: string; progress: number }) => cb(p)
    ipcRenderer.on('fragment:progress', handler)
    return () => ipcRenderer.removeListener('fragment:progress', handler)
  },

  ttsReleasePhrases: paths => ipcRenderer.invoke('tts:release-phrases', paths),
  ttsSpeakPhrase: (req) => ipcRenderer.invoke('tts:speak-phrase', req),
  voiceSplice: (req) => ipcRenderer.invoke('voice:splice', req),
  voiceSilenceAt: (path, at) => ipcRenderer.invoke('voice:silence-at', path, at),
  voiceVerdicts: (req) => ipcRenderer.invoke('voice:verdicts', req),
  voiceReindex: (req) => ipcRenderer.invoke('voice:reindex', req),
  voiceVersions: (req) => ipcRenderer.invoke('voice:versions', req),
  voiceLearn: (req) => ipcRenderer.invoke('voice:learn', req),
  voiceSelfTest: (python) => ipcRenderer.invoke('voice:selftest', python),
  voiceCheck: (req) => ipcRenderer.invoke('voice:check', req),
  voiceCheckCancel: () => ipcRenderer.invoke('voice:cancel'),
  voicePhraseAt: (req) => ipcRenderer.invoke('voice:phrase-at', req),
  onVoiceProgress: (cb) => {
    const handler = (_e: unknown, p: { progress: number; stage: string }) => cb(p)
    ipcRenderer.on('voice:progress', handler)
    return () => ipcRenderer.removeListener('voice:progress', handler)
  },

  ttsHasKey: () => ipcRenderer.invoke('tts:has-key'),
  ttsIsMock: () => ipcRenderer.invoke('tts:is-mock'),
  ttsSetKey: (key) => ipcRenderer.invoke('tts:set-key', key),
  ttsVoices: (proxy) => ipcRenderer.invoke('tts:voices', proxy),
  ttsSpeak: (req) => ipcRenderer.invoke('tts:speak', req),
  ttsCancel: () => ipcRenderer.invoke('tts:cancel'),
  onTtsProgress: (cb) => {
    const handler = (_e: unknown, p: { progress: number; stage: string; text?: string }) => cb(p)
    ipcRenderer.on('tts:progress', handler)
    return () => ipcRenderer.removeListener('tts:progress', handler)
  },

  transcribe: (req) => ipcRenderer.invoke('transcribe:run', req),
  transcribeCancel: () => ipcRenderer.invoke('transcribe:cancel'),
  onTranscribeProgress: (cb) => {
    const handler = (_e: unknown, p: { progress: number; text: string }) => cb(p)
    ipcRenderer.on('transcribe:progress', handler)
    return () => ipcRenderer.removeListener('transcribe:progress', handler)
  },
  readTextFile: (path) => ipcRenderer.invoke('file:read-text', path),
  writeTextFile: (path, content) => ipcRenderer.invoke('file:write-text', path, content),
  statFile: (path) => ipcRenderer.invoke('file:stat', path),

  claudeOpen: (cols, rows, cwd, provider) => ipcRenderer.invoke('claude:open', cols, rows, cwd, provider),
  claudeInput: (data) => ipcRenderer.send('claude:input', data),
  claudeResize: (cols, rows) => ipcRenderer.send('claude:resize', cols, rows),
  claudeClose: () => ipcRenderer.invoke('claude:close'),
  onClaudeData: (cb) => {
    const handler = (_e: unknown, data: string) => cb(data)
    ipcRenderer.on('claude:data', handler)
    return () => ipcRenderer.removeListener('claude:data', handler)
  },
  onClaudeExit: (cb) => {
    const handler = (_e: unknown, code: number) => cb(code)
    ipcRenderer.on('claude:exit', handler)
    return () => ipcRenderer.removeListener('claude:exit', handler)
  },

  criticList: () => ipcRenderer.invoke('critic:list'),
  onCriticChanged: (cb) => {
    const handler = (_e: unknown, v: CriticView) => cb(v)
    ipcRenderer.on('critic:changed', handler)
    return () => ipcRenderer.removeListener('critic:changed', handler)
  }
}

// Side-effect guard: prevent Vite from tree-shaking the api object
// because the renderer accesses these methods at runtime via window.kadr
void Object.keys(api)

// contextIsolation is off (see main.ts: export frames pass by reference),
// so the api object lands on the shared window directly; the bridge branch
// keeps working if isolation is ever re-enabled.
Object.defineProperty(globalThis, 'kadr', { value: api, writable: true, configurable: true })
if (process.contextIsolated) contextBridge.exposeInMainWorld('kadr', api)
console.log('[preload] kadr api keys:', Object.keys(api))

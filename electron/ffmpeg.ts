// ffmpeg/ffprobe helpers running in the main process.
import { masterLimiterChain } from '@shared/audioMaster'
import { execFile, spawn, ChildProcess } from 'child_process'
import { promisify } from 'util'
import { promises as fsp } from 'fs'
import { join, basename, dirname, extname, resolve } from 'path'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'
import type { ProbeResult, ExportJob, ExportProgress, WaveformData, AudioSegment } from '@shared/types'
import { rawEncodeArgs } from '@shared/rawEncode'
import { filterFileFlag, packedColourChain, type FilterFileFlag } from '@shared/ffmpegFlags'

const execFileP = promisify(execFile)

export const FFMPEG = process.env.KADR_FFMPEG || 'ffmpeg'
export const FFPROBE = process.env.KADR_FFPROBE || 'ffprobe'

/** `ffmpeg -version` of the installed ffmpeg, asked once ('' when it does not answer);
    the spellings that differ between releases are picked from it (shared/ffmpegFlags.ts) */
let versionText: Promise<string> | null = null
function ffmpegVersionText(): Promise<string> {
  versionText ??= execFileP(FFMPEG, ['-hide_banner', '-version']).then(({ stdout }) => stdout, () => '')
  return versionText
}
function filterFileFlagOfFfmpeg(): Promise<FilterFileFlag> {
  return ffmpegVersionText().then(filterFileFlag)
}

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i

export async function probeMedia(path: string): Promise<ProbeResult> {
  const { stdout } = await execFileP(FFPROBE, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format', '-show_streams',
    path
  ], { maxBuffer: 16 * 1024 * 1024 })
  const info = JSON.parse(stdout)
  const streams: any[] = info.streams || []
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = streams.find((s) => s.codec_type === 'audio')
  const isImage = !!video && (IMAGE_EXT.test(path) || (video.nb_frames === '1' && !audio))

  const duration = parseFloat(info.format?.duration ?? video?.duration ?? audio?.duration ?? '0') || 0
  let fps = 0
  if (video?.avg_frame_rate && video.avg_frame_rate !== '0/0') {
    const [n, d] = video.avg_frame_rate.split('/').map(Number)
    if (d > 0) fps = n / d
  }

  const kind = isImage ? 'image' : video ? 'video' : 'audio'
  const name = basename(path)

  const asset: ProbeResult['asset'] = {
    path,
    name,
    kind,
    duration: isImage ? 0 : duration,
    width: video?.width || 0,
    height: video?.height || 0,
    fps: fps || 30,
    hasAudio: !!audio
  }
  if (kind === 'video' && video?.codec_name) asset.codec = video.codec_name
  if (kind === 'video') {
    const b = videoBasics(video)
    if (b.rotation) asset.rotation = b.rotation
    if (b.rotation === 90 || b.rotation === 270) [asset.width, asset.height] = [asset.height, asset.width]
    if (b.hdr) asset.hdr = b.hdr
    asset.probeV = 2
  }
  if (kind === 'video') {
    // alpha travels two ways: an alpha pixel format (yuva…, rgba, prores
    // 4444) or WebM's container-level alpha_mode tag (vp8/vp9 alpha planes —
    // their pix_fmt still reads plain yuv420p)
    const pf = String(video?.pix_fmt ?? '')
    const tagAlpha = String(video?.tags?.alpha_mode ?? video?.tags?.ALPHA_MODE ?? '') === '1'
    const pfAlpha = /^(yuva|rgba|argb|abgr|bgra|gbrap|ya8|ya16)/.test(pf)
    if (tagAlpha || pfAlpha) asset.hasAlpha = true
  }

  if (kind !== 'audio') {
    try {
      asset.thumbnail = await makeThumbnail(path, kind === 'image' ? 0 : Math.min(0.5, duration / 2))
    } catch { /* poster is optional */ }
    if (kind === 'video' && duration > 0.5) {
      try {
        asset.thumbnailEnd = await makeThumbnail(path, Math.max(0, duration - 0.3))
      } catch { /* tail poster is optional */ }
    }
  }
  if (audio && !isImage) {
    try {
      asset.waveform = await readWaveform(path, duration)
    } catch { /* waveform is optional */ }
  }
  return { asset }
}

/**
 * Rotation and HDR of a video stream. Rotation: the container tag (degrees
 * clockwise) or the display matrix (ffprobe's `rotation` is counter-clockwise);
 * a phone's portrait clip is stored landscape with 90 on it. The asset reports
 * the size as SHOWN — the preview element and every intermediate ffmpeg makes
 * are upright.
 */
function videoBasics(video: any): { rotation?: number; hdr?: 'hlg' | 'pq' } {
  const tag = Number(video?.tags?.rotate)
  const sd = (video?.side_data_list ?? []).find((d: any) => d.rotation !== undefined)
  const rot = Number.isFinite(tag) ? tag : sd ? -Number(sd.rotation) : 0
  const r = (((Math.round(rot / 90) * 90) % 360) + 360) % 360
  const trc = String(video?.color_transfer ?? '')
  return {
    ...(r ? { rotation: r } : {}),
    ...(trc === 'arib-std-b67' ? { hdr: 'hlg' as const } : trc === 'smpte2084' ? { hdr: 'pq' as const } : {})
  }
}

/** codec, alpha, rotation, HDR — ffprobe only (the exporter asks this of old assets) */
export async function probeBasic(path: string): Promise<{ codec?: string; hasAlpha?: boolean; rotation?: number; hdr?: 'hlg' | 'pq' }> {
  const { stdout } = await execFileP(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', path], { maxBuffer: 16 * 1024 * 1024 })
  const video = (JSON.parse(stdout).streams ?? []).find((s: any) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!video) return {}
  const pf = String(video.pix_fmt ?? '')
  const tagAlpha = String(video.tags?.alpha_mode ?? video.tags?.ALPHA_MODE ?? '') === '1'
  return {
    codec: video.codec_name,
    ...(tagAlpha || /^(yuva|rgba|argb|abgr|bgra|gbrap|ya8|ya16)/.test(pf) ? { hasAlpha: true } : {}),
    ...videoBasics(video)
  }
}

async function makeThumbnail(path: string, at: number): Promise<string> {
  const args = [
    '-v', 'error',
    ...(at > 0 ? ['-ss', String(at)] : []),
    '-i', path,
    '-frames:v', '1',
    '-vf', 'scale=192:-2',
    '-f', 'image2pipe', '-vcodec', 'mjpeg', '-'
  ]
  const buf = await runCollect(FFMPEG, args)
  return 'data:image/jpeg;base64,' + buf.toString('base64')
}

/**
 * Audacity-style envelope: per-bin peak + RMS at up to 1000 bins/sec
 * (lower for very long files to cap the payload at ~2M bins).
 */
async function readWaveform(path: string, duration: number): Promise<WaveformData> {
  const SR = 16000
  const rate = Math.max(50, Math.min(1000, Math.floor(2_000_000 / Math.max(1, duration))))
  const bin = Math.max(1, Math.round(SR / rate))
  const raw = await runCollect(FFMPEG, [
    '-v', 'error', '-i', path,
    '-map', 'a:0', '-ac', '1', '-ar', String(SR),
    '-f', 's16le', '-'
  ], 2 * SR * Math.max(1, duration + 5) + 1024)
  const samples = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 2))
  const bins = Math.ceil(samples.length / bin)
  const maxArr = new Uint8Array(bins)
  const rmsArr = new Uint8Array(bins)
  for (let b = 0; b < bins; b++) {
    const from = b * bin
    const to = Math.min(from + bin, samples.length)
    let peak = 0
    let sq = 0
    for (let j = from; j < to; j++) {
      const v = Math.abs(samples[j])
      if (v > peak) peak = v
      sq += samples[j] * samples[j]
    }
    maxArr[b] = Math.min(255, Math.round((peak / 32768) * 255))
    rmsArr[b] = Math.min(255, Math.round((Math.sqrt(sq / Math.max(1, to - from)) / 32768) * 255))
  }
  return {
    rate: SR / bin,
    max: Buffer.from(maxArr).toString('base64'),
    rms: Buffer.from(rmsArr).toString('base64')
  }
}

/** Input decoder flags: vpx alpha only decodes through the libvpx decoders
    (the native vp8/vp9 decoder silently drops the alpha plane). */
function alphaInputArgs(codec?: string): string[] {
  if (codec === 'vp9') return ['-c:v', 'libvpx-vp9']
  if (codec === 'vp8') return ['-c:v', 'libvpx']
  return []
}

/**
 * Preview proxy: light 540p H.264 + AAC copy of a heavy source. Sources with
 * an alpha channel become VP9+alpha WebM instead — H.264 would bake the
 * transparency into a solid background. The preview decodes this instead of
 * the original; export always reads the original.
 */
export function makeProxy(
  src: string,
  out: string,
  duration: number,
  onProgress?: (p: number) => void,
  opts?: { alpha?: boolean; codec?: string; vfPre?: string }
): Promise<void> {
  // vfPre: a conversion before the scale (an HDR source's tone mapping — electron/hdr.ts)
  const pre = opts?.vfPre ? `${opts.vfPre},` : ''
  const args = opts?.alpha ? [
    '-y', '-v', 'error', '-progress', 'pipe:1',
    ...alphaInputArgs(opts.codec),
    '-i', src,
    '-vf', "scale=-2:'min(540,ih)'",
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '32', '-b:v', '0',
    '-cpu-used', '8', '-row-mt', '1',
    '-c:a', 'libopus', '-b:a', '96k',
    out
  ] : [
    '-y', '-v', 'error', '-progress', 'pipe:1',
    '-i', src,
    '-vf', `${pre}scale=-2:'min(540,ih)'`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart',
    out
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    let buf = ''
    child.stdout.on('data', (c) => {
      buf += c
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        const m = line.match(/^out_time_us=(\d+)/)
        if (m && duration > 0 && onProgress) {
          onProgress(Math.min(1, Number(m[1]) / 1e6 / duration))
        }
      }
    })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`proxy ffmpeg exited ${code}: ${err.slice(0, 500)}`))
    })
  })
}

/**
 * EBU R128 loudness of a source range: integrated LUFS + true peak dBTP
 * from ffmpeg's loudnorm measurement pass (JSON printed to stderr).
 */
export function measureLoudness(
  src: string,
  start: number,
  duration: number
): Promise<{ i: number; tp: number }> {
  const args = [
    '-v', 'info', '-nostats',
    ...(start > 0 ? ['-ss', start.toFixed(3)] : []),
    ...(duration > 0 ? ['-t', duration.toFixed(3)] : []),
    '-i', src, '-vn',
    '-af', 'loudnorm=I=-14:TP=-1:print_format=json',
    '-f', 'null', '-'
  ]
  return new Promise((resolve, reject) => {
    execFile(FFMPEG, args, { maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) => {
      // ffmpeg exits 0 on success; the measurement JSON is on stderr
      const m = String(stderr).match(/\{[^{}]*"input_i"[\s\S]*?\}/)
      if (!m) {
        reject(err instanceof Error ? err : new Error(`loudnorm produced no measurement: ${String(stderr).slice(-300)}`))
        return
      }
      try {
        const j = JSON.parse(m[0])
        const i = parseFloat(j.input_i)
        const tp = parseFloat(j.input_tp)
        if (!isFinite(i) || i <= -70) {
          reject(new Error('clip audio is silent — nothing to normalize'))
          return
        }
        resolve({ i, tp: isFinite(tp) ? tp : -1 })
      } catch (e) { reject(e as Error) }
    })
  })
}

export interface PackedAlphaPlan {
  /** false = keep the slower element-decode path for this source */
  canPack: boolean
  /** the matrix a browser decode of this source ends up using */
  matrix: string
  /** size the packed intermediate will reach, bytes per second of source */
  bytesPerSecond: number
}

/**
 * Everything requestDecoded needs to decide on packing a source as
 * colour-over-matte, from ONE ffprobe.
 *
 * Every source but a full-range one can be packed: the packer converts the
 * picture to BT.709 limited, the one space Chromium hands to WebGL untouched.
 * (Full-range YUV is rare in alpha footage and would need its own dance, so
 * it keeps the slower element-decode path — correct, just slow.)
 */
export async function packedAlphaPlan(src: string): Promise<PackedAlphaPlan> {
  const t = await probeColorTags(src)
  // The lossless intermediate grows with PIXELS, not with running time:
  // measured 3.7 MB/s for 1080p60, i.e. ~0.030 bytes per source pixel. The
  // disk check used to reserve a flat 9 MB/s, which happens to be that same
  // 2.4× margin at 1080p60 and a serious UNDER-estimate at anything larger —
  // 4K carries four times the pixels, so a long 4K source could pass the
  // check and then run the volume dry mid-build. Keep the margin, follow the
  // frame size. A source that would not probe is assumed to be 1080p60,
  // exactly what the flat figure assumed.
  const w = t.width || 1920
  const h = t.height || 1080
  const fps = t.fps || 60
  return {
    canPack: t.range !== 'pc',
    // Untagged footage (Remotion's VP9 renders included) is read as BT.601 by
    // the <video> pipeline — measured against known RGB: BT.709 turned pure
    // red into (255, 36, 12).
    matrix: t.matrix || 'bt601',
    bytesPerSecond: w * h * fps * 0.075
  }
}

async function probeColorTags(
  src: string
): Promise<{ matrix: string; range: string; width: number; height: number; fps: number }> {
  let s: Record<string, string> = {}
  try {
    const { stdout } = await execFileP(FFPROBE, [
      '-v', 'error', '-select_streams', 'v:0', '-print_format', 'json',
      '-show_entries', 'stream=width,height,r_frame_rate,color_space,color_range', src
    ], { maxBuffer: 1024 * 1024 })
    s = (JSON.parse(stdout).streams || [])[0] || {}
  } catch { /* fall through to the heuristic */ }
  const known = (v?: string) => (v && v !== 'unknown' && v !== 'reserved' ? v : '')
  const [num, den] = String(s.r_frame_rate || '').split('/')
  const fps = Number(num) / (Number(den) || 1)
  return {
    matrix: known(s.color_space),
    range: known(s.color_range) === 'pc' ? 'pc' : 'tv',
    width: Number(s.width) || 0,
    height: Number(s.height) || 0,
    fps: Number.isFinite(fps) && fps > 0 ? fps : 0
  }
}

/**
 * Full-resolution H.264 intermediate for sources Chromium cannot decode
 * (HEVC without VAAPI, mpeg4, prores, …). Near-lossless on purpose — the
 * export pipeline re-encodes it once more; video-only (the audio mix always
 * reads the original).
 */
export async function makeDecoded(
  src: string,
  out: string,
  duration: number,
  onProgress?: (p: number) => void,
  opts?: { alpha?: boolean; codec?: string; packed?: boolean; matrix?: string; vfPre?: string }
): Promise<void> {
  const colour = opts?.packed ? packedColourChain(await ffmpegVersionText(), opts.matrix || 'bt601') : ''
  const args = opts?.packed ? [
    // ALPHA FAST PATH. Chromium's WebCodecs cannot decode alpha at all
    // (VP9-alpha WebM carries it as container side data; ProRes 4444 is
    // unsupported), so alpha sources fell back to per-frame <video> seeks —
    // ~0.2 s per frame, i.e. 4 fps exports. Packing colour over its alpha
    // matte into ONE ordinary H.264 MP4 (2× height) turns them into plain
    // mp4s the fast demux+WebCodecs path reads at full speed; the compositor
    // shader recombines the halves. LOSSLESS on purpose (-qp 0): the export
    // must be pixel-identical to the old element-decode path, so this
    // intermediate may not add a generation. The matte is mapped full→limited
    // range so the decoder's limited→full expansion restores it exactly.
    // Cost: ~400 MB per minute of 1080p60, encoded at ~1.3× realtime once
    // per source (cached); the disk guard in requestDecoded keeps it sane.
    '-y', '-v', 'error', '-progress', 'pipe:1',
    ...alphaInputArgs(opts.codec),
    '-i', src,
    '-filter_complex',
    '[0:v]format=yuva420p,split=2[c][a];' +
    // the picture's samples are copied verbatim — no colour conversion is
    // applied here or tagged on the file, so the decoder treats it exactly
    // like the original (guaranteed by the BT.709/HD gate in requestDecoded)
    // The picture is converted to BT.709 limited — a pure matrix change (no
    // gamma or gamut transform; which filter does it depends on the ffmpeg
    // release, see packedColourChain), and nothing at all when the source is
    // BT.709 already. It has to be BT.709: Chromium runs its own colour
    // transform on any other space while uploading the frame, and that
    // transform would also sweep over the bottom half and lift the alpha
    // matte (128 → 143). A matte is not colour and must arrive verbatim.
    `[c]format=yuv420p${colour ? ',' + colour : ''}[col];` +
    // the matte rides in the luma plane, mapped into the same limited range
    // the decoder will expand back. The range is mapped BEFORE the pixel
    // format: from ffmpeg 8 on, gray→yuv420p lands in limited range by
    // itself, and mapping after it compressed the matte twice — opaque 255
    // packed as 217 and clear 0 as 29, so every transparent fragment of an
    // export let ~8 % of the layer under it through and veiled its empty
    // parts (HelpFreedom/kadr#48). Round-trips exactly in this order on
    // either behaviour; scripts/check-packed-alpha.mjs runs it.
    '[a]alphaextract,scale=in_range=pc:out_range=tv,format=yuv420p[m];' +
    '[col][m]vstack=inputs=2[v]',
    '-map', '[v]', '-an',
    '-c:v', 'libx264', '-preset', 'veryfast', '-qp', '0', '-pix_fmt', 'yuv420p',
    // deliberately UNTAGGED: a tagged frame reaches WebGL through Chromium's
    // colour-managed upload, which rewrites mid-tones (it lifted the alpha
    // matte 128 → 143). Untagged frames are re-wrapped on the CPU by
    // Mp4FrameSource and upload verbatim — the picture is already BT.709.
    '-movflags', '+faststart',
    out
  ] : opts?.alpha ? [
    // alpha sources (ProRes 4444, HEVC-alpha…) must keep transparency:
    // near-lossless VP9+alpha WebM, decoded by the element-seek path
    '-y', '-v', 'error', '-progress', 'pipe:1',
    ...alphaInputArgs(opts.codec),
    '-i', src,
    '-map', '0:v:0', '-an',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '12', '-b:v', '0',
    '-cpu-used', '4', '-row-mt', '1',
    out
  ] : [
    '-y', '-v', 'error', '-progress', 'pipe:1',
    '-i', src,
    '-map', '0:v:0', '-an',
    // an HDR source is tone-mapped to SDR BT.709 on the way (electron/hdr.ts)
    ...(opts?.vfPre ? ['-vf', opts.vfPre] : []),
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '14', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    out
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    let buf = ''
    child.stdout.on('data', (c) => {
      buf += c
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        const m = line.match(/^out_time_us=(\d+)/)
        if (m && duration > 0 && onProgress) {
          onProgress(Math.min(1, Number(m[1]) / 1e6 / duration))
        }
      }
    })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`decode ffmpeg exited ${code}: ${err.slice(0, 500)}`))
    })
  })
}

/**
 * Reversed copy of a source range. ffmpeg's `reverse` filter buffers every
 * decoded frame in RAM, so video is reversed in bounded chunks (frame budget
 * scaled by resolution) that are then concatenated in reverse order; audio is
 * tiny and reversed in one pass. Audio-only sources produce a lossless wav.
 */
export async function makeReversed(
  src: string,
  start: number,
  dur: number,
  out: string,
  info: { kind: string; hasAudio: boolean; width: number; height: number; fps: number; hasAlpha?: boolean; codec?: string },
  tmpDir: string,
  onProgress?: (p: number) => void
): Promise<void> {
  const run = (args: string[]) =>
    execFileP(FFMPEG, ['-y', '-v', 'error', ...args], { maxBuffer: 4 * 1024 * 1024 })
  const range = ['-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', src]

  if (info.kind !== 'video') {
    await run([...range, '-vn', '-af', 'areverse', '-c:a', 'pcm_s16le', out])
    onProgress?.(1)
    return
  }

  await fsp.mkdir(tmpDir, { recursive: true })
  try {
    // ~500 MB of raw frames per chunk, at least half a second
    const fps = info.fps || 30
    const frameBytes = Math.max(1, info.width * info.height * 1.5)
    const chunkSec = Math.max(0.5, Math.min(6, Math.floor(500e6 / frameBytes) / fps))
    const n = Math.max(1, Math.ceil(dur / chunkSec - 1e-6))
    const chunks: string[] = []
    const alpha = !!info.hasAlpha
    const encode = alpha
      ? ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '12', '-b:v', '0', '-cpu-used', '4', '-row-mt', '1']
      : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p']
    const mux = ['-c', 'copy', ...(alpha ? [] : ['-movflags', '+faststart']), out]
    for (let i = 0; i < n; i++) {
      const cs = start + i * chunkSec
      const cd = Math.min(chunkSec, start + dur - cs)
      const file = join(tmpDir, `c${i}.${alpha ? 'webm' : 'mp4'}`)
      await run([
        '-ss', cs.toFixed(3), '-t', cd.toFixed(3), ...(alpha ? alphaInputArgs(info.codec) : []), '-i', src,
        '-vf', 'reverse', '-an', ...encode, file
      ])
      chunks.push(file)
      onProgress?.(((i + 1) / n) * 0.92) // the concat+audio tail is quick
    }
    const list = join(tmpDir, 'list.txt')
    await fsp.writeFile(list, chunks.reverse().map((f) => `file '${f}'`).join('\n'))
    if (info.hasAudio) {
      const ra = join(tmpDir, alpha ? 'a.opus' : 'a.m4a')
      await run([...range, '-vn', '-af', 'areverse', '-c:a', alpha ? 'libopus' : 'aac', '-b:a', '192k', ra])
      await run([
        '-f', 'concat', '-safe', '0', '-i', list, '-i', ra, ...mux
      ])
    } else {
      await run(['-f', 'concat', '-safe', '0', '-i', list, ...mux])
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* best effort */ })
  }
}

/** atempo only accepts 0.5..2 per instance — chain factors for wider speeds. */
/** ffmpeg's atempo only accepts 0.5-2.0 per instance, so anything outside
    that range becomes a chain. Shared with the TTS speed-up pass. */
/**
 * Как кодировать звук озвучки, по расширению файла.
 *
 * FLAC — БЕЗ ПОТЕРЬ, поэтому все свойства, на которых стоит перегенерация,
 * сохраняются: рез посемплово точен, `acrossfade` сшивает то же самое, а
 * повторные склейки не копят поколений. `-sample_fmt s16` обязателен — иначе
 * ffmpeg волен выбрать s32, и файл перестал бы быть побитовой копией того же
 * PCM (проверено: с s16 round-trip wav→flac→wav идентичен байт в байт).
 * Речь ужимается примерно в 2.4 раза (реальные 12 минут: 71.4 → 29.4 МБ) за
 * 0.6 с — против 142 МБ, которые тот же материал занимал стерео-PCM.
 * `.wav` остаётся для всего, что уже лежит у пользователя.
 */
export function audioCodecArgs(outPath: string): string[] {
  return /\.flac$/i.test(outPath)
    ? ['-c:a', 'flac', '-sample_fmt', 's16', '-compression_level', '5']
    : ['-c:a', 'pcm_s16le']
}

export function atempoChain(speed: number): string[] {
  const out: string[] = []
  // EXACTLY the clip's speed. A clamp to 0.25–8× used to sit here while a clip
  // goes 0.02–100×: the input is cut to duration × speed source seconds, so a
  // 20× clip's sound played 8× and ran 2.5 times past the clip's end, a 0.1×
  // one stopped early (HelpFreedom/kadr#41). The chain reaches any factor in
  // ×2 / ×0.5 steps; inside the old range nothing changes
  let s = speed > 0 && Number.isFinite(speed) ? speed : 1
  while (s > 2) {
    out.push('atempo=2')
    s /= 2
  }
  while (s < 0.5) {
    out.push('atempo=0.5')
    s /= 0.5
  }
  if (Math.abs(s - 1) > 1e-4) out.push(`atempo=${s.toFixed(5)}`)
  return out
}

function runCollect(bin: string, args: string[], maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let size = 0
    let err = ''
    child.stdout.on('data', (c: Buffer) => {
      size += c.length
      if (size > maxBytes) {
        child.kill('SIGKILL')
        reject(new Error('output too large'))
        return
      }
      chunks.push(c)
    })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks))
      else reject(new Error(`${bin} exited ${code}: ${err.slice(0, 500)}`))
    })
  })
}

/** Like runCollect but streams stdout to `onData` — no size cap (a minutes-long
    f32 PCM decode would blow the 64 MB limit in seconds). */
/**
 * Plain mean/peak level of a source range, dBFS.
 *
 * measureLoudness (EBU R128 integrated) needs a few seconds of material to
 * settle — on a 2-second phrase its answer wanders by dBs. For matching the
 * level of a short patch to the stretch it replaces, the crude mean is the
 * honest tool: what matters is the DIFFERENCE, measured the same way on both.
 */
export async function meanVolume(src: string, start: number, duration: number):
  Promise<{ mean: number; max: number }> {
  const args = ['-v', 'info', '-nostats', '-ss', start.toFixed(3), '-t', duration.toFixed(3),
    '-i', src, '-map', 'a:0', '-af', 'volumedetect', '-f', 'null', '-']
  const err = await new Promise<string>((resolve) => {
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let out = ''
    child.stderr.on('data', (c) => { out += c })
    child.on('close', () => resolve(out))
    child.on('error', () => resolve(''))
  })
  const num = (re: RegExp) => {
    const m = re.exec(err)
    return m ? parseFloat(m[1]) : -91
  }
  return { mean: num(/mean_volume:\s*(-?[\d.]+)/), max: num(/max_volume:\s*(-?[\d.]+)/) }
}

export function runStream(bin: string, args: string[], onData: (chunk: Buffer) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    child.stdout.on('data', onData)
    child.stderr.on('data', (c) => { err += c })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${bin} exited ${code}: ${err.slice(0, 500)}`))
    })
  })
}

// ---------------------------------------------------------------------------
// Final export pass: mix audio segments and mux with the rendered video.

/**
 * Direct ffmpeg video encode: the renderer streams raw RGBA frames (WebGL
 * readPixels, bottom-up — hence vflip) over stdin and libx264/libvpx does the
 * real rate control. Chromium's WebCodecs encoders ignore the requested
 * bitrate (OpenH264 saturates at ~0.7 Mbit/s on real 1080p footage — soft,
 * "мыльный" output); x264 at the preset bitrate matches desktop NLEs.
 */
export class RawVideoEncoder {
  private child: ChildProcess | null = null
  private closed: Promise<void> | null = null
  private err = ''

  start(opts: {
    width: number
    height: number
    outWidth?: number
    outHeight?: number
    fps: number
    codec: string // 'libx264' or an ffmpegVideo codec like 'libvpx-vp9'
    bitrate: number
    out: string
  }) {
    const child = spawn(FFMPEG, rawEncodeArgs(opts), { stdio: ['pipe', 'ignore', 'pipe'] })
    this.child = child
    child.stderr!.on('data', (c) => { this.err += c })
    this.closed = new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code) => {
        this.child = null
        if (code === 0) resolve()
        else reject(new Error(`raw encoder exited ${code}: ${this.err.slice(0, 800)}`))
      })
    })
    this.closed.catch(() => { /* surfaced via write/finish */ })
  }

  write(data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin
      if (!stdin || stdin.destroyed) {
        reject(new Error(`raw encoder gone: ${this.err.slice(0, 300)}`))
        return
      }
      if (stdin.write(data)) resolve()
      else stdin.once('drain', resolve)
    })
  }

  async finish(): Promise<void> {
    this.child?.stdin?.end()
    await this.closed
  }

  kill() {
    try { this.child?.kill('SIGKILL') } catch { /* gone */ }
  }
}

/**
 * How a segment's source is opened. atempo keeps its last window when its
 * input ends, so a sped-up or slowed segment came out SHORT of its place on
 * the timeline — 20 ms at 0.5×, 0.15 s at 0.1× (HelpFreedom/kadr#41). It gets
 * TEMPO_TAIL more source to flush with, and segmentChain cuts its output to
 * the exact sample count. A 1× segment is opened exactly as before.
 */
const TEMPO_TAIL = 0.25
function segmentInput(s: AudioSegment): string[] {
  const tempo = Math.abs((s.speed || 1) - 1) > 1e-4
  return ['-ss', String(s.inPoint), '-t', String(tempo ? s.duration + TEMPO_TAIL : s.duration), '-i', s.path]
}

/**
 * A piecewise-linear gain curve as one flat ffmpeg expression in `t` (a sum of
 * windowed pieces — no nesting, so no depth limit however many keyframes).
 * Evaluated once per 10 ms frame at the frame's MIDDLE: the points are shifted
 * by half a frame instead of writing `t+0.005` into every term.
 */
export function gainExpr(curve: { t: number; v: number }[]): string {
  const H = 0.005
  // a negative number goes in parentheses: `t--0.005` and `+-2` are left to
  // no parser's goodwill
  const n = (x: number) => {
    if (Math.abs(x) < 5e-10) return '0'
    const v = x.toFixed(9).replace(/\.?0+$/, '')
    return x < 0 ? `(${v})` : v
  }
  const p = curve.map((c) => ({ t: c.t - H, v: c.v }))
  const terms = [`lt(t,${n(p[0].t)})*${n(p[0].v)}`]
  for (let i = 0; i + 1 < p.length; i++) {
    const a = p[i], b = p[i + 1]
    if (b.t - a.t < 1e-9) continue // a step: the next piece starts at the new value
    const slope = (b.v - a.v) / (b.t - a.t)
    terms.push(`gte(t,${n(a.t)})*lt(t,${n(b.t)})*(${n(a.v)}+${n(slope)}*(t-${n(a.t)}))`)
  }
  terms.push(`gte(t,${n(p[p.length - 1].t)})*${n(p[p.length - 1].v)}`)
  return terms.join('+')
}

/** per-segment filter chain shared by the single-graph mix and the premix */
function segmentChain(s: AudioSegment): string[] {
  const speed = s.speed || 1
  const outDur = s.duration / speed // timeline-domain length after atempo
  const curve = s.gainCurve?.length ? s.gainCurve : null
  // afade accepts sample indices in the stream time base. Temporarily
  // restore the original clip clock so a range or a loop does not restart
  // the envelope. Shift both windows together if the tail starts before 0.
  const fades: string[] = []
  if (s.fadeIn > 0.001 || s.fadeOut > 0.001) {
    const frames = (t: number) => Math.round(t * MIX_RATE)
    const tail = frames(s.clipDuration ?? outDur) - frames(s.fadeOut)
    const shift = Math.max(0, -tail)
    fades.push(`asettb=1/${MIX_RATE}`, `asetpts=N+${frames(s.clipOffset ?? 0) + shift}`)
    if (s.fadeIn > 0.001) fades.push(`afade=t=in:ss=${shift}:ns=${frames(s.fadeIn)}`)
    if (s.fadeOut > 0.001) fades.push(`afade=t=out:ss=${tail + shift}:ns=${frames(s.fadeOut)}`)
    fades.push('asetpts=N')
  }
  return [
    'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo',
    // a plain gain: one scalar, exactly as always
    ...(curve ? [] : [`volume=${s.gain.toFixed(4)}`]),
    ...(Math.abs(speed - 1) > 1e-4
      ? [...atempoChain(speed), `atrim=end_sample=${Math.round(outDur * MIX_RATE)}`]
      : []),
    // keyframed gain: in the TIMELINE domain (after atempo), in 10 ms frames
    // timed from the segment's first sample — finer than the preview, which
    // sets the gain once per drawn frame
    ...(curve ? ['asetnsamples=n=480:p=0', 'asetpts=N/SR/TB', `volume='${gainExpr(curve)}':eval=frame`] : []),
    ...fades
  ]
}

/** above this many segments the mix leaves the ffmpeg filter graph (see premixSegments) */
export const PREMIX_THRESHOLD = 64
const MIX_RATE = 48000
const MIX_CH = 2

/**
 * Sum many AudioSegments into one float WAV. One ffmpeg filter graph with N
 * padded inputs + amix is fine for a few dozen clips, but its scheduler cost
 * grows ~quadratically with the input count: a timeline with ~1000 SFX clips
 * mixed at a quarter of realtime (80 min for a 19-min video) — and its argv
 * did not even fit (E2BIG). Here every segment is decoded on its own (same
 * per-segment chain: volume, atempo, fades) to f32 PCM and added into a
 * buffer at its timeline offset, which is linear in the total clip length.
 * amix scaled each input by 1/N and `volume=N` undid it, so plain summing
 * gives the same levels.
 */
export async function premixSegments(
  segs: AudioSegment[],
  duration: number,
  outPath: string,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const totalFrames = Math.ceil(duration * MIX_RATE)
  const mix = new Float32Array(totalFrames * MIX_CH)
  const PAR = 4
  let next = 0
  let done = 0
  const worker = async () => {
    while (next < segs.length) {
      if (signal?.aborted) throw new Error('cancelled')
      const s = segs[next++]
      const offset = Math.round(s.start * MIX_RATE) * MIX_CH
      const room = mix.length - offset
      if (room <= 0) { done++; continue }
      const args = [
        '-v', 'error', '-nostdin', ...segmentInput(s),
        '-af', segmentChain(s).join(','), '-f', 'f32le', '-ac', String(MIX_CH), '-ar', String(MIX_RATE), 'pipe:1'
      ]
      await new Promise<void>((resolve, reject) => {
        const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'], signal })
        let err = ''
        let pos = offset
        let carry: Buffer | null = null // f32le sample split across chunks
        child.stdout!.on('data', (c: Buffer) => {
          if (carry) { c = Buffer.concat([carry, c]); carry = null }
          const usable = c.length - (c.length % 4)
          if (usable < c.length) carry = c.subarray(usable)
          const n = Math.min(usable / 4, mix.length - pos)
          for (let i = 0; i < n; i++) mix[pos + i] += c.readFloatLE(i * 4)
          pos += n
        })
        child.stderr!.on('data', (c) => { err += c })
        child.on('error', reject)
        child.on('close', (code) => {
          if (code === 0) resolve()
          else reject(new Error(`premix ${basename(s.path)} @${s.start.toFixed(2)}s: ffmpeg exited ${code}: ${err.slice(0, 300)}`))
        })
      })
      onProgress?.(++done, segs.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PAR, segs.length) }, worker))
  if (signal?.aborted) throw new Error('cancelled')

  // WAVE_FORMAT_IEEE_FLOAT (3) — ffmpeg reads it back as pcm_f32le
  const dataBytes = mix.length * 4
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + dataBytes, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(3, 20)
  header.writeUInt16LE(MIX_CH, 22); header.writeUInt32LE(MIX_RATE, 24)
  header.writeUInt32LE(MIX_RATE * MIX_CH * 4, 28); header.writeUInt16LE(MIX_CH * 4, 32); header.writeUInt16LE(32, 34)
  header.write('data', 36); header.writeUInt32LE(dataBytes, 40)
  const fh = await fsp.open(outPath, 'w')
  try {
    await fh.writeFile(header)
    await fh.writeFile(Buffer.from(mix.buffer, mix.byteOffset, dataBytes))
  } finally {
    await fh.close()
  }
}

/** Compare native file identities too: different names can still refer to
 * the same recording. Skip inaccessible unused sources from old projects. */
export async function checkExportPath(outputPath: string, sources: string[]): Promise<void> {
  const target = resolve(outputPath)
  const paths = new Set(sources.filter(Boolean).map((p) => resolve(p)))
  const conflict = () => new Error(`Нельзя записать экспорт поверх исходника — ${outputPath}`)
  if (paths.has(target)) throw conflict()
  const out = await fsp.stat(target, { bigint: true }).catch((e) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
  if (!out) return
  if (!out.isFile()) throw new Error(`Нужен путь к файлу экспорта — ${outputPath}`)
  for (const p of paths) {
    const src = await fsp.stat(p, { bigint: true }).catch(() => null)
    if (src && src.dev === out.dev && src.ino === out.ino) throw conflict()
  }
}

export class ExportMuxer {
  private child: ChildProcess | null = null
  private stop = new AbortController()

  cancel() {
    this.stop.abort()
    this.child?.kill('SIGKILL')
  }

  /** Always mux beside the destination. The previous export stays intact
   * until FFmpeg has closed the new file and its streams have been checked. */
  async run(job: ExportJob, videoTemp: string, onProgress: (p: ExportProgress) => void): Promise<void> {
    if (job.preset.audioOnly && !job.audioSegments.length) throw new Error('В выбранном диапазоне нет звука')
    const output = job.outputPath
    const paths = [...(job.sourcePaths ?? []), ...job.audioSegments.map((s) => s.path), videoTemp]
    await checkExportPath(output, paths)
    const id = randomUUID()
    const part = join(dirname(output), `.kadr-mux-${id}${extname(output)}`)
    const temps = [part]
    try {
      if (this.stop.signal.aborted) throw new Error('cancelled')
      await this.encode({ ...job, outputPath: part }, videoTemp, onProgress, temps, id)
      if (job.master !== false) {
        const { stdout } = await execFileP(FFPROBE, [
          '-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', part
        ], { signal: this.stop.signal })
        const streams = stdout.trim().split(/\s+/)
        if ((!job.preset.audioOnly && !streams.includes('video')) ||
            (job.audioSegments.length && !streams.includes('audio'))) {
          throw new Error('Не удалось проверить потоки готового файла')
        }
      }
      if (this.stop.signal.aborted) throw new Error('cancelled')
      await fsp.rename(part, output)
    } catch (err) {
      this.stop.abort()
      if ((err as Error)?.name === 'AbortError') throw new Error('cancelled')
      throw err
    } finally {
      await Promise.all(temps.map((p) => fsp.unlink(p).catch(() => { /* absent or committed */ })))
    }
  }

  private async encode(job: ExportJob, videoTemp: string, onProgress: (p: ExportProgress) => void,
    temps: string[], id: string): Promise<void> {
    const args: string[] = ['-y', '-v', 'error', '-progress', 'pipe:1']
    // Linux caps a single argv string at 128 KB (MAX_ARG_STRLEN): a timeline
    // with ~1000 SFX clips builds a filter graph past that and spawn() fails
    // with E2BIG. The graph goes through a script file instead of argv.
    let segs = job.audioSegments
    const hasVideo = !job.preset.audioOnly

    // big timelines: sum the clips ourselves, then mux that one stream
    let premix: string | null = null
    if (segs.length > PREMIX_THRESHOLD) {
      premix = join(tmpdir(), `kadr-premix-${id}.wav`)
      temps.push(premix)
      await premixSegments(segs, job.duration, premix,
        (done, total) => onProgress({ phase: 'mux', progress: 0.5 * (done / total) }),
        this.stop.signal)
      segs = [{ path: premix, inPoint: 0, duration: job.duration, start: 0, gain: 1, speed: 1, fadeIn: 0, fadeOut: 0 }]
    }
    const muxBase = premix ? 0.5 : 0 // mux progress after a premix continues from its half
    if (hasVideo) args.push('-i', videoTemp)
    for (const s of segs) {
      args.push(...segmentInput(s))
    }

    const filters: string[] = []
    if (segs.length > 0) {
      const labels: string[] = []
      // A clip is placed by putting exactly round(start × 48000) samples of
      // silence in front of it, joined with concat — not with adelay. On
      // recent ffmpeg (9.0.2 measured, 8.1 reported in HelpFreedom/kadr#47)
      // adelay lost its delay: ALWAYS for a clip run through atempo (a sped-up
      // clip from 12.5 s played at 0:00), and now and then for a plain one,
      // with the same command. concat emits its inputs in order by
      // construction, and the prefix is sample-exact where adelay rounded to
      // 1 ms. scripts/check-audio-placement.mjs runs the real graph.
      const pad = `apad,atrim=end_sample=${Math.round(job.duration * MIX_RATE)}`
      segs.forEach((s, i) => {
        const idx = i + (hasVideo ? 1 : 0)
        const lead = Math.round(s.start * MIX_RATE)
        const clip = `[${idx}:a]${segmentChain(s).join(',')}`
        if (lead <= 0) {
          filters.push(`${clip},${pad}[a${i}]`)
        } else {
          filters.push(`${clip}[s${i}]`)
          filters.push(`anullsrc=r=${MIX_RATE}:cl=stereo,atrim=end_sample=${lead},` +
            `aformat=sample_fmts=fltp:sample_rates=${MIX_RATE}:channel_layouts=stereo[z${i}]`)
          filters.push(`[z${i}][s${i}]concat=n=2:v=0:a=1,${pad}[a${i}]`)
        }
        labels.push(`[a${i}]`)
      })
      // the master stage: a transparent-below-the-limit peak limiter on real
      // exports (shared/audioMaster.ts) — a plain sum of a loud master and a
      // few hits used to reach the encoder at +10 dBFS and be hard-clipped.
      // Analysis mixdowns (job.master === false) stay untouched.
      const master = job.master === false ? [] : masterLimiterChain()
      const tail = master.length ? ',' + master.join(',') : ''
      if (segs.length === 1) {
        filters.push(`${labels[0]}anull${tail}[aout]`)
      } else {
        // every padded stream is active for the whole duration, so amix scales
        // each by 1/N; volume=N restores the original levels
        filters.push(
          `${labels.join('')}amix=inputs=${segs.length}:dropout_transition=0,volume=${segs.length}${tail}[aout]`
        )
      }
      const filterScript = join(tmpdir(), `kadr-filter-${id}.txt`)
      temps.push(filterScript)
      await fsp.writeFile(filterScript, filters.join(';\n'))
      args.push(await filterFileFlagOfFfmpeg(), filterScript)
    }

    if (hasVideo) {
      args.push('-map', '0:v')
      if (job.preset.ffmpegVideo === 'copy') {
        args.push('-c:v', 'copy')
      } else {
        args.push('-c:v', job.preset.ffmpegVideo, '-b:v', String(job.preset.videoBitrate))
        if (job.preset.ffmpegVideo === 'libvpx-vp9') args.push('-row-mt', '1', '-cpu-used', '4')
      }
    }
    if (segs.length > 0) {
      args.push('-map', '[aout]', '-c:a', job.preset.audioCodec, '-b:a', job.preset.audioBitrate)
    } else if (hasVideo) {
      args.push('-an')
    }
    args.push('-t', String(job.duration), job.outputPath)
    if (this.stop.signal.aborted) throw new Error('cancelled')

    return new Promise((resolve, reject) => {
      const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      this.child = child
      let err = ''
      let buf = ''
      child.stdout!.on('data', (c) => {
        buf += c
        const lines = buf.split('\n')
        buf = lines.pop() || ''
        for (const line of lines) {
          const m = line.match(/^out_time_us=(\d+)/)
          if (m) {
            const t = Number(m[1]) / 1e6
            onProgress({ phase: 'mux', progress: muxBase + (1 - muxBase) * Math.min(1, t / job.duration) })
          }
        }
      })
      child.stderr!.on('data', (c) => { err += c })
      child.on('error', reject)
      child.on('close', (code) => {
        this.child = null
        if (this.stop.signal.aborted) reject(new Error('cancelled'))
        else if (code === 0) resolve()
        else reject(new Error(`ffmpeg exited ${code}: ${err.slice(0, 800)}`))
      })
    })
  }
}

/**
 * Mix timeline AudioSegments into a pcm_s16le wav — the same segment graph as
 * exports, so what you hear is what gets analysed. Shared by transcription and
 * the loudness-envelope IPC. `onMuxer` hands the muxer out for cancellation.
 */
export async function mixdownWav(
  segments: AudioSegment[],
  duration: number,
  outPath: string,
  onMuxer?: (m: ExportMuxer) => void
): Promise<void> {
  const muxer = new ExportMuxer()
  onMuxer?.(muxer)
  await muxer.run(
    {
      projectName: 'mixdown',
      preset: {
        id: 'wav', name: 'wav', container: 'mp4', codec: '', ffmpegVideo: '',
        width: 0, height: 0, fps: 0, videoBitrate: 0,
        audioCodec: 'pcm_s16le', audioBitrate: '256k', audioOnly: true
      },
      outputPath: outPath,
      width: 0, height: 0, fps: 0,
      duration,
      audioSegments: segments,
      // analysis (beats, transcription, the wave) wants the mix as it is
      master: false
    },
    '',
    () => { /* mixing is fast; callers report their own progress */ }
  )
}

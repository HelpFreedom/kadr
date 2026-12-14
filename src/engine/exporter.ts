// Offline export: frame-accurate WYSIWYG render of the project through the
// same compositor as the preview, hardware-encoded via WebCodecs, muxed to a
// temp MP4 by mp4-muxer; the main process then mixes audio with ffmpeg and
// muxes/transcodes into the final file.
import { Muxer, StreamTarget } from 'mp4-muxer'
import type {
  ExportPreset, ExportProgress, Project, MediaAsset, Clip
} from '@shared/types'
import { uid } from '@/state/store'
import { Compositor } from '@/gl/compositor'
import {
  MediaPool, drawFrame, frameSignature, videoLayersAt, clipSourceTime,
  type BlendFrame
} from './player'
import { Mp4FrameSource } from './demux'
import { chromiumCanDecode } from './codecs'
import { collectRangeAudio } from './audioSegments'
import { sourceTimeAt } from '@shared/clipTime'
import { activity } from './autosave'
import { projectDuration } from '@/state/store'
import { logInfo, logWarn } from './log'
import { flushParamSaves } from './fragmentParams'
import { refreshStaleBakes } from './audioReact'

export interface ExportHandle {
  cancel(): void
  done: Promise<void>
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface TimeRange {
  start: number
  end: number
}

function avcCodecString(width: number, height: number, fps: number): string {
  const mbPerSec = Math.ceil(width / 16) * Math.ceil(height / 16) * fps
  // levels: 4.0 covers 1080p30, 5.1 covers 4K30, 5.2 covers 4K60
  const level = mbPerSec > 983040 ? 0x34 : mbPerSec > 245760 ? 0x33 : 0x28
  return `avc1.6400${level.toString(16).padStart(2, '0')}`
}

export interface ExportOptions {
  /** AE-style shutter blur: average sub-frame composites per output frame */
  motionBlur?: boolean
  /** mix neighbouring source frames when the source fps can't fill the
      project fps (25→60, slow motion) — smooths content cadence */
  frameBlending?: boolean
  /** 'x264' (default) streams raw frames to ffmpeg — real rate control,
      desktop-NLE quality; 'webcodecs' keeps the old in-browser encoder
      (faster, but Chromium's OpenH264 ignores the preset bitrate) */
  encoder?: 'x264' | 'webcodecs'
}

export function startExport(
  project: Project,
  preset: ExportPreset,
  outputPath: string,
  onProgress: (p: ExportProgress) => void,
  range?: TimeRange | null,
  opts?: ExportOptions
): ExportHandle {
  let cancelled = false
  let active = false
  let begun = false
  const controller = new AbortController()
  const signal = controller.signal
  const done = run()
  return {
    cancel: () => {
      if (!active || cancelled) return
      cancelled = true
      controller.abort()
      if (begun) void window.kadr.exportCancel().catch(() => { /* already closed */ })
      // a fragment render runs in main and knows nothing of this flag: without
      // this the render (and remotion's ffmpeg under it) went on for minutes
      // after «Отмена»
      void window.kadr.fragmentCancelRender?.()
    },
    done
  }

  async function run(): Promise<void> {
    if (activity.switching) {
      throw new Error('Дождитесь завершения открытия проекта или переноса исходников и повторите экспорт.')
    }
    // ONE export at a time. The raw encoder in the preload is a single global
    // ffmpeg, and main's export state and the fragment render queue are shared
    // too: a second export started while one ran (a script's and the dialog's,
    // 2026-09-26) wrote its frames into the other's encoder — both failed at
    // the very end («write after end» / «write ECANCELED»), and until then the
    // second one sat on the first one's fragment renders looking frozen.
    if (activity.exporting) {
      throw new Error('уже идёт другой экспорт — дождитесь его или отмените')
    }
    activity.exporting = active = true
    // Revalidate paths once per export. A cached file may have been removed
    // or the original replaced during the previous session.
    alphaPacks.clear()
    undecodable.clear()
    traits.clear()
    try {
      await runInner()
    } catch (err) {
      if (!signal.aborted) controller.abort()
      if (begun) await window.kadr.exportCancel().catch(() => { /* already closed */ })
      if (cancelled) throw new Error('cancelled')
      throw err
    } finally {
      active = false
      activity.exporting = false
    }
  }

  // main's audio mix + mux. A failure there must fail `done` (kadr#27); an
  // older main answered nothing at all, which still means success
  async function finishMux(): Promise<void> {
    if (cancelled) throw new Error('cancelled')
    const r = await window.kadr.exportVideoDone()
    begun = false
    if (r && r.ok === false) throw new Error(r.cancelled ? 'cancelled' : r.error)
  }

  async function runInner(): Promise<void> {
    const width = preset.width === 'project' ? project.width : preset.width
    const height = preset.height === 'project' ? project.height : preset.height
    const fps = preset.fps === 'project' ? project.fps : preset.fps
    const span: TimeRange = range ?? { start: 0, end: projectDuration(project) }
    const duration = span.end - span.start
    if (!Number.isFinite(duration) || span.start < 0 || duration <= 0) throw new Error('empty project')
    project = await materializeFragments(project, span, !!preset.audioOnly, onProgress, () => cancelled)
    if (cancelled) throw new Error('cancelled')
    const audioSegments = collectRangeAudio(project, span.start, span.end)
    if (preset.audioOnly && !audioSegments.length) throw new Error('В выбранном диапазоне нет звука')

    await window.kadr.exportBegin({
      projectName: project.name,
      preset,
      outputPath,
      width,
      height,
      fps,
      duration,
      audioSegments,
      sourcePaths: [
        ...project.assets.map(a => a.path),
        ...(project.texts ?? []).map(doc => doc.path)
      ]
    })
    begun = true
    if (cancelled) throw new Error('cancelled')

    if (preset.audioOnly) {
      await finishMux()
      return
    }

    // drawFrame composites in PROJECT space (layer transforms, masks and
    // effects are all in project pixels — it forces comp.setSize to project
    // dims on every call). Frames are therefore rendered at project size and
    // scaled to the preset size at the encoder: ffmpeg -vf scale (raw path)
    // or a 2D fit blit (webcodecs path). Reading preset-sized buffers out of
    // a project-sized framebuffer was GL_INVALID_OPERATION → black exports.
    const rw = project.width
    const rh = project.height
    const canvas = document.createElement('canvas')
    canvas.width = rw
    canvas.height = rh
    const comp = new Compositor(canvas)
    comp.setSize(rw, rh)
    const pool = new MediaPool()
    // clip end times for the passed-clip cleanup below (the project is
    // frozen during an export, so this map never goes stale)
    const clipEnds = new Map<string, number>()
    for (const tr of project.tracks) {
      for (const c of tr.clips) clipEnds.set(c.id, c.start + c.duration)
    }
    // 180° shutter: sub-samples cover half the frame interval around t
    const blurSamples = opts?.motionBlur ? 8 : 1
    // fast path: sequential WebCodecs decode per clip; null = element seeks
    const sources = new Map<string, Mp4FrameSource | null>()
    const frames = new Map<string, VideoFrame>()
    // clips whose decoded frames carry colour over an alpha matte (2× tall)
    const packedClips = new Set<string>()
    const blends = opts?.frameBlending === false ? undefined : new Map<string, BlendFrame>()

    // default: stream raw frames to ffmpeg/libx264 in main — Chromium's
    // WebCodecs encoders ignore the preset bitrate and produce soft output.
    // The IPC transfer is pipelined: invoke() serializes the buffer
    // synchronously, so the loop keeps decoding/drawing the next frames
    // while up to RAW_AHEAD transfers are still in flight (ffmpeg encodes
    // in its own process in parallel anyway).
    const useRaw = opts?.encoder !== 'webcodecs'
    let rawBuf: Uint8Array<ArrayBuffer> | null = null
    const RAW_AHEAD = 3
    const rawInFlight: Promise<void>[] = []
    // frames travel over a local binary WebSocket when main offers one:
    // ws.send() costs a plain memcpy, while an 8 MB IPC invoke burns ~20 ms
    // of renderer main-thread on Electron's structured-clone serialization
    let rawWs: WebSocket | null = null

    let writeChain: Promise<void> = Promise.resolve()
    let muxer: Muxer<StreamTarget> | null = null
    let encoder: VideoEncoder | null = null
    let encodeError: Error | null = null
    // best transport: preload spawns ffmpeg inside this process; with
    // contextIsolation off the frame buffers pass by reference (no copies).
    // Double buffer: fill one while ffmpeg still owns the other. Falls back
    // to main-side WS, then IPC.
    // TWO is the measured optimum, not a placeholder. A buffer may only be
    // refilled once its write has actually reached the pipe (see
    // preload.rawEncodeFrame), so the ring depth is how far the loop may run
    // ahead of ffmpeg, and the loop does spend ~4 ms per frame waiting on it.
    // Deepening the ring does NOT recover that: the pipe is drained by libuv
    // on this very thread, so extra buffers add no concurrency, only working
    // set. Measured on a 1080p60 project, three alternating rounds each:
    //   2 slots → 50.5 fps (read 14.3, encode 4.2)
    //   3 slots → 45.7 fps (read 14.4, encode 6.2)
    //   4 slots → 45.3 fps (read 12.8, encode 8.1)
    // Pixels were identical at every depth; only the pacing changed.
    let rawDirect: string | null = null
    let handedOver = false // main has the direct encoder's file (exportUseVideo)
    const stopEncoding = () => {
      if (rawDirect && !handedOver) window.kadr.rawEncodeKill()
      try { encoder?.close() } catch { /* already closed */ }
      try { rawWs?.close() } catch { /* already closed */ }
    }
    signal.addEventListener('abort', stopEncoding, { once: true })
    const slots: Uint8Array[] = []
    const slotPending: (Promise<void> | null)[] = [null, null]
    // Encoder setup may fail before the first frame. Keep it inside the
    // disposal scope as well, including the WebCodecs configuration.
    let fit: { c: HTMLCanvasElement; g: CanvasRenderingContext2D
               dx: number; dy: number; dw: number; dh: number } | null = null
    try {
      if (useRaw) {
        const codec = preset.ffmpegVideo === 'copy' ? 'libx264' : preset.ffmpegVideo
        try {
          rawDirect = await window.kadr.rawEncodeStart({
            width: rw, height: rh, outWidth: width, outHeight: height,
            fps, codec, bitrate: preset.videoBitrate, outputPath
          })
        } catch (err) {
          logWarn('экспорт', 'прямой кодировщик недоступен, работаю запасным путём', err)
          rawDirect = null
        }
        if (cancelled) throw new Error('cancelled')
        if (rawDirect) {
          for (let s = 0; s < 2; s++) slots.push(new Uint8Array(rw * rh * 4))
        } else {
          rawBuf = new Uint8Array(rw * rh * 4)
          const wsPort = await window.kadr.exportRawBegin(rw, rh, fps, width, height)
          if (wsPort > 0) {
            rawWs = await new Promise<WebSocket | null>((res) => {
              const s = new WebSocket(`ws://127.0.0.1:${wsPort}`)
              s.binaryType = 'arraybuffer'
              s.onopen = () => res(s)
              s.onerror = () => res(null) // IPC fallback
            })
          }
        }
        console.info(`[kadr] export encoder: ffmpeg x264 (${rawDirect ? 'direct' : rawWs ? 'ws' : 'ipc'} pipe)`)
      } else {
        muxer = new Muxer({
          target: new StreamTarget({
            onData: (data, position) => {
              const copy = data.slice().buffer
              writeChain = writeChain.then(() => window.kadr.exportVideoChunk(copy, position))
              writeChain.catch(() => { /* propagated after finalize */ })
            },
            chunked: true
          }),
          video: { codec: 'avc', width, height },
          fastStart: false,
          firstTimestampBehavior: 'offset'
        })
        encoder = new VideoEncoder({
          output: (chunk, meta) => muxer!.addVideoChunk(chunk, meta),
          error: (e) => { encodeError = e }
        })
        const baseConfig: VideoEncoderConfig = {
          codec: avcCodecString(width, height, fps),
          width,
          height,
          bitrate: preset.videoBitrate,
          framerate: fps,
          latencyMode: 'quality'
        }
        // prefer the GPU encoder (VAAPI) and fall back to software when missing
        let config: VideoEncoderConfig = { ...baseConfig, hardwareAcceleration: 'prefer-hardware' }
        const hw = await VideoEncoder.isConfigSupported(config).catch(() => null)
        if (!hw?.supported) config = { ...baseConfig, hardwareAcceleration: 'no-preference' }
        console.info(`[kadr] export encoder: webcodecs ${hw?.supported ? 'hardware' : 'software'}`)
        encoder.configure(config)
      }

      // webcodecs path renders into the muxed stream directly ('copy' presets
      // never re-encode), so its frames must already be preset-sized: blit the
      // project-sized canvas into a centered fit rectangle when sizes differ
      if (!useRaw && (width !== rw || height !== rh)) {
        const c = document.createElement('canvas')
        c.width = width
        c.height = height
        const s = Math.min(width / rw, height / rh)
        const dw = Math.round(rw * s)
        const dh = Math.round(rh * s)
        fit = { c, g: c.getContext('2d')!,
                dx: Math.floor((width - dw) / 2), dy: Math.floor((height - dh) / 2), dw, dh }
      }

      // stage timing accumulators — one summary line at export end shows where
      // the milliseconds go (decode / draw / readback / encode backpressure)
      const stat = { prepare: 0, draw: 0, read: 0, encode: 0, gc: 0 }
      let mark = 0
      const lap = (key: keyof typeof stat) => {
        const now = performance.now()
        stat[key] += now - mark
        mark = now
      }
      const totalFrames = Math.max(1, Math.round(duration * fps))
      for (let k = 0; k < totalFrames; k++) {
        if (cancelled) throw new Error('cancelled')
        if (encodeError) throw encodeError
        // a lost context makes every GL call a no-op — readPixels then leaves
        // its buffer untouched and the run would finish "successfully" as a
        // black file. Fail loudly instead.
        if (comp.contextLost()) throw new Error(`GPU context lost at frame ${k} — restart Kadr and export again`)
        // sample mid-frame to avoid cut-boundary ambiguity
        const t = span.start + (k + 0.5) / fps
        mark = performance.now()
        await prepareFrame(project, t, pool, fps, sources, frames, blends, packedClips)
        if (cancelled) throw new Error('cancelled')
        lap('prepare')
        if (blurSamples > 1) {
          const sub = (s: number) => t + ((s + 0.5) / blurSamples - 0.5) * (0.5 / fps)
          // A 180° shutter only shows up when something MOVES within it. If
          // the composition is identical at every sub-sample time (no
          // keyframes, fades, transitions or glow clocks running — most of a
          // finished edit), the 8 sub-composites are pixel-identical and
          // their mean is the single composite: draw it once. Exact, not an
          // approximation — and the accumulator path is kept so the result
          // goes through the very same blit as before.
          const noCollapse = (globalThis as { KADR_FORCE_FULL_SHUTTER?: boolean }).KADR_FORCE_FULL_SHUTTER
          let same = noCollapse ? null : frameSignature(project, t, pool, frames, blends, packedClips)
          for (let s = 0; s < blurSamples && same !== null; s++) {
            if (frameSignature(project, sub(s), pool, frames, blends, packedClips) !== same) same = null
          }
          comp.setRenderTarget(true)
          if (same !== null) {
            drawFrame(comp, project, t, pool, frames, blends, packedClips)
            comp.accumBlit(1)
          } else {
            comp.holdSources(true) // the decoded frames don't change per sub-sample
            for (let s = 0; s < blurSamples; s++) {
              // transforms/masks/track motion move between sub-samples;
              // the decoded video frames stay those of the frame center
              drawFrame(comp, project, sub(s), pool, frames, blends, packedClips)
              comp.accumBlit(1 / (s + 1))
            }
            comp.holdSources(false)
          }
          comp.setRenderTarget(false)
        } else {
          drawFrame(comp, project, t, pool, frames, blends, packedClips)
        }
        lap('draw')
        if (useRaw) {
          if (rawDirect) {
            // pipelined readback: queue frame k into its PBO (no GPU sync),
            // then retrieve frame k−1 — the GPU had a whole frame to finish
            // it, so getBufferSubData barely blocks. Frames still reach
            // ffmpeg strictly in order, one frame later.
            comp.startRead(k & 1)
            if (k > 0) {
              const s = (k - 1) & 1
              if (slotPending[s]) await slotPending[s] // ffmpeg still owns this one
              lap('encode')
              comp.finishRead(s, slots[s])
              // Debug hook: `globalThis.KADR_FRAME_HASH = []` before an
              // export collects a hash per rendered frame, so a change can be
              // proven to leave the picture bit-identical (see e2e32).
              const hashes = (globalThis as { KADR_FRAME_HASH?: number[] }).KADR_FRAME_HASH
              if (hashes) {
                const b = slots[s]
                let h = 2166136261
                for (let i = 0; i < b.length; i += 997) h = Math.imul(h ^ b[i], 16777619)
                hashes.push(h >>> 0)
              }
              lap('read')
              slotPending[s] = window.kadr.rawEncodeFrame(slots[s])
              slotPending[s]!.catch(() => { /* propagated on reuse or drain */ })
            }
          } else if (rawWs) {
            comp.readPixels(rawBuf!)
            rawWs.send(rawBuf!) // copies synchronously — the buffer is reusable
            while (!cancelled && rawWs.readyState === WebSocket.OPEN && rawWs.bufferedAmount > 64_000_000) await sleep(2)
            if (rawWs.readyState !== WebSocket.OPEN) throw new Error('raw frame socket died')
          } else {
            comp.readPixels(rawBuf!)
            const write = window.kadr.exportRawFrame(rawBuf!.buffer)
            write.catch(() => { /* propagated on reuse or drain */ })
            rawInFlight.push(write)
            if (rawInFlight.length >= RAW_AHEAD) await rawInFlight.shift()
          }
        } else {
          if (fit) {
            fit.g.fillStyle = '#000'
            fit.g.fillRect(0, 0, width, height)
            fit.g.drawImage(canvas, fit.dx, fit.dy, fit.dw, fit.dh)
          }
          const frame = new VideoFrame(fit ? fit.c : canvas, {
            timestamp: Math.round((k * 1e6) / fps),
            duration: Math.round(1e6 / fps)
          })
          try {
            encoder!.encode(frame, { keyFrame: k % (Math.round(fps) * 2) === 0 })
          } finally { frame.close() }
          while (!cancelled && !encodeError && encoder!.encodeQueueSize > 8) await sleep(4)
        }
        if (k % 5 === 0 || k === totalFrames - 1) {
          onProgress({ phase: 'video', progress: (k + 1) / totalFrames })
        }
        mark = performance.now()
        if (k % 30 === 29) {
          // release decoders and media elements of clips the export has fully
          // passed: every source held its decoded frames until the very end,
          // so memory grew with total clip COUNT — a 391-clip project reached
          // ~7 GB and the kernel OOM killer took the renderer down at 99%.
          // The 1 s margin covers motion-blur sub-samples and overlap
          // transitions; a deleted entry would simply re-open on demand.
          const horizon = t - 1
          for (const [clipId, src] of sources) {
            const end = clipEnds.get(clipId)
            if (end !== undefined && end < horizon) {
              src?.close()
              sources.delete(clipId)
              packedClips.delete(clipId) // a re-open decides its own layout
            }
          }
          pool.releasePassed(clipEnds, horizon)
          comp.collect() // drop GPU textures idle for 300+ frames
          lap('gc')
        }
      }
      if (cancelled) throw new Error('cancelled')
      console.info('[kadr] export stage ms/frame:', JSON.stringify(Object.fromEntries(
        Object.entries(stat).map(([k2, v]) => [k2, Math.round((v / totalFrames) * 100) / 100])
      )))
      if (useRaw) {
        if (rawDirect) {
          // flush the last frame still sitting in its PBO
          const s = (totalFrames - 1) & 1
          if (slotPending[s]) await slotPending[s]
          comp.finishRead(s, slots[s])
          slotPending[s] = window.kadr.rawEncodeFrame(slots[s])
          await Promise.all(slotPending)
          await window.kadr.rawEncodeEnd()
          await window.kadr.exportUseVideo(rawDirect)
          handedOver = true
        } else {
          if (rawWs) {
            // TCP delivers in order: once our close handshake completes, main
            // has every frame — only then may raw-end flush the encoder
            while (!cancelled && rawWs.readyState === WebSocket.OPEN && rawWs.bufferedAmount > 0) await sleep(5)
            if (cancelled) throw new Error('cancelled')
            if (rawWs.readyState !== WebSocket.OPEN) throw new Error('raw frame socket died')
            await new Promise<void>((res) => {
              rawWs!.onclose = () => res()
              rawWs!.close()
            })
          }
          await Promise.all(rawInFlight)
          await window.kadr.exportRawEnd()
        }
      } else {
        await encoder!.flush()
        muxer!.finalize()
        await writeChain
      }
      // the per-frame guard above cannot see a loss during the LAST frame
      if (comp.contextLost()) throw new Error('GPU context lost while rendering the final frame — restart Kadr and export again')
      // hand off to ffmpeg in the main process (audio mix + mux);
      // further progress arrives via onExportProgress events
      await finishMux()
    } catch (err) {
      // before main took the stream over, a partial file is nobody's: drop it.
      // After, main owns it — a failed mux keeps it and says where
      if (rawDirect) {
        if (handedOver) window.kadr.rawEncodeKill()
        else window.kadr.rawEncodeDiscard()
      }
      // the frames still in flight reject once the encoder is gone; `err`
      // already says why the export stopped, and left unawaited they landed
      // in the session log as two «unhandled rejection» failures on every
      // ordinary cancel (HelpFreedom/kadr#17)
      for (const p of slotPending) p?.catch(() => { /* superseded by err */ })
      if (!signal.aborted) controller.abort()
      throw err
    } finally {
      signal.removeEventListener('abort', stopEncoding)
      try { rawWs?.close() } catch { /* already closed */ }
      try { encoder?.close() } catch { /* already closed */ }
      for (const src of sources.values()) src?.close()
      pool.dispose()
      // the export canvas is detached and never reused, so its context can go
      // now instead of waiting for GC (see Compositor.dispose)
      try { comp.dispose() } catch { /* context already gone */ }
    }
  }

  /**
   * Make every visible video layer's frame available for time t: WebCodecs
   * sequential decode where the container/codec allows it (each frame decoded
   * exactly once, with read-ahead), element seeks for everything else — and
   * as a per-clip fallback if the fast path fails mid-export.
   */
  async function prepareFrame(
    project: Project,
    t: number,
    pool: MediaPool,
    fps: number,
    sources: Map<string, Mp4FrameSource | null>,
    frames: Map<string, VideoFrame>,
    blends?: Map<string, BlendFrame>,
    packed?: Set<string>
  ): Promise<void> {
    frames.clear()
    blends?.clear()
    const seen = new Set<string>()
    await Promise.all(videoLayersAt(project, t).map(async ({ clip, track, asset }) => {
      if (clip.kind !== 'media' || track.gain <= 0.001 || seen.has(clip.id)) return
      seen.add(clip.id)
      if (!asset) throw new Error(`Нет источника клипа ${clip.id} на ${t.toFixed(3)} с`)
      try {
        if (asset.kind === 'image') {
          const el = pool.get(clip.id, asset) as HTMLImageElement
          if (!el.complete) await decodeImage(el, signal)
          if (!el.naturalWidth || !el.naturalHeight) throw new Error('пустое изображение')
          return
        }
        if (asset.kind !== 'video') return
        const srcT = clipSourceTime(clip, asset, t - clip.start)
        let src = sources.get(clip.id)
        if (src === undefined) {
          const fastOff = (globalThis as { KADR_DISABLE_FAST_DECODE?: boolean }).KADR_DISABLE_FAST_DECODE
          // a rotated or HDR recording decodes fine — and WRONG (unrotated
          // frames, untone-mapped colour): straight to the intermediate below
          const bent = !fastOff && (await videoTraits(asset)).bent
          src = fastOff || bent ? null : await Mp4FrameSource.open(asset, { signal })
          const noPack = (globalThis as { KADR_DISABLE_ALPHA_PACK?: boolean }).KADR_DISABLE_ALPHA_PACK
          if (!src && !fastOff && !noPack && asset.hasAlpha) {
            // Alpha video (VP9-alpha WebM — every transparent Remotion
            // fragment — ProRes 4444, HEVC-alpha) has no WebCodecs decode
            // path: the element fallback seeks per frame at ~0.2 s each, so
            // exports crawled at ~4 fps. A cached lossless H.264 mp4 holding
            // the colour over its alpha matte decodes at full speed and the
            // shader splits it back apart, pixel for pixel.
            const alt = await alphaPackedFallback(asset)
            if (alt) {
              src = await Mp4FrameSource.open(alt, { alphaPacked: true, signal })
              if (src) packed?.add(clip.id)
            }
          }
          if (!src && !fastOff) {
            // Chromium can't decode some codecs at all (HEVC without VAAPI,
            // ProRes, mpeg4, …): WebCodecs rejects them and a <video> element
            // renders 0×0 — the element path would export black. Re-encode
            // once to a cached full-res intermediate (H.264, or VP9+alpha
            // WebM for alpha sources) and decode that instead: mp4 through
            // the fast path, webm through the element via a pool override.
            // The same intermediate serves two more cases the fast path gets
            // WRONG rather than black: a rotated recording (WebCodecs hands out
            // the stored, unrotated frames — a phone's portrait clip exported
            // lying on its side while the preview showed it upright, measured)
            // and an HDR one (tone-mapped to SDR on the way, electron/hdr.ts).
            const alt = await intermediateFallback(asset)
            if (alt) {
              src = await Mp4FrameSource.open(alt, { signal })
              pool.setSourceOverride(clip.id, alt.path)
            }
          }
          if (signal.aborted) throw new Error('cancelled')
          sources.set(clip.id, src)
          console.info(`[kadr] export decode for ${asset.name}: ` +
            `${src ? (packed?.has(clip.id) ? 'webcodecs (packed alpha)' : 'webcodecs') : 'element'}`)
        }
        if (src) {
          const s = src
          // blend only when the source can't fill every project frame (25 fps
          // footage in a 60 fps project, slow motion); matched or faster
          // sources stay untouched — no blanket softening
          // Frame blending composites the successor frame OVER the main one,
          // which only reproduces lerp(A, B, w) while the layer is opaque: with
          // per-pixel alpha the two passes stack (0.5 → 0.56 effective alpha,
          // measured), so alpha sources stay unblended — exactly as they were
          // before they had a fast decode path at all.
          const srcRate = asset.hasAlpha
            ? 1
            : ((clip.speed || 1) * (asset.fps || fps)) / fps
          const f = await s.frameAt(srcT).catch(() => null)
          if (signal.aborted) throw new Error('cancelled')
          if (f) {
            frames.set(clip.id, f)
            const nx = blends && srcRate < 0.999 ? s.next() : null
            if (nx && nx.timestamp > f.timestamp + 1000) {
              const w = Math.min(1, Math.max(0, (srcT * 1e6 - f.timestamp) / (nx.timestamp - f.timestamp)))
              if (w > 0.02) blends!.set(clip.id, { frame: nx, w })
            }
            return
          }
          logWarn('экспорт', `${asset.name}: быстрый декодер не дал кадр, перехожу на перемотку`)
          sources.set(clip.id, null)
          packed?.delete(clip.id)
          s.close()
        }
        const el = pool.get(clip.id, asset)
        if (!(el instanceof HTMLVideoElement)) throw new Error('неверный тип источника')
        el.muted = true
        el.pause()
        await seekVideo(el, srcT, signal)
      } catch (err) {
        if (signal.aborted) throw new Error('cancelled')
        throw new Error(`Не удалось прочитать ${asset.path} на ${t.toFixed(3)} с — ${(err as Error).message}`)
      }
    }))
  }
}

/**
 * A shim asset pointing at the cached ffmpeg H.264 intermediate when the
 * source codec is one Chromium cannot decode; null when the codec is fine
 * (the regular element fallback stays in charge) or the transcode failed.
 * Old projects saved before the codec field existed are re-probed once.
 */
/**
 * Alpha sources decode through a cached, LOSSLESS H.264 mp4 that stacks the
 * colour frame over its alpha matte (2× height, matte carried as luma in
 * limited range so the decoder restores it bit-exactly). WebCodecs cannot
 * decode an alpha channel in any container, and the element-seek fallback
 * costs ~0.2 s per frame; this keeps the fast path AND the exact pixels.
 * null = packing failed (no ffmpeg, no disk space) — the caller then keeps
 * the slow element path, which is correct, just slow.
 */
const alphaPacks = new Map<string, Promise<MediaAsset | null>>()

function alphaPackedFallback(asset: MediaAsset): Promise<MediaAsset | null> {
  let p = alphaPacks.get(asset.path)
  if (!p) {
    p = (async () => {
      console.info(`[kadr] ${asset.name}: alpha source — building a packed (colour+matte) intermediate for fast decode`)
      const path = await window.kadr.requestDecoded(asset.path, asset.duration,
        { packed: true, alpha: true, codec: asset.codec })
      return { ...asset, path }
    })().catch((err) => {
      logWarn('экспорт', `${asset.name}: упаковать альфу не вышло, остаюсь на перемотке`, err)
      return null
    })
    alphaPacks.set(asset.path, p)
  }
  return p.then((alt) => (alt ? { ...asset, path: alt.path } : null))
}

const undecodable = new Map<string, Promise<MediaAsset | null>>()
const traits = new Map<string, Promise<{ codec?: string; hasAlpha?: boolean; rotation?: number; hdr?: 'hlg' | 'pq'; bent: boolean }>>()

/** codec, alpha, rotation, HDR of a video asset — from the asset, or (saved
    before these fields existed) from the file, ffprobe only, once per path */
function videoTraits(asset: MediaAsset) {
  let p = traits.get(asset.path)
  if (!p) {
    p = (async () => {
      let { codec, hasAlpha, rotation, hdr } = asset
      if (!codec || asset.probeV !== 2) {
        const fresh = await window.kadr.probeBasic(asset.path).catch(() => ({} as Awaited<ReturnType<typeof window.kadr.probeBasic>>))
        codec = fresh.codec ?? codec
        hasAlpha = fresh.hasAlpha ?? hasAlpha
        rotation = fresh.rotation
        hdr = fresh.hdr
      }
      const bent = (!!rotation && rotation % 360 !== 0) || !!hdr
      return { codec, hasAlpha, rotation, hdr, bent }
    })()
    traits.set(asset.path, p)
  }
  return p
}

function intermediateFallback(asset: MediaAsset): Promise<MediaAsset | null> {
  let p = undecodable.get(asset.path)
  if (!p) {
    p = (async () => {
      const { codec, hasAlpha, rotation, hdr } = await videoTraits(asset)
      const turned = !!rotation && rotation % 360 !== 0
      if (chromiumCanDecode(codec) && !turned && !hdr) return null
      const why = !chromiumCanDecode(codec) ? `'${codec}' is not decodable by Chromium`
        : turned ? `it is shown rotated ${rotation}°` : `it is HDR (${hdr})`
      console.info(`[kadr] ${asset.name}: ${why} — building a ${hasAlpha ? 'VP9+alpha' : 'H.264'} intermediate`)
      const path = await window.kadr.requestDecoded(asset.path, asset.duration,
        { alpha: !!hasAlpha, codec })
      return { ...asset, path }
    })().catch((err) => {
      logWarn('экспорт', `${asset.name}: запасное декодирование не удалось`, err)
      return null
    })
    undecodable.set(asset.path, p)
  }
  // shims carry per-asset metadata (name, fps…) — rebind onto this asset
  return p.then((alt) => (alt ? { ...asset, path: alt.path } : null))
}

/** seconds of composition rendered beyond what a clip shows on either side —
    room for the shutter's sub-samples, frame blending's next frame and rounding */
const FRAGMENT_RANGE_MARGIN = 0.5
/** clips of one fragment further apart than this in the composition are
    rendered as separate files rather than one span with the gap in between */
const FRAGMENT_RANGE_GAP = 10

/** The part of a composition used by this export. A range wholly within
 * any repeat can be trimmed at both ends. Across a wrap keep the whole loop
 * so one materialized file still has the original cadence. */
function fragmentWindow(c: Clip, range?: TimeRange) {
  const from = range ? Math.max(0, range.start - c.start) : 0
  const to = range ? Math.min(c.duration, range.end - c.start) : c.duration
  const meta = c.fragmentMeta
  const duration = meta && meta.fps > 0 ? meta.durationInFrames / meta.fps : 0
  const entry = sourceTimeAt(c, duration, from)
  const end = entry + (to - from) * (c.speed || 1)
  const wraps = duration > 0 && end > duration + 1e-9
  return {
    c, from, entry, wraps,
    a: wraps ? (c.loopStart ?? c.inPoint ?? 0) : entry,
    b: wraps ? duration : end
  }
}

export function fragmentRenderJobs(clips: Clip[], range?: TimeRange): { fragmentId: string; range: [number, number]; clips: Clip[] }[] {
  const byFrag = new Map<string, Clip[]>()
  for (const c of clips) {
    if (!c.fragmentId || (range && (c.start >= range.end || c.start + c.duration <= range.start))) continue
    const list = byFrag.get(c.fragmentId) ?? []
    list.push(c)
    byFrag.set(c.fragmentId, list)
  }
  const jobs: { fragmentId: string; range: [number, number]; clips: Clip[] }[] = []
  for (const [fragmentId, list] of byFrag) {
    const spans = list
      .map((c) => fragmentWindow(c, range))
      .sort((x, y) => x.a - y.a)
    let cur: { fragmentId: string; range: [number, number]; clips: Clip[] } | null = null
    for (const s of spans) {
      const a = Math.max(0, s.a - FRAGMENT_RANGE_MARGIN)
      const b = s.b + FRAGMENT_RANGE_MARGIN
      if (cur && a <= cur.range[1] + FRAGMENT_RANGE_GAP) {
        cur.range[1] = Math.max(cur.range[1], b)
        cur.clips.push(s.c)
      } else {
        cur = { fragmentId, range: [a, b], clips: [s.c] }
        jobs.push(cur)
      }
    }
  }
  return jobs
}

/** Only materialize fragments that can affect the requested picture or
 * sound. Even an MP3 may need a composition's embedded audio. Preserve
 * absolute clip times so transitions, gain, masks and motion keep their phase. */
async function materializeFragments(
  project: Project,
  range: TimeRange,
  audioOnly: boolean,
  onProgress: (p: ExportProgress) => void,
  isCancelled: () => boolean
): Promise<Project> {
  const todo: Clip[] = []
  // Copy only objects that will be rewritten. Large waveforms stay shared.
  const tracks = project.tracks.map((track) => {
    if (track.muted || track.gain <= 0) return track
    const clips = track.clips.map((c) => {
      if (c.kind !== 'remotion' || c.start >= range.end || c.start + c.duration <= range.start) return c
      const visible = !audioOnly && track.kind === 'video' && track.gain > 0.001
      const audible = !c.muted && (c.gain?.value !== 0 || c.gain?.keyframes?.length)
      if (!visible && !audible) return c
      if (!c.fragmentId) throw new Error(`У клипа ${c.id} нет идентификатора фрагмента`)
      const copy = { ...c }
      todo.push(copy)
      return copy
    })
    return { ...track, clips }
  })
  if (!todo.length) return project
  const p = { ...project, tracks, assets: [...project.assets] }
  const jobs = fragmentRenderJobs(todo, range)
  await flushParamSaves(new Set(jobs.map(j => j.fragmentId)))
  if (isCancelled()) throw new Error('cancelled')
  const n = await refreshStaleBakes(project, new Set(todo.map(c => c.id)))
  if (n) logInfo('экспорт', `звук под фрагментами обновлён перед рендером: ${n}`)
  const rendered = new Map<string, string>()
  let done = 0
  const off = window.kadr.onFragmentProgress(({ progress }) => {
    onProgress({ phase: 'fragments', progress: (done + progress) / jobs.length })
  })
  try {
    for (const job of jobs) {
      if (isCancelled()) throw new Error('cancelled')
      onProgress({ phase: 'fragments', progress: done / jobs.length })
      const { path, start, duration } = await window.kadr.fragmentRender(job.fragmentId, {
        transparent: job.clips[0].fragmentMeta?.transparent,
        range: job.range
      })
      // one render may serve several jobs (a full render already on disk)
      let assetId = rendered.get(path)
      if (!assetId) {
        const { asset } = await window.kadr.probeMedia(path)
        assetId = uid()
        // the picture's length, not the container's (a looping clip wraps
        // exactly where the fragment's own player does)
        if (duration && duration > 0) asset.duration = duration
        p.assets.push({ id: assetId, ...asset })
        rendered.set(path, assetId)
      }
      for (const clip of job.clips) {
        clip.kind = 'media'
        clip.assetId = assetId
        const w = fragmentWindow(clip, range)
        // For a deep selection the virtual entry at clip.start can precede
        // this file. Only times within the selection are ever requested.
        clip.loopStart = w.wraps ? w.a - (start || 0) : undefined
        clip.inPoint = (w.wraps ? clip.inPoint ?? 0 : w.entry - w.from * (clip.speed || 1)) - (start || 0)
      }
      done++
    }
  } finally {
    off()
  }
  // Transparent fragments render to VP9+alpha WebM, which only the slow
  // element path can decode — build their packed intermediates here so the
  // cost shows up in the fragments phase instead of stalling the frame loop.
  const alphaAssets = [...new Set(rendered.values())]
    .map((id) => p.assets.find((a) => a.id === id))
    .filter((a): a is MediaAsset => !!a?.hasAlpha)
  if (!audioOnly && alphaAssets.length) {
    let n = 0
    const offP = window.kadr.onProxyProgress(({ progress }) => {
      onProgress({ phase: 'fragments', progress: (n + progress) / alphaAssets.length })
    })
    try {
      for (const a of alphaAssets) {
        if (isCancelled()) throw new Error('cancelled')
        await alphaPackedFallback(a)
        n++
      }
    } finally {
      offP()
    }
  }
  return p
}

function decodeImage(el: HTMLImageElement, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => finish(new Error('cancelled'))
    const timer = setTimeout(() => finish(new Error('истекло время загрузки изображения')), 15_000)
    function finish(err?: Error) {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (err) reject(err)
      else resolve()
    }
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort)
    el.decode().then(() => finish(), finish)
  })
}

function seekVideo(el: HTMLVideoElement, time: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => finish(new Error('cancelled'))
    const onError = () => finish(new Error(el.error?.message || 'ошибка декодирования видео'))
    const onFrame = () => {
      if (el.seeking || el.readyState < 2) return
      if (!el.videoWidth || !el.videoHeight) return onError()
      finish()
    }
    const seek = () => {
      el.addEventListener('seeked', onFrame)
      el.addEventListener('loadeddata', onFrame)
      if (Math.abs(el.currentTime - time) <= 1e-6) onFrame()
      else el.currentTime = time
    }
    const timer = setTimeout(() => finish(new Error('истекло время ожидания кадра')), 15_000)
    function finish(err?: Error) {
      el.removeEventListener('loadedmetadata', seek)
      el.removeEventListener('seeked', onFrame)
      el.removeEventListener('loadeddata', onFrame)
      el.removeEventListener('error', onError)
      signal.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    }
    if (signal.aborted) return onAbort()
    if (el.error) return onError()
    signal.addEventListener('abort', onAbort)
    el.addEventListener('error', onError)
    if (el.readyState >= 1) seek()
    else el.addEventListener('loadedmetadata', seek, { once: true })
  })
}

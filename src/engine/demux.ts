// Sequential MP4 frame source for export: demux with mp4box, decode with
// WebCodecs. Every frame is decoded exactly once in stream order — no
// HTMLVideoElement seek round-trips, which dominate export time otherwise.
// Anything unexpected (non-MP4, unsupported codec, decode error) makes the
// caller fall back to the classic element-seek path, so exports keep working
// on machines and files this path can't handle.
import * as MP4Box from 'mp4box'
import type { MediaAsset } from '@shared/types'

/** non-faststart files keep moov at the end — give up early and fall back */
const HEAD_LIMIT = 16 * 1024 * 1024
// how much of the file's tail to fetch when the sample table isn't in the
// head — a moov box is tiny next to the mdat it describes
const TAIL_LIMIT = 12 * 1024 * 1024

type MP4File = ReturnType<typeof MP4Box.createFile>

interface Sample {
  is_sync: boolean
  cts: number
  duration: number
  timescale: number
  data: Uint8Array
  number: number
}

export class Mp4FrameSource {
  private file = MP4Box.createFile()
  private url: string
  private trackId = 0
  private config: VideoDecoderConfig | null = null
  private decoder: VideoDecoder | null = null
  private pendingChunks: EncodedVideoChunk[] = []
  private outFrames: VideoFrame[] = []
  private current: VideoFrame | null = null
  /** the frame right after `current` — read-ahead for frame blending */
  private ahead: VideoFrame | null = null
  private started = false
  private demuxDone = false
  private flushing = false
  private flushedAll = false
  private fatal: Error | null = null
  private fetchAbort: AbortController | null = null
  private fileOffset = 0
  private moovFound = false
  private fileSize = 0
  private triedTail = false
  /** moof/mdat stream (moov has no sample table) — jumps re-pump from 0 */
  private fragmented = false
  /** active fragmented jump: drop demuxed chunks before the target GOP */
  private skipTargetUs: number | null = null
  /** chunks of the newest keyframe-led GOP at or before the skip target */
  private gopBuffer: EncodedVideoChunk[] = []
  private waiters: (() => void)[] = []
  private ctsShift = 0
  private sampleScale = 0
  private scratch: Uint8Array | null = null
  private signal?: AbortSignal
  private abort = () => this.close()
  private lastTargetUs?: number

  /** 0.5 for colour-over-matte intermediates — see normalizeColor. */
  private heightScale = 1

  static async open(
    asset: MediaAsset,
    opts?: { alphaPacked?: boolean; signal?: AbortSignal }
  ): Promise<Mp4FrameSource | null> {
    const src = new Mp4FrameSource(asset)
    const signal = opts?.signal
    if (signal?.aborted) throw new Error('cancelled')
    src.signal = signal
    signal?.addEventListener('abort', src.abort, { once: true })
    const timer = setTimeout(() => src.close(), 15_000)
    try {
      if (opts?.alphaPacked) src.heightScale = 0.5
      if (await src.init() && !src.fatal) return src
    } catch { /* malformed or unsupported file — try the element decoder */ }
    finally { clearTimeout(timer) }
    src.close()
    if (signal?.aborted) throw new Error('cancelled')
    return null
  }

  private constructor(asset: MediaAsset) {
    this.url = window.kadr.fileUrl(asset.path)
  }

  private kick() {
    const ws = this.waiters.splice(0)
    for (const w of ws) w()
  }

  private wait(): Promise<void> {
    return new Promise((r) => this.waiters.push(r))
  }

  /** Decoder progress can stall independently of the header fetch. Only
   * enforce a timeout when a frame is requested, never on backpressure. */
  private async waitForFrame() {
    if (this.fatal) throw this.fatal
    const timer = setTimeout(() => this.fail(new Error('decoder stalled')), 15_000)
    try { await this.wait() } finally { clearTimeout(timer) }
  }

  private fail(err: unknown) {
    this.fatal ??= err instanceof Error ? err : new Error(String(err))
    this.headReject?.(this.fatal)
    this.kick()
  }

  /**
   * Sample intake shared by the init demux and fragmented-jump restarts.
   * While a fragmented jump is skipping, chunks are not queued for decode:
   * only the newest keyframe-led GOP at or before the target is kept, and
   * the first keyframe past the target releases it into pendingChunks.
   */
  private ingestSamples(file: MP4File, samples: Sample[]) {
    if (this.fatal) return
    for (const s of samples) {
      this.sampleScale = s.timescale
      const chunk = new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: Math.round(((s.cts - this.ctsShift) * 1e6) / s.timescale),
        duration: Math.round((s.duration * 1e6) / s.timescale),
        data: s.data
      })
      if (this.skipTargetUs !== null) {
        if (s.is_sync) {
          if (chunk.timestamp <= this.skipTargetUs) {
            this.gopBuffer = [chunk] // closer candidate — drop the older GOP
          } else {
            // first keyframe past the target: the candidate GOP is final
            this.pendingChunks.push(...this.gopBuffer, chunk)
            this.gopBuffer = []
            this.skipTargetUs = null
          }
        } else if (this.gopBuffer.length) {
          this.gopBuffer.push(chunk)
          if (this.gopBuffer.length > 4000) {
            this.fail(new Error('MP4 GOP too long'))
            break
          }
        } // deltas before the first keyframe are undecodable — drop
      } else {
        this.pendingChunks.push(chunk)
      }
    }
    try {
      file.releaseUsedSamples(this.trackId, samples[samples.length - 1].number)
    } catch { /* memory bound is best-effort */ }
    this.feed()
    this.kick()
  }

  /** stream over — whatever GOP the skip was holding is the tail GOP */
  private finishSkip() {
    if (this.skipTargetUs === null) return
    this.pendingChunks.push(...this.gopBuffer)
    this.gopBuffer = []
    this.skipTargetUs = null
  }

  private async init(): Promise<boolean> {
    // collect samples from the very start: chunks queue up even before the
    // decoder exists, feed() drains them once it's configured
    const initFile = this.file
    initFile.onSamples = (_id: number, _u: unknown, samples: Sample[]) =>
      this.ingestSamples(initFile, samples)
    const info = await new Promise<any>((resolve, reject) => {
      // everything must be wired SYNCHRONOUSLY inside onReady: with a
      // faststart file (moov first) the pump keeps appending mdat right
      // after this callback, and samples that stream through mp4box before
      // setExtractionOptions()/start() are consumed silently — that froze
      // exports to the first frame on faststart sources
      this.file.onReady = (i: any) => {
        this.moovFound = true
        try {
          const track = i.videoTracks?.[0]
          if (track) {
            this.trackId = track.id
            // edit lists shift presentation (B-frame delay etc.); <video>
            // honors them, raw samples don't — apply to our timestamps
            try {
              const trak = this.file.getTrackById(track.id)
              const entries = trak?.edts?.elst?.entries ?? []
              const e = entries.find((x: { media_time: number }) => x.media_time >= 0)
              if (e) this.ctsShift = e.media_time
            } catch { /* no edit list */ }
            this.file.setExtractionOptions(track.id, null, { nbSamples: 30 })
            this.file.start()
          }
        } catch { /* validated below */ }
        resolve(i)
      }
      this.file.onError = (e: unknown) => this.fail(e)
      this.headReject = reject
      void this.pump(0)
    }).catch(() => null)
    this.headReject = null
    if (!info || this.fatal) return false

    const track = info.videoTracks?.[0]
    if (!track) return false
    this.fragmented = !!info.isFragmented
    const config: VideoDecoderConfig = {
      codec: track.codec,
      codedWidth: track.video?.width || track.track_width,
      codedHeight: track.video?.height || track.track_height,
      description: this.description()
    }
    const support = await VideoDecoder.isConfigSupported(config).catch(() => null)
    if (!support?.supported || this.fatal) return false
    this.config = config
    if (this.fragmented) {
      // fragmented streams put moov first, so extraction was armed inside
      // onReady before any moof was parsed: chunks already queue from sample
      // 0 — just attach the decoder and drain. (mp4box seek() is useless
      // here: moov has no sample table, and jump(0) used to feed the fresh
      // decoder a mid-GOP delta chunk → DataError → element fallback.)
      this.makeDecoder()
      this.feed()
    } else {
      // restart the stream from the first sample: with moov at the END the
      // head pump has already swept past all of mdat before the sample table
      // was known, and mp4box can't extract from data it has discarded —
      // re-pumping from the seek offset feeds it everything again, now armed
      this.jump(0)
    }
    return true
  }

  /** avcC/hvcC/vpcC/av1C box payload (without the 8-byte box header) */
  private description(): Uint8Array | undefined {
    try {
      const trak = this.file.getTrackById(this.trackId)
      for (const entry of trak.mdia.minf.stbl.stsd.entries) {
        const box = entry.avcC ?? entry.hvcC ?? entry.vpcC ?? entry.av1C
        if (box) {
          const stream = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN)
          box.write(stream)
          return new Uint8Array(stream.buffer, 8)
        }
      }
    } catch { /* some codecs carry no description */ }
    return undefined
  }

  private makeDecoder() {
    this.decoder = new VideoDecoder({
      output: (f) => {
        this.outFrames.push(f)
        this.kick()
      },
      error: (err) => this.fail(err)
    })
    if (this.config) this.decoder.configure(this.config)
  }

  private headReject: ((e: Error) => void) | null = null

  /**
   * Fetch the last TAIL_LIMIT bytes and hand them to mp4box with their real
   * fileStart, so a moov sitting at the end of the file still parses. Sample
   * DATA is not there, but init()'s `jump(0)` re-pumps the file from the
   * first sample once the table is known.
   */
  private async pumpTail() {
    const start = Math.max(0, this.fileSize - TAIL_LIMIT)
    const ac = new AbortController()
    this.fetchAbort = ac
    try {
      const res = await fetch(this.url, {
        signal: ac.signal,
        headers: { Range: `bytes=${start}-` }
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buf = new Uint8Array(await res.arrayBuffer())
      if (ac.signal.aborted) return
      const ab = buf.buffer.slice(
        buf.byteOffset, buf.byteOffset + buf.byteLength
      ) as ArrayBuffer & { fileStart: number }
      ab.fileStart = start
      this.file.appendBuffer(ab)
      if (!this.moovFound) throw new Error('moov not found in the head or the tail')
    } catch (err) {
      if (!ac.signal.aborted) this.fail(err)
    }
  }

  private finishPump() {
    this.file.flush()
    if (!this.moovFound) throw new Error('end of input before MP4 metadata')
    this.demuxDone = true
    this.finishSkip()
    this.feed()
    this.kick()
  }

  private async pump(offset: number) {
    this.fetchAbort?.abort()
    const ac = new AbortController()
    this.fetchAbort = ac
    this.fileOffset = offset
    try {
      // MP4Box moves a seek past bytes it already has. On a small, wholly
      // buffered file this can be exactly EOF. Flush its pending batch
      // locally — a Range starting at fileSize would be unsatisfiable.
      if (offset > 0 && offset === this.fileSize) return this.finishPump()
      const res = await fetch(this.url, {
        signal: ac.signal,
        headers: offset > 0 ? { Range: `bytes=${offset}-` } : undefined
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (!this.fileSize) {
        const len = Number(res.headers.get('content-length') || 0)
        const cr = res.headers.get('content-range')?.match(/\/(\d+)$/)
        this.fileSize = cr ? Number(cr[1]) : offset + len
      }
      const reader = res.body!.getReader()
      for (;;) {
        if (ac.signal.aborted || this.fatal) return
        // backpressure: stay a bounded distance ahead of the decoder
        if (this.pendingChunks.length > 240) {
          await this.wait()
          continue
        }
        const { value, done } = await reader.read()
        if (done) break
        if (ac.signal.aborted) return
        const ab = value.buffer.slice(
          value.byteOffset,
          value.byteOffset + value.byteLength
        ) as ArrayBuffer & { fileStart: number }
        ab.fileStart = this.fileOffset
        this.fileOffset += value.byteLength
        this.file.appendBuffer(ab)
        if (!this.moovFound && this.fileOffset > HEAD_LIMIT) {
          // Not a faststart file: plenty of recorders and editors leave the
          // sample table at the END. Grab the tail instead of giving up —
          // the alternative is the element-seek fallback at ~0.2 s per frame
          // (one such 113 s clip alone added ~25 min to a real export).
          if (!this.triedTail && this.fileSize > HEAD_LIMIT) {
            this.triedTail = true
            ac.abort()
            void this.pumpTail()
            return
          }
          throw new Error('moov not found in the head or the tail')
        }
      }
      if (!ac.signal.aborted) this.finishPump()
    } catch (err) {
      if (!ac.signal.aborted) this.fail(err)
    }
  }

  private feed() {
    const dec = this.decoder
    if (!dec || dec.state !== 'configured') return
    while (this.pendingChunks.length && dec.decodeQueueSize < 20 && this.outFrames.length < 10) {
      dec.decode(this.pendingChunks.shift()!)
    }
    if (this.demuxDone && !this.pendingChunks.length && !this.flushing) {
      this.flushing = true
      dec
        .flush()
        .then(() => {
          if (this.decoder !== dec) return
          this.flushedAll = true
          this.kick()
        })
        .catch((err) => {
          if (this.decoder === dec) this.fail(err)
        })
    }
  }

  /** Reset decode state shared by both jump flavours. */
  private resetForJump() {
    this.fetchAbort?.abort()
    for (const f of this.outFrames) f.close()
    this.outFrames = []
    this.pendingChunks = []
    this.gopBuffer = []
    this.skipTargetUs = null
    this.current?.close()
    this.current = null
    this.ahead?.close()
    this.ahead = null
    this.demuxDone = false
    this.flushing = false
    this.flushedAll = false
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    this.makeDecoder()
  }

  /** Restart demux+decode at the keyframe before srcT (loop wrap, far seek). */
  private jump(srcT: number) {
    if (this.fragmented) {
      this.jumpFragmented(srcT)
      return
    }
    this.resetForJump()
    this.file.stop()
    // seek in unshifted media time so the chosen keyframe is never late
    const shiftSec = this.sampleScale > 0 ? this.ctsShift / this.sampleScale : 0
    const si = this.file.seek(Math.max(0, srcT + shiftSec), true)
    // mp4box keeps the batch it was collecting (up to nbSamples) across a
    // seek and sends it with the first samples after it: the fresh decoder
    // then got a keyframe from BEFORE the jump first and handed out that frame
    // for the target (found 2026-10-08: the first frame of a clip read 1.0 s
    // of a light fragment render instead of 0.5 — init's own jump(0) hit it
    // whenever the head pump had already extracted a batch or two)
    try {
      for (const t of (this.file as unknown as { extractedTracks?: { id: number; samples: unknown[] }[] }).extractedTracks ?? []) {
        if (t.id === this.trackId) t.samples = []
      }
    } catch { /* mp4box internals changed — the decode below still runs */ }
    this.file.start()
    void this.pump(si.offset)
  }

  /**
   * mp4box cannot seek fragmented streams: moov carries no sample table and
   * extraction cannot rewind into data it has already discarded. Restart with
   * a fresh ISOFile from byte 0 instead; ingestSamples() demux-skips (no
   * decode) everything before the last keyframe at or before srcT.
   */
  private jumpFragmented(srcT: number) {
    this.resetForJump()
    try { this.file.stop() } catch { /* replaced below */ }
    const file = MP4Box.createFile()
    this.file = file
    file.onError = (err: unknown) => this.fail(err)
    file.onSamples = (_id: number, _u: unknown, samples: Sample[]) =>
      this.ingestSamples(file, samples)
    file.onReady = () => {
      try {
        file.setExtractionOptions(this.trackId, null, { nbSamples: 30 })
        file.start()
      } catch (err) {
        this.fail(err)
      }
    }
    this.skipTargetUs = srcT > 0 ? srcT * 1e6 : null
    void this.pump(0)
  }

  /**
   * The frame covering source time srcT (seconds). Returned frames stay
   * owned by the source: valid until the next frameAt()/close() call.
   */
  async frameAt(srcT: number): Promise<VideoFrame | null> {
    const target = Math.max(0, srcT) * 1e6
    const previous = this.lastTargetUs ?? this.current?.timestamp
    this.lastTargetUs = target
    if (this.signal?.aborted) throw new Error('cancelled')
    if (!this.started) {
      this.started = true
      // deep in-points skip straight to the nearest keyframe
      if (target > 2e6) this.jump(srcT)
    } else if (previous !== undefined && target < previous - 1) {
      this.jump(srcT) // backward (a looping clip wrapped around)
    }
    for (let guard = 0; guard < 100_000; guard++) {
      if (this.fatal) throw this.fatal
      if (this.current) {
        const end = this.current.timestamp + (this.current.duration ?? 40_000)
        if (target < end) {
          // keep the successor on hand for frame blending; wait for it
          // unless the stream is over (the tail frame stands alone)
          if (!this.ahead) {
            if (this.outFrames.length) {
              this.ahead = await this.normalizeColor(this.outFrames.shift()!)
              this.feed()
            } else if (!this.flushedAll) {
              this.feed()
              await this.waitForFrame()
              continue
            }
          }
          return this.current
        }
        // advance to the successor
        if (this.ahead) {
          this.current.close()
          this.current = this.ahead
          this.ahead = null
          continue
        }
        if (this.outFrames.length) {
          this.current.close()
          this.current = await this.normalizeColor(this.outFrames.shift()!)
          this.feed()
          continue
        }
        if (this.flushedAll) return this.current // freeze on the tail
      } else {
        if (this.outFrames.length) {
          this.current = await this.normalizeColor(this.outFrames.shift()!)
          this.feed()
          continue
        }
        // a stream that never produced a single frame is a broken source —
        // throwing here flips the exporter to the element-seek fallback
        if (this.flushedAll) throw new Error('demux produced no frames')
      }
      this.feed()
      await this.waitForFrame()
    }
    throw new Error('frame search did not converge')
  }

  /**
   * The frame following the last frameAt() result, when already decoded.
   * Same ownership rules as frameAt: valid until the next frameAt()/close().
   */
  next(): VideoFrame | null {
    return this.ahead
  }

  /**
   * Untagged streams: <video> and WebCodecs guess the YUV matrix differently
   * (BT.601 vs BT.709), which would shift export colors away from what the
   * preview shows. Re-wrap such frames with the same heuristic the element
   * pipeline uses — HD gets BT.709, SD gets BT.601. Tagged frames pass as-is.
   */
  private async normalizeColor(f: VideoFrame): Promise<VideoFrame> {
    const cs = f.colorSpace
    if ((cs && cs.matrix) || !f.format) return f
    try {
      const size = f.allocationSize()
      if (!this.scratch || this.scratch.byteLength < size) this.scratch = new Uint8Array(size)
      const buf = this.scratch.subarray(0, size)
      const layout = await f.copyTo(buf)
      // Packed alpha intermediates always carry a BT.709 picture (the packer
      // converts anything else) — and they must be re-wrapped here rather
      // than tagged in the file, because a tagged frame goes through
      // Chromium's colour-managed upload and comes out with lifted
      // mid-tones, which would corrupt the alpha matte in the bottom half.
      const hd = this.heightScale !== 1 || (f.codedHeight ?? 0) >= 720
      const nf = new VideoFrame(buf, {
        format: f.format,
        codedWidth: f.codedWidth,
        codedHeight: f.codedHeight,
        timestamp: f.timestamp,
        duration: f.duration ?? undefined,
        layout,
        visibleRect: f.visibleRect ?? undefined,
        displayWidth: f.displayWidth,
        displayHeight: f.displayHeight,
        colorSpace: hd
          ? { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false }
          : { primaries: 'smpte170m', transfer: 'smpte170m', matrix: 'smpte170m', fullRange: false }
      })
      f.close()
      return nf
    } catch {
      return f // odd pixel format — better untouched than broken
    }
  }

  close() {
    this.signal?.removeEventListener('abort', this.abort)
    this.fail(new Error('decoder closed'))
    this.headReject = null
    this.fetchAbort?.abort()
    for (const f of this.outFrames) f.close()
    this.outFrames = []
    this.pendingChunks = []
    this.gopBuffer = []
    this.current?.close()
    this.current = null
    this.ahead?.close()
    this.ahead = null
    try {
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    } catch { /* already closed */ }
    this.kick()
  }
}

// No Electron imports here. The same analysis runs in the worker and the
// standalone tests, with no transfer of uncompressed audio through IPC.
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import { FFMPEG, mixdownWav, runStream } from './ffmpeg'
import { AudioAnalyzer, analyzeBeats, featureCurves } from '@shared/audioAnalysis'
import { analyzeRhythm } from '@shared/rhythm'
import type { AnalyzeRequest, AudioAnalysisResult } from '@shared/types'

/**
 * 44.1 kHz, not librosa's default 22.05: the tempo is quantised to whole
 * analysis frames per beat, and at 22.05 kHz (43 frames/s) a 120.19 BPM track
 * can only read as 117.45 or 123.05 — the beats stay put, the number shown is
 * wrong. At 44.1 kHz (86 frames/s) it reads 120.19, and this is the rate the
 * beat path was checked against librosa at, beat for beat (/brag's cues).
 */
const SR = 44100

export async function analyzeRange(req: AnalyzeRequest): Promise<AudioAnalysisResult> {
  const duration = Number(req.duration)
  if (!(duration > 0) || !Number.isFinite(duration)) throw new Error('analyze: bad duration')
  // A centred FFT yields 1 + floor(samples / hop) frames. Silence has
  // no beats and flat curves, so skip the FFT and tempo analysis entirely.
  const hop = 512
  if (!req.audioSegments?.length) {
    const zeros = (): number[] => Array(1 + Math.floor(Math.round(duration * SR) / hop)).fill(0)
    return {
      duration, frameRate: SR / hop, tempo: 0, beats: [], accentPhase: { 2: 0, 4: 0 },
      rhythm: { meter: 4, meterConfidence: 0, phaseConfidence: 0, sections: [], pauses: [], energy: { rate: 10, values: [] } },
      curves: { rms: zeros(), bass: zeros(), mid: zeros(), treble: zeros() }
    }
  }
  const an = new AudioAnalyzer(SR, { hop })
  const wav = join(tmpdir(), `kadr-analyze-${randomUUID()}.wav`)
  try {
    await mixdownWav(req.audioSegments, duration, wav)
    // f32le chunks are not 4-byte aligned — carry the remainder across chunks
    let rest: Buffer = Buffer.alloc(0)
    await runStream(
      FFMPEG,
      ['-v', 'error', '-i', wav, '-f', 'f32le', '-ac', '1', '-ar', String(SR), '-'],
      (chunk) => {
        const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk
        const usable = buf.length - (buf.length % 4)
        if (usable) {
          const f32 = new Float32Array(usable / 4)
          new Uint8Array(f32.buffer).set(buf.subarray(0, usable))
          an.push(f32)
        }
        rest = Buffer.from(buf.subarray(usable))
      }
    )
  } finally {
    fs.unlink(wav).catch(() => { /* never created */ })
  }
  const frames = an.finish()
  const beats = analyzeBeats(frames)
  const rhythm = analyzeRhythm(frames, beats)
  const r4 = (v: number) => Math.round(v * 1e4) / 1e4
  const keep = beats.beats.map((b) => b.time <= duration)
  return {
    duration,
    frameRate: frames.frameRate,
    tempo: Math.round(beats.tempo * 100) / 100,
    beats: beats.beats
      .map((b, i) => ({ time: r4(b.time), intensity: r4(b.intensity), strong: b.strong, ...rhythm.beats[i] }))
      .filter((_, i) => keep[i]),
    accentPhase: beats.accentPhase,
    rhythm: {
      meter: rhythm.meter,
      meterConfidence: rhythm.meterConfidence,
      phaseConfidence: rhythm.phaseConfidence,
      sections: rhythm.sections,
      pauses: rhythm.pauses,
      energy: rhythm.energy,
      ...(rhythm.kickOffsetMs ? { kickOffsetMs: rhythm.kickOffsetMs } : {})
    },
    ...(beats.attack ? { attack: beats.attack } : {}),
    curves: featureCurves(frames)
  }
}

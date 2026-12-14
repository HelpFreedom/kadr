import type { Project, Track, Clip, AudioSegment } from '@shared/types'
import { sourceTimeAt } from '@shared/clipTime'
import { evalAnim, gainCurveField } from './anim'

/**
 * Auto-crossfade: when clips overlap on the same track, the overlap behaves
 * as a fade-out of the earlier clip into a fade-in of the later one (audio).
 */
export function overlapFades(track: Track, clip: Clip): { fadeIn: number; fadeOut: number } {
  let fadeIn = clip.fadeIn ?? 0
  let fadeOut = clip.fadeOut ?? 0
  const end = clip.start + clip.duration
  for (const o of track.clips) {
    if (o.id === clip.id) continue
    const oEnd = o.start + o.duration
    // an earlier clip covers our head — fade in over the overlap
    if (o.start <= clip.start + 1e-6 && oEnd > clip.start + 1e-6 && oEnd < end - 1e-6) {
      fadeIn = Math.max(fadeIn, oEnd - clip.start)
    }
    // a later clip covers our tail — fade out over the overlap
    if (o.start > clip.start + 1e-6 && o.start < end - 1e-6 && oEnd >= end - 1e-6) {
      fadeOut = Math.max(fadeOut, end - o.start)
    }
  }
  return { fadeIn, fadeOut }
}

export interface RangeAudioFilter {
  /** only these tracks contribute (the neon-wave "one track" mode) */
  trackIds?: string[]
  /** only these clips contribute (beats of one music clip) */
  clipIds?: string[]
}

/** Flatten the audible interval for export, transcription and sound analysis.
 * Calculate every boundary from the integer repetition number. Reapplying %
 * to an accumulated float can produce the same offset forever at a wrap. */
export function collectRangeAudio(
  project: Project,
  start: number,
  end: number,
  filter?: RangeAudioFilter
): AudioSegment[] {
  const segs: AudioSegment[] = []
  const assets = new Map(project.assets.map((a) => [a.id, a]))
  const sample = (t: number) => Math.round((t - start) * 48000)
  for (const track of project.tracks) {
    if (track.muted || (filter?.trackIds && !filter.trackIds.includes(track.id))) continue
    for (const clip of track.clips) {
      if (clip.kind !== 'media' || clip.muted || !clip.assetId) continue
      if (filter?.clipIds && !filter.clipIds.includes(clip.id)) continue
      const asset = assets.get(clip.assetId)
      if (!asset?.hasAudio) continue
      const from = Math.max(clip.start, start)
      const to = Math.min(clip.start + clip.duration, end)
      if (to <= from) continue
      const speed = clip.speed || 1
      const loop = clip.loopStart ?? clip.inPoint ?? 0
      const first = sourceTimeAt(clip, asset.duration, from - clip.start)
      const step = (asset.duration - loop) / speed
      const head = (asset.duration - first) / speed
      const last = sample(to)
      let pos = sample(from)
      if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(last) ||
          !Number.isFinite(step) || step * 48000 < 1 || !(head > 0) || !(speed > 0)) {
        throw new Error(`Некорректная длительность или скорость звука — ${asset.path}`)
      }
      const gain = Math.max(0, evalAnim(clip.gain, 0) * track.gain)
      const { fadeIn, fadeOut } = overlapFades(track, clip)
      for (let n = 0; pos < last; n++) {
        const next = Math.min(last, sample(from + head + n * step))
        // A cut can leave less than half a sample of the first lap.
        if (next === pos && !n) continue
        if (!(next > pos)) throw new Error(`Не удалось вычислить границу повтора — ${asset.path}`)
        const local = n ? start + pos / 48000 - clip.start : from - clip.start
        const dur = (next - pos) / 48000
        segs.push({
          path: asset.path, inPoint: n ? loop : first,
          duration: dur * speed, start: pos / 48000, gain, speed, fadeIn, fadeOut,
          ...(fadeIn || fadeOut ? { clipOffset: local, clipDuration: clip.duration } : {}),
          ...gainCurveField(clip.gain, track.gain, local, dur)
        })
        pos = next
      }
    }
  }
  return segs
}

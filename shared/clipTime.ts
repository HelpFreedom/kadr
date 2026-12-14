import type { Clip } from './types'

type Timing = Pick<Clip, 'speed' | 'inPoint' | 'loopStart'>

/** A split changes the entry point but preserves the original loop. Also
 * accepts a negative local time when extending a trimmed clip to the left. */
export function sourceTimeAt(clip: Timing, duration: number, rel: number): number {
  const entry = clip.inPoint ?? 0
  const start = clip.loopStart ?? entry
  const t = entry + rel * (clip.speed || 1)
  const span = duration - start
  if (!(duration > 0) || !(span > 0)) return t
  const offset = t - start
  const phase = offset - Math.floor(offset / span) * span
  // Round-off at an exact wrap (e.g. 0.9 / 0.3) must not yield the last frame.
  const tolerance = 8 * Number.EPSILON * Math.max(1, Math.abs(t), duration)
  if (phase <= tolerance || span - phase <= tolerance) return start
  return start + phase
}

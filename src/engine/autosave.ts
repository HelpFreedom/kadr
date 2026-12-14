// Autosave: every 5 minutes a changed project is written to
// <name>.autosave.kadr next to the saved file (Downloads when never saved).
// A terminal may stay open all day. Only heavy jobs pause checkpoints.
import type { Project } from '@shared/types'
import { useEditor } from '@/state/store'
import { logWarn } from './log'

/** Heavy activities flip these; autosave skips its tick while any is set. */
export const activity = {
  exporting: false,
  switching: false,
  /** the defect detector holds the GPU for minutes */
  voiceCheck: false,
  claude: false
}

const INTERVAL_MS = 5 * 60 * 1000

let lastSnapshot: Project | null = null
let lastPath: string | null = null

async function tick() {
  if (activity.exporting || activity.switching || activity.voiceCheck) return
  const s = useEditor.getState()
  if (s.project === lastSnapshot && s.projectPath === lastPath) return // nothing changed since the last write
  const clips = s.project.tracks.reduce((n, t) => n + t.clips.length, 0)
  if (!clips && !s.project.assets.length && !s.project.markers?.length && !s.project.texts?.length && !s.past.length) return // nothing worth keeping
  try {
    const snapshot = s.project
    await window.kadr.autosaveProject(snapshot, s.projectPath)
    if (s.projectSession !== useEditor.getState().projectSession) return
    lastPath = s.projectPath
    lastSnapshot = snapshot
  } catch (err) {
    logWarn('автосохранение', 'не удалось записать, повторю через 5 минут', err)
  }
}

export function wireAutosave() {
  setInterval(() => void tick(), INTERVAL_MS)
}

/** Run one autosave check right now (tests / manual trigger). */
export const autosaveNow = tick

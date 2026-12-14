// Preview proxies: heavy sources get a background 540p copy from the main
// process; the preview's MediaPool then decodes the proxy while export keeps
// reading the original (WYSIWYG quality).
import { create } from 'zustand'
import type { MediaAsset } from '@shared/types'
import { useEditor } from '@/state/store'
import { useSaveUi } from '@/state/saveUi'
import { chromiumCanDecode } from './codecs'

/** sources at or above this short-side size get a preview proxy */
const PROXY_MIN_SIDE = 720

interface ProxyProgressState {
  /** asset id → 0..1 while a proxy is being generated */
  jobs: Record<string, number>
}

export const useProxyProgress = create<ProxyProgressState>(() => ({ jobs: {} }))

export function wantsProxy(a: MediaAsset): boolean {
  if (a.kind !== 'video') return false
  // codecs Chromium can't decode need a proxy at ANY size — without one the
  // preview <video> renders 0×0 and the clip is invisible
  if (!chromiumCanDecode(a.codec)) return true
  // an HDR source looks flat and wrong played as it is: its proxy is tone-mapped (electron/hdr.ts)
  if (a.hdr) return true
  return Math.min(a.width, a.height) >= PROXY_MIN_SIDE
}

// A new project object (Undo, marker drag, clip edit) does not imply new
// sources. Never put waveforms or thumbnails into this comparison.
function sameSource(a: MediaAsset, b?: MediaAsset): boolean {
  return !!b && a.path === b.path && a.kind === b.kind && a.duration === b.duration &&
    a.width === b.width && a.height === b.height && a.codec === b.codec &&
    a.hasAlpha === b.hasAlpha && a.hdr === b.hdr && a.rotation === b.rotation
}

const inflight = new Map<string, { asset: MediaAsset; session: number }>()

// Rebuilding preview data is not a user edit. Follow a clean document only,
// never clearing changes made while the job was running.
function updateMetadata(id: string, patch: Pick<MediaAsset, 'proxyPath' | 'codec' | 'hasAlpha'>) {
  const before = useEditor.getState()
  before.updateAsset(id, patch)
  const after = useEditor.getState()
  if (before.project === useSaveUi.getState().savedProject && before.projectSession === after.projectSession &&
      before.project.tracks === after.project.tracks && before.project.markers === after.project.markers) {
    useSaveUi.setState({ savedProject: after.project })
  }
}

async function prepare(a: MediaAsset, session: number) {
  const job = { asset: a, session }
  const current = () => {
    const s = useEditor.getState()
    if (session !== s.projectSession || inflight.get(a.id) !== job) return
    const cur = s.project.assets.find(x => x.id === a.id)
    return cur && sameSource(job.asset, cur) ? cur : undefined
  }
  inflight.set(a.id, job)
  useProxyProgress.setState(s => ({ jobs: { ...s.jobs, [a.id]: 0 } }))
  try {
    // Clear a missing path before rebuilding even if it will have the same
    // name, so the pool discards and reloads its broken video element.
    if (a.proxyPath && await window.kadr.statFile(a.proxyPath) === null) {
      if (current()?.proxyPath === a.proxyPath) updateMetadata(a.id, { proxyPath: undefined })
    }
    if (!current()) return
    if (a.codec === undefined) {
      const { codec, hasAlpha } = (await window.kadr.probeMedia(a.path)).asset
      if (!current()) return
      const patch = { codec, hasAlpha: !!hasAlpha }
      job.asset = { ...a, ...patch }
      updateMetadata(a.id, patch)
    }
    const proxyPath = await window.kadr.requestProxy(a.path, a.duration, {
      alpha: !!job.asset.hasAlpha, codec: job.asset.codec
    })
    const cur = current()
    if (cur && cur.proxyPath !== proxyPath) updateMetadata(a.id, { proxyPath })
  } catch {
    // The preview keeps decoding the original.
  } finally {
    if (inflight.get(a.id) === job) {
      inflight.delete(a.id)
      useProxyProgress.setState(s => {
        const jobs = { ...s.jobs }
        delete jobs[a.id]
        return { jobs }
      })
    }
  }
}

function refresh(previous?: Map<string, MediaAsset>) {
  const { project, projectSession } = useEditor.getState()
  for (const a of project.assets) {
    const old = previous?.get(a.id)
    if (old && (old === a || (sameSource(a, old) && old.proxyPath === a.proxyPath))) continue
    if (!wantsProxy(a)) continue
    const job = inflight.get(a.id)
    if (job && job.session === projectSession && sameSource(a, job.asset)) continue
    void prepare(a, projectSession)
  }
}

/** Explicit revalidation after storage cleanup, including remembered paths. */
export function ensureProxies() { refresh() }

let wired = false

export function wireProxies() {
  if (wired) return
  wired = true
  window.kadr.onProxyProgress(({ path, progress }) => {
    const s = useEditor.getState()
    const a = s.project.assets.find(x => x.path === path)
    const job = a && inflight.get(a.id)
    if (a && job?.session === s.projectSession && job.asset.path === path) {
      useProxyProgress.setState(p => ({ jobs: { ...p.jobs, [a.id]: progress } }))
    }
  })
  useEditor.subscribe((s, prev) => {
    if (s.projectSession !== prev.projectSession) ensureProxies()
    else if (s.project.assets !== prev.project.assets) {
      refresh(new Map(prev.project.assets.map(a => [a.id, a])))
    }
  })
  ensureProxies()
}

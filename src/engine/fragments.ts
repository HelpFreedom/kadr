// Remotion fragments, renderer side: dev-server handle and the create flow
// shared by the UI and the kadr MCP tool (window.kadrEditor.createFragment).
import { create } from 'zustand'
import type { FragmentInfo, Project } from '@shared/types'
import { dirOf } from '@shared/paths'
import { useEditor } from '@/state/store'

interface FragServerState {
  url: string | null
  error: string | null
}

export const useFragmentServer = create<FragServerState>(() => ({ url: null, error: null }))

let starting: Promise<string> | null = null

/** Start (or reuse) the workspace vite dev server; resolves with its URL. */
export function ensureFragmentServer(): Promise<string> {
  const cur = useFragmentServer.getState().url
  if (cur) return Promise.resolve(cur)
  if (!starting) {
    starting = window.kadr
      .fragmentServer()
      .then(({ url }) => {
        useFragmentServer.setState({ url, error: null })
        return url
      })
      .catch((err) => {
        useFragmentServer.setState({ error: String(err?.message ?? err) })
        starting = null
        throw err
      })
  }
  return starting
}

export interface CreateFragmentOpts {
  name: string
  start: number
  end: number
  /** transparent overlay (default) or opaque self-contained scene */
  transparent?: boolean
}

/**
 * Scaffold a new fragment composition sized to the project and drop its clip
 * onto the timeline at [start, end). First call may take minutes: the shared
 * workspace installs its npm dependencies once.
 */
export async function createFragment(
  opts: CreateFragmentOpts
): Promise<FragmentInfo & { clipId: string }> {
  if (!(opts.end > opts.start)) throw new Error('empty fragment range')
  const { project: p, projectPath, projectSession } = useEditor.getState()
  const check = () => {
    const live = useEditor.getState()
    if (live.projectSession !== projectSession || live.projectPath !== projectPath) {
      throw new Error('Проект сменился за время создания фрагмента')
    }
  }
  await window.kadr.fragmentEnsure()
  check()
  const fps = Math.max(60, p.fps)
  // saved projects own their fragment sources: <projectDir>/kadr-fragments/
  const info = await window.kadr.fragmentCreate({
    name: opts.name,
    width: p.width,
    height: p.height,
    fps,
    durationInFrames: Math.max(1, Math.round((opts.end - opts.start) * fps)),
    transparent: opts.transparent ?? true
  }, projectPath ? dirOf(projectPath) : null)
  check()
  const clipId = useEditor
    .getState()
    .insertFragmentClip(info.id, info.meta, opts.start, opts.end - opts.start)
  void ensureFragmentServer().catch(() => { /* surfaces in the overlay */ })
  return { ...info, clipId }
}

/**
 * Keep the project's fragments living next to its .kadr file: loose
 * workspace fragments move into <projectDir>/kadr-fragments (symlink stays
 * behind for vite/remotion), and fragments that exist only in the project
 * folder get their workspace symlink restored — so a project opened on a
 * fresh machine finds its compositions. Called after save and open.
 */
export async function syncProjectFragments(project: Project, projectPath: string | null, sourceProjectDir?: string, history: Project[] = []): Promise<void> {
  if (!projectPath) return
  const ids = [...new Set(
    [project, ...history].flatMap(p => p.tracks.flatMap((t) => t.clips))
      .filter((c) => c.kind === 'remotion' && c.fragmentId)
      .map((c) => c.fragmentId!)
  )]
  if (!ids.length && !sourceProjectDir) return
  await window.kadr.fragmentRelocate(dirOf(projectPath), ids, sourceProjectDir)
}

/** A timeline edit must remain undoable, even when a second project shares the source. */
export async function deleteFragment(fragmentId: string): Promise<void> {
  useEditor.getState().removeFragmentClips(fragmentId)
}

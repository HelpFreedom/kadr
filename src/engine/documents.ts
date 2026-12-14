import { baseOf, dirOf } from '@shared/paths'
import type { Project } from '@shared/types'
import { useEditor, useSettings, newProject, sanitizeProject } from '@/state/store'
import { rememberProject } from './storage'
import { syncProjectFragments } from './fragments'
import { flushParamSaves, resetFragmentParams, hasPendingFragmentParams } from './fragmentParams'
import { isBakingAudio } from './audioReact'
import { activity } from './autosave'
import type { TKey } from '@/i18n'
import { useSaveUi } from '@/state/saveUi'

let flashTimer: ReturnType<typeof setTimeout> | undefined
function flashSave(key: TKey, detail: string, error = false) {
  useSaveUi.setState({ flash: { key, detail, error } })
  clearTimeout(flashTimer)
  flashTimer = setTimeout(() => useSaveUi.setState({ flash: null }), 3000)
}

const state = useEditor.getState
const dirty = () => state().project !== useSaveUi.getState().savedProject

// Save, Save As and Open share a queue. An operation that was queued for a
// previous document must never be applied to a newly opened project.
let tail = Promise.resolve()
let pending = 0
function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const session = state().projectSession
  pending++
  const task = tail.then(() => {
    if (session !== state().projectSession) throw new Error('Открыт другой проект')
    return run()
  }).finally(() => { pending-- })
  tail = task.then(() => {}, () => {})
  return task
}

async function switching<T>(run: () => Promise<T>) {
  if (isBakingAudio() || activity.exporting) {
    throw new Error('Дождись окончания экспорта или анализа звука перед сменой проекта')
  }
  activity.switching = true
  try { return await run() } finally { activity.switching = false }
}

async function write(as: boolean) {
  const session = state().projectSession
  const path = !as && state().projectPath || await window.kadr.saveProjectDialog(state().project.name)
  if (!path || session !== state().projectSession) return false
  await flushParamSaves()
  const s = state()
  if (session !== s.projectSession) return false
  const prev = s.projectPath && dirOf(s.projectPath)
  const source = prev && prev !== dirOf(path) ? prev : undefined
  const commit = async () => {
    const history = [...s.past, ...s.future].map(h => h.project)
    if (source) await syncProjectFragments(s.project, path, source, history)
    if (session !== state().projectSession) return false
    try {
      await window.kadr.writeProject(path, s.project)
    } catch (err) {
      if (source && state().projectSession === session) {
        await syncProjectFragments(s.project, s.projectPath, undefined, history)
      }
      throw err
    }
    if (session !== state().projectSession) return false
    if (!s.projectPath) await syncProjectFragments(s.project, path, undefined, history)
    if (session !== state().projectSession) return false
    s.setProjectPath(path)
    useSaveUi.setState({ savedProject: s.project })
    return true
  }
  if (!await (source || !s.projectPath ? switching(commit) : commit())) return false
  flashSave('saved', baseOf(path))
  void rememberProject(path)
  return true
}

function report(error: unknown) {
  flashSave('saveError', String(error), true)
  return false
}

export const saveProject = () => enqueue(() => write(false)).catch(report)
export const saveProjectAs = () => enqueue(() => write(true)).catch(report)

async function allowLeave(discard: boolean) {
  const before = state()
  if (!discard && dirty()) {
    const choice = await window.kadr.confirmProject(before.project.name, useSettings.getState().lang === 'ru')
    if (before.project !== state().project || choice === 'cancel') return false
    if (choice === 'save' && (!await write(false) || dirty())) return false
  }
  await flushParamSaves()
  return before.projectSession === state().projectSession && before.project === state().project
}

async function replace(path: string | null, discard: boolean) {
  const before = state()
  if (activity.exporting) throw new Error('Дождись окончания экспорта перед сменой проекта')
  if (!await allowLeave(discard)) return false
  const next = path ? sanitizeProject(await window.kadr.readProject(path)) : newProject()
  if (before.project !== state().project || before.projectSession !== state().projectSession) return false
  return switching(async () => {
    await flushParamSaves()
    if (path) await syncProjectFragments(next, path)
    if (before.project !== state().project || before.projectSession !== state().projectSession) {
      if (before.projectSession === state().projectSession) await syncProjectFragments(state().project, state().projectPath)
      throw new Error('Во время открытия проект изменился. Повтори открытие.')
    }
    resetFragmentParams()
    state().setProject(next, path)
    useSaveUi.setState({ savedProject: state().project, flash: null })
    if (path) void rememberProject(path)
    return true
  })
}

export const createProject = () => enqueue(() => replace(null, false)).catch(report)
export const openProject = () => enqueue(async () => {
  const path = await window.kadr.openProjectDialog()
  return path ? replace(path, false) : false
}).catch(report)

/** Scripting never dismisses unsaved edits implicitly or waits on a native dialog. */
export const openProjectAt = (path: string, options?: { discardUnsaved?: boolean }) => enqueue(async () => {
  if (dirty() && options?.discardUnsaved !== true) {
    throw new Error('Есть несохранённые изменения. Сохрани проект или явно укажи discardUnsaved.')
  }
  if (!path || !await replace(path, true)) throw new Error('Открытие проекта отменено')
  return true
})

export function wireDocumentClose() {
  let accepted: Project | undefined
  let asking = false
  const guard = (event: BeforeUnloadEvent) => {
    if (!pending && !hasPendingFragmentParams() && (!dirty() || accepted === state().project)) return
    event.preventDefault()
    event.returnValue = false
  }
  const off = window.kadr.onBlockedUnload(closing => {
    if (asking) return
    asking = true
    void enqueue(async () => await allowLeave(false) ? state().project : undefined).then(snapshot => {
      if (!snapshot) return
      accepted = snapshot
      if (closing) window.kadr.closeEditor()
      else window.location.reload()
    }).catch(report).finally(() => { asking = false })
  })
  window.addEventListener('beforeunload', guard)
  return () => {
    off()
    window.removeEventListener('beforeunload', guard)
  }
}

// Уборка промежуточных версий озвучки.
//
// Каждая перегенерация фразы пишет НОВЫЙ файл и намеренно не трогает
// предыдущий: дубль может не понравиться, и вернуться должно быть куда. Но
// удалять их не умел никто — за один рабочий день у пользователя накопилось
// 4.3 ГБ таких файлов.
//
// Что именно удалять, решает MAIN. Отсюда уходит только список файлов, которые
// проекту НУЖНЫ; назвать файл на удаление рендерер не может в принципе — это и
// есть страховка от того, чтобы скрипт или ошибка в UI снесли чужое.
import { openProjectInfo, recentProjects } from './storage'
import { useEditor } from '@/state/store'
import type { VoiceVersionsResult } from '@shared/types'

/** Пути всех ассетов проекта: ни один из них удалён не будет. */
function keepList(): string[] {
  const seen = new Set<string>()
  for (const a of useEditor.getState().project.assets) {
    if (a.path) seen.add(a.path)
  }
  return [...seen]
}

async function versions(apply: boolean, only?: string[]): Promise<VoiceVersionsResult> {
  const projects = await recentProjects()
  const open = openProjectInfo()
  if (open.path && !projects.includes(open.path)) projects.push(open.path)
  return window.kadr.voiceVersions({ keep: keepList(), projects, protect: open.assets, apply, only })
}

export function scanVoiceVersions() {
  return versions(false)
}

/** Move only confirmed, still unused takes to the OS trash. */
export function pruneVoiceVersions(only?: string[]) {
  return versions(true, only)
}

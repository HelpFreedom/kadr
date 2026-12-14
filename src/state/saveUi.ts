import { create } from 'zustand'
import type { Project } from '@shared/types'
import type { TKey } from '@/i18n'
import { useEditor } from './store'

export const useSaveUi = create<{
  savedProject: Project
  flash: { key: TKey; detail: string; error: boolean } | null
}>(() => ({ savedProject: useEditor.getState().project, flash: null }))

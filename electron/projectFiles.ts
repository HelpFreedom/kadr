import { promises as fs } from 'fs'
import { randomUUID } from 'crypto'
import { dirname, join, resolve } from 'path'
import type { Project } from '@shared/types'

// Serialize by destination, including writes from other renderer clients.
// An unsuccessful write never truncates the last good project.
const writing = new Map<string, Promise<void>>()

export async function writeProjectFile(path: string, project: Project): Promise<void> {
  const target = resolve(path)
  const previous = writing.get(target) ?? Promise.resolve()
  const task = previous.catch(() => {}).then(async () => {
    const tmp = join(dirname(target), `.kadr-${randomUUID()}.tmp`)
    const old = await fs.lstat(target).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
      return undefined
    })
    if (old && !old.isFile()) throw new Error('Выбери обычный файл для сохранения проекта')
    const fd = await fs.open(tmp, 'wx', old ? old.mode & 0o777 : 0o600)
    try {
      try {
        await fd.writeFile(JSON.stringify(project, null, 1), 'utf8')
        await fd.sync()
      } finally {
        await fd.close()
      }
      await fs.rename(tmp, target)
    } catch (error) {
      await fs.unlink(tmp).catch(() => {})
      throw error
    }
  })
  writing.set(target, task)
  try { await task } finally {
    if (writing.get(target) === task) writing.delete(target)
  }
}

// An exclusive open covers both concurrent transcriptions and unregistered
// neighbours on disk. Only unlink a file we actually created.
export async function writeTranscriptPair(base: string, srt: string, txt: string) {
  for (let i = 0; i < 10000; i++) {
    const stem = i ? base + '.' + i : base
    const srtPath = stem + '.srt', txtPath = stem + '.txt'
    const created: string[] = []
    try {
      for (const [path, text] of [[srtPath, srt], [txtPath, txt]]) {
        const fd = await fs.open(path, 'wx')
        created.push(path)
        try { await fd.writeFile(text, 'utf8') } finally { await fd.close() }
      }
      return { srtPath, txtPath }
    } catch (err) {
      await Promise.all(created.map(file => fs.unlink(file).catch(() => {})))
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  }
  throw new Error('Не удалось подобрать свободные имена для расшифровки')
}

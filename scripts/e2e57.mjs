// Dedicated fresh instance only. This test closes the window and mocks the
// native dialog choices, keeping Electron's actual beforeunload and file IPC.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { connectEditor } from './editor-cdp.mjs'

if (!process.env.KADR_USER_DATA || !process.env.KADR_CDP_PORT || process.env.KADR_E2E_FORCE !== '1')
  throw new Error('Use an isolated, empty editor profile, KADR_CDP_PORT and KADR_E2E_FORCE=1')

const { ws, ev } = await connectEditor()
const dir = await mkdtemp(join(tmpdir(), 'kadr-close-'))
const path = join(dir, 'saved.kadr')
async function until(condition) {
  for (let i = 0; i < 100; i++) {
    await wait(50)
    if (await condition()) return
  }
  throw new Error('Editor did not reach the expected state')
}

try {
  assert.equal(await ev(`(() => {
    const get = window.kadrEditor.useEditor.getState
    const { project: p, projectPath, projectSession, past, future } = get()
    if (projectPath || past.length || future.length || p.assets.length || p.tracks.some(t => t.clips.length) ||
        p.markers?.length || p.texts?.length || p.voiceRuns?.length) return false
    window.__get = get
    window.__initial = projectSession
    window.__answer = 'cancel'
    window.__asked = 0
    window.kadr.confirmProject = async () => { window.__asked++; return window.__answer }
    window.kadr.saveProjectDialog = async () => ${JSON.stringify(path)}
    get().addMarker(1)
    window.__new = () => document.querySelector('[data-act="new-project"]').click()
    window.__new()
    return true
  })()`), true)
  await until(() => ev('__asked === 1'))
  assert.equal(await ev('__get().projectSession === __initial && __get().project.markers.length === 1'), true)
  console.log('PASS  Cancel keeps the document and edit')
  await ev(`__answer = 'save'; __new()`)
  await until(() => ev('__get().projectSession !== __initial'))
  assert.equal(JSON.parse(await readFile(path, 'utf8')).markers.length, 1)
  assert.equal(await ev('__asked === 2 && !__get().project.markers?.length && !__get().projectPath'), true)
  console.log('PASS  Save writes the old document before New')
  await ev(`__get().addMarker(2); __answer = 'cancel'; setTimeout(() => window.close(), 0); true`)
  await until(() => ev('__asked === 3'))
  assert.equal(await ev('__get().project.markers.length'), 1)
  console.log('PASS  Cancel prevents window close')
  await ev(`__answer = 'discard'; setTimeout(() => window.close(), 50); true`)
  await until(() => ws.readyState === WebSocket.CLOSED)
  console.log('PASS  Discard lets the window close')
} finally {
  ws.close()
  await rm(dir, { recursive: true, force: true })
}

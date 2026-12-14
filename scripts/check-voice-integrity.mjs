// Offline synthetic speech only. Run with node scripts/check-voice-integrity.mjs.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { buildSync } from 'esbuild'

const source = buildSync({
  entryPoints: ['electron/tts.ts'], bundle: true, platform: 'node', format: 'cjs',
  tsconfig: 'tsconfig.node.json', write: false, external: ['electron'],
  define: { 'process.env.KADR_TTS_MOCK': '"1"' }
}).outputFiles[0].text
const require = createRequire(import.meta.url)
const handlers = {}
const ipcMain = { handle(name, handler) { handlers[name] = handler } }
const module = { exports: {} }
new Function('module', 'require', source)(module, name => name === 'electron' ? { ipcMain } : require(name))
module.exports.registerTtsIpc(() => ({ webContents: { send() {} } }))
const call = (name, req) => handlers['tts:' + name](null, req)
assert.equal(await call('is-mock'), true)

const dir = await mkdtemp(join(tmpdir(), 'kadr-check-voice-'))
try {
  const outPath = join(dir, 'test.flac')
  const speak = text => call('speak', { text, outPath, params: {} })
  const [a,b] = await Promise.allSettled([speak('Первая запись.'), speak('Совсем другая запись.')])
  assert.equal(a.status, 'fulfilled', String(a.reason))
  assert.equal(b.status, 'rejected')
  assert.match(b.reason.message, /уже идёт/)
  const original = await readFile(outPath)
  assert(original.length && a.value.duration > 0)
  const script = await readFile(a.value.scriptPath, 'utf8')
  assert.equal(script.trim(), 'Первая запись.')
  assert.equal(createHash('sha1').update(script).digest('hex'), a.value.scriptHash)
  console.log('PASS  concurrent requests produce exactly one consistent audio/script pair')
  await assert.rejects(speak('Другое имя.'), /существует/)
  assert.deepEqual(await readFile(outPath), original)
  const manual = join(dir, 'manual.script.txt')
  await writeFile(manual, 'рукопись')
  await assert.rejects(call('speak', { text: 'Тест.', params: {}, outPath: join(dir, 'manual.flac') }), /EEXIST/)
  assert.equal(await readFile(manual, 'utf8'), 'рукопись')
  console.log('PASS  existing audio and script are protected independently')

  const patch = await call('speak-phrase', { text: 'Новая фраза.', params: {}, tempo: 1 })
  assert(patch.duration > 0 && (await stat(patch.path)).size)
  await call('release-phrases', [manual, outPath, patch.path])
  await assert.rejects(stat(patch.path), { code: 'ENOENT' })
  assert.equal(await readFile(manual, 'utf8'), 'рукопись')
  assert.deepEqual(await readFile(outPath), original)
  console.log('PASS  only temporary takes owned by this synthesizer are released')
} finally { await rm(dir, { recursive: true, force: true }) }

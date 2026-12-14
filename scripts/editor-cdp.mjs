// CDP for the isolated Electron regression tests.
import WebSocket from 'ws'

export async function connectEditor() {
  const PORT = process.env.KADR_CDP_PORT || 9777
  const list = () => fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json())
  const page = (await list()).find((t) => t.type === 'page' && t.title === 'Kadr')
  if (!page) throw new Error('editor page not found')
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false })
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j) })
  let id = 0
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const m = ++id
    const on = (raw) => { const x = JSON.parse(raw); if (x.id !== m) return; ws.off('message', on); x.error ? reject(new Error(JSON.stringify(x.error))) : resolve(x.result) }
    ws.on('message', on)
    ws.send(JSON.stringify({ id: m, method, params }))
  })
  const ev = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  return { ws, ev }
}

import { parentPort } from 'node:worker_threads'
import type { AnalyzeRequest } from '@shared/types'
import { analyzeRange } from './audioRange'

parentPort!.on('message', async (req: AnalyzeRequest) => {
  try {
    parentPort!.postMessage({ analysis: await analyzeRange(req) })
  } catch (err) {
    parentPort!.postMessage({ error: err instanceof Error ? err.message : String(err) })
  }
})

import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const elapsed = since => Math.max(0, Math.round(performance.now() - since))

// The turn/completed RPC need not include first-token latency. Read only the
// tail of this CLI's own rollout. Do not scan sessions or wait for a flush.
export async function firstTokenMs(file, threadId, turnId) {
  if (!file || !turnId || !/^[\w-]{1,160}$/.test(threadId)) return
  let handle
  try {
    const root = await realpath(path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'sessions'))
    const target = await realpath(file)
    const parts = path.relative(root, target).split(path.sep)
    if (parts.length !== 4 || !/^\d{4}\/\d{2}\/\d{2}$/.test(parts.slice(0, 3).join('/')) ||
        !parts[3].startsWith('rollout-') || !parts[3].endsWith('-' + threadId + '.jsonl')) return
    handle = await open(target, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1) return
    const tail = Buffer.alloc(Math.min(65536, info.size))
    const { bytesRead } = await handle.read(tail, 0, tail.length, info.size - tail.length)
    for (const line of tail.toString('utf8', 0, bytesRead).split('\n').reverse()) {
      if (!line.includes('"task_complete"') || !line.includes(turnId)) continue
      const {type, payload} = JSON.parse(line)
      if (type !== 'event_msg' || payload?.type !== 'task_complete' || payload.turn_id !== turnId) continue
      const value = payload.time_to_first_token_ms
      if (Number.isSafeInteger(value) && value >= 0) return value
    }
  } catch { /* Missing, locked or incomplete telemetry must never fail a turn. */ }
  finally { await handle?.close().catch(() => {}) }
}

export function runClock(run) {
  const start = performance.now()
  const queueMs = Date.now() - Date.parse(run.queuedAt || run.createdAt)
  const timings = {queueMs:Number.isFinite(queueMs) ? Math.max(0,queueMs) : undefined, turns:[]}
  return {
    timings,
    measure(key, fn) {
      const t = performance.now()
      try { return fn() }
      finally { timings[key] = elapsed(t) }
    },
    onTiming: turn => { timings.turns.push(turn) },
    finish: () => ({...timings, totalMs:elapsed(start)})
  }
}

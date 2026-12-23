// Only the workstation that opened a subscription can lend it to the next turn.
// The scheduler serializes work for each employee. Active clients never sit here.
export async function closeCodex(client, threadId) {
  if (threadId && !client.closed) {
    try { await client.request('thread/unsubscribe', {threadId}, 2000) } catch { /* Close stdio below. */ }
  }
  await client.stop()
}

export function createMeetingSessions({limit = 4, idleMs = 15 * 60_000} = {}) {
  const idle = new Map()
  const stopping = new Map()
  let closed = false

  function remove(entry) {
    clearTimeout(entry.timer)
    idle.delete(entry.threadId)
  }
  function retire(entry) {
    remove(entry)
    const job = closeCodex(entry.client, entry.threadId)
      .catch(() => { /* Native resume still checks for a busy writer. */ })
      .finally(() => stopping.delete(entry.threadId))
    stopping.set(entry.threadId, job)
    return job
  }
  function releaseRoom(roomId) {
    for (const entry of idle.values()) if (entry.roomId === roomId) retire(entry)
  }

  return {
    async take(threadId, key, timing) {
      // Retirement removes an entry before unsubscribe/exit finishes. Don't
      // race that writer with a new resume, or delay any unrelated thread.
      const closing = stopping.get(threadId)
      if (closing) {
        const start = performance.now()
        await closing
        if (timing) timing.releaseWaitMs = Math.round(performance.now() - start)
      }
      const entry = idle.get(threadId)
      if (!entry) return
      remove(entry)
      if (entry.key === key && !entry.client.closed) {
        // No model request. A dead server or unloaded thread is recoverable
        // here, before we have sent any turn input.
        try {
          const {data} = await entry.client.request('thread/loaded/list', {}, 2000)
          if (data.includes(threadId) && !entry.client.closed) return entry
        } catch { /* Fall back to native resume. */ }
      }
      await closeCodex(entry.client, threadId)
    },
    park(entry) {
      if (closed || entry.client.closed || idle.has(entry.threadId) || stopping.has(entry.threadId) || limit < 1) return false
      if (idle.size >= limit) {
        // Every wave returns to the host. Prefer evicting the oldest other
        // idle connection before dropping the host of this same meeting.
        const victim = [...idle.values()].find(e => e.roomId !== entry.roomId || e.topic !== 'coordinator')
        retire(victim || idle.values().next().value)
      }
      entry.client.listen(null)
      idle.set(entry.threadId, entry)
      entry.timer = setTimeout(() => retire(entry), idleMs)
      entry.timer.unref()
      return true
    },
    releaseRoom,
    releaseThread(id) {
      const entry=idle.get(id)
      if(entry) return retire(entry)
      return stopping.get(id)
    },
    releaseWorker(workerId) {
      for (const entry of idle.values()) if (entry.workerId === workerId) retire(entry)
    },
    shutdown() {
      closed = true
      for (const entry of idle.values()) retire(entry)
    },
    get draining() { return stopping.size > 0 }
  }
}

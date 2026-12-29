import { spawn } from 'node:child_process'
import { antigravityBinary, codexEnvironment } from './models.mjs'

// ACP is line-delimited JSON. readline also splits at U+2028/U+2029, which
// can occur in user text, model responses and restored conversation history.
async function* frames(stream) {
  stream.setEncoding('utf8')
  let partial = ''
  for await (const chunk of stream) {
    let start = 0
    for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
      const line = partial + chunk.slice(start, end)
      partial = ''
      start = end + 1
      if (line.trim()) yield JSON.parse(line)
    }
    partial += chunk.slice(start)
  }
  if (partial.trim()) yield JSON.parse(partial)
}

// The project chat client issues a single RPC at a time, but a server can
// request permissions while a prompt is in progress. Never grant an operation
// or expose host filesystem/terminal APIs to the chat session.
export function startAcp(cwd, signal, classify) {
  const child = spawn(antigravityBinary(), ['acp','--stdio','--disable-telemetry','--sandbox'], {
    cwd, windowsHide:true, env:codexEnvironment(), stdio:['pipe','pipe','pipe']
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  let diagnostic = '', startupError, writeError, nextId = 0
  let active, stopped = false, timer
  const incoming = frames(child.stdout)
  child.once('error', error => { startupError = error })
  child.stdin.on('error', error => { writeError = error; child.kill() })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000) })
  const connected = () => !stopped && child.exitCode == null && child.signalCode == null && !child.killed && child.stdout.readable
  function send(message) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message}) + '\n')
  }
  function stop() {
    if (stopped) return
    stopped = true
    if (active && child.stdin.writable) send({method:'session/cancel',params:{sessionId:active}})
    child.stdin.end()
    timer = setTimeout(() => child.kill(), signal.aborted ? 300 : 2000)
    timer.unref()
  }
  signal.addEventListener('abort', stop, {once:true})
  async function request(method, params, update) {
    signal.throwIfAborted()
    const id = ++nextId
    let timedOut = false
    if (method === 'session/prompt') active = params.sessionId
    const timeout = active ? null : setTimeout(() => { timedOut = true; stop() }, 90_000)
    try {
      send({id,method,params})
      while (true) {
        let frame
        try { frame = await incoming.next() }
        catch { throw classify('invalid data', 0) }
        signal.throwIfAborted()
        if (timedOut) throw classify('timeout', 1)
        if (frame.done || writeError) {
          if (startupError) throw Object.assign(new Error('Antigravity CLI 启动失败，请检查 AGY_BIN 和 agy acp 支持。'), {code:'unavailable'})
          throw classify(diagnostic, 1)
        }
        const msg = frame.value
        if (msg?.method) {
          if (msg.id != null) {
            if (msg.method === 'session/request_permission') send({id:msg.id,result:{outcome:{outcome:'cancelled'}}})
            else send({id:msg.id,error:{code:-32601,message:'Unavailable in text chat'}})
          } else if (active && msg.method === 'session/update' && msg.params?.sessionId === active) {
            await update(msg.params.update)
            signal.throwIfAborted()
          }
          continue
        }
        if (!msg || msg.id !== id || (!msg.error && !Object.hasOwn(msg,'result'))) throw classify('invalid response', 0)
        if (msg.error) {
          const code = msg.error.code
          const error = classify(code === -32000 ? 'authentication required' : msg.error.message, 1)
          if (code === -32601 || code === -32002 || (method === 'session/fork' && code === -32602)) {
            error.message = code === -32601 ? '当前 Antigravity CLI 不支持此会话操作，请更新后重试。'
              : code === -32002 ? '找不到原 Gemini 会话，无法接续或创建分支。' : 'Gemini 无法定位指定的会话分支位置。'
          }
          throw Object.assign(error,{rpcCode:code})
        }
        active = undefined
        return msg.result
      }
    } finally { clearTimeout(timeout) }
  }
  return {
    request, connected,
    async close() {
      signal.removeEventListener('abort', stop)
      stop()
      await closed
      clearTimeout(timer)
    }
  }
}

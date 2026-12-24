import {createHash} from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { antigravityBinary, codexEnvironment as cliEnvironment, defaultGeminiModel, geminiFamily } from './models.mjs'

function failure(code, message, flags) {
  return Object.assign(new Error(message), { code }, flags)
}

function classify(diagnostic, exitCode) {
  // Diagnostics may contain prompts, account details or tool output. Only expose known hints.
  if (/authentication required|sign in|not logged in|unauthenticated|agy login|expired token|token expired|\b401\b/i.test(diagnostic)) {
    return failure('auth', 'Antigravity CLI 需要登录。请在终端运行 agy login 后重试。')
  }
  if (/unknown flag|flag provided but not defined/i.test(diagnostic)) {
    return failure('unavailable', '当前 Antigravity CLI 不支持所需参数，请更新后重试。')
  }
  if (/invalid model|unknown model|unsupported model|model selection|--effort/i.test(diagnostic)) {
    return failure('model', 'Gemini 模型或推理强度不可用，请运行 agy models 查看可选模型。')
  }
  if (/quota|rate limit|resource_exhausted|too many requests|\b429\b/i.test(diagnostic)) {
    return failure('quota', 'Gemini 额度不足或请求过于频繁，请稍后重试。')
  }
  if (/\bpermission[ _]denied\b|\b403\b/i.test(diagnostic)) {
    return failure('permission', 'Gemini 的访问请求未获授权，请检查账号权限和工位的「设置模型」。', { permissionDenied: true })
  }
  if (/deadline[ _]exceeded|timed out|\btimeout\b|ETIMEDOUT/i.test(diagnostic)) {
    return failure('timeout', 'Antigravity CLI 等待响应超时，请检查网络与本轮执行记录。')
  }
  if (/Eligibility check failed:.*\bEOF\b/i.test(diagnostic)) {
    return failure('network', 'Antigravity CLI 检查账号可用性时连接提前断开，请检查网络或代理。')
  }
  if (/network|connection (?:refused|reset|closed|failed)|dial tcp|no such host|ECONN|ENETUNREACH|ENOTFOUND|EAI_AGAIN|tls handshake|x509:|failed to fetch/i.test(diagnostic)) {
    return failure('network', 'Antigravity CLI 无法连接服务，请检查网络、代理和证书。')
  }
  if (exitCode === 0) return failure('protocol', 'Gemini 未返回完整回复。请检查 CLI 会话和版本。')
  return failure('execution', 'Antigravity CLI 执行中断，请检查本轮执行记录和已生成的文件。')
}

// Antigravity result.usage is cumulative over the session. Only its first
// turn is unambiguous without a previous baseline. Never add step_update
// counters to the terminal result or infer them from response text.
function singleTurnUsage({ num_turns, usage, model }) {
  if (num_turns !== 1 || !usage) return
  const { input_tokens, output_tokens, total_tokens, cache_read_tokens, thinking_tokens } = usage
  const count = n => Number.isSafeInteger(n) && n >= 0
  if (![input_tokens, output_tokens, total_tokens].every(count) || total_tokens !== input_tokens + output_tokens) return
  const result = { input_tokens, output_tokens, total_tokens }
  if (count(cache_read_tokens) && cache_read_tokens <= input_tokens) result.cached_input_tokens = cache_read_tokens
  if (count(thinking_tokens) && thinking_tokens <= output_tokens) result.reasoning_output_tokens = thinking_tokens
  if (typeof model === 'string' && /^gemini-[\w.-]{1,150}$/.test(model)) result.model = model
  return result
}

// agy can report SUCCESS after refusing an interactive tool in print mode.
// Probe before sending a turn so older CLIs need no replay. Never search
// shared logs: another concurrent employee may have hit a different error.
let probe
async function capabilities(binary) {
  if (probe?.binary !== binary) {
    const pending = new Promise(resolve => {
      execFile(binary, ['--help'], { windowsHide: true, timeout: 2500, env: cliEnvironment() }, (error, stdout, stderr) => {
        if (error) return resolve(null)
        const help = stdout + '\n' + stderr
        resolve({ logFile: /(?:^|\s)--log-file(?:\s|=|$)/.test(help), settings: /(?:^|\s)--settings(?:\s|=|$)/.test(help) })
      })
    }).catch(() => null)
    probe = { binary, pending }
  }
  const current = probe
  const supported = await current.pending
  if (!supported && probe === current) probe = undefined
  return supported
}

const denied = /Print mode: soft-denying tool confirmation\b|permission check failed for command|\bsoft[- ]denied\b/i
async function deniedConfirmation(logFile, diagnostic) {
  if (denied.test(diagnostic)) return true
  if (!logFile) return false
  let file
  try {
    file = await open(logFile, 'r')
    const tail = Buffer.alloc(64 * 1024)
    const { size } = await file.stat()
    const { bytesRead } = await file.read(tail, 0, tail.length, Math.max(0, size - tail.length))
    return denied.test(tail.toString('utf8', 0, bytesRead))
  } catch {
    return false
  } finally {
    await file?.close().catch(() => {})
  }
}

export async function runGemini(options) {
  options.signal.throwIfAborted()
  const binary = antigravityBinary()
  const supported = await capabilities(binary)
  options.signal.throwIfAborted()
  const settings = options.geminiSettings
  if (settings !== undefined && !supported?.settings) {
    if (probe?.binary === binary) probe = undefined
    throw failure('unavailable', '未能确认 Antigravity CLI 支持 --settings 会话权限，已阻止启动。请检查 agy 安装并更新 CLI 后重试。')
  }
  const dir = (settings !== undefined || supported?.logFile) &&
    await mkdtemp(resolve(tmpdir(), 'alaya-agy-')).catch(() => null)
  try {
    let settingsFile
    if (settings !== undefined) {
      // Keep policy contents out of the process list and below Windows'
      // command-line limit. Failure to apply a requested scope is terminal.
      if (!dir || !settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw failure('permission', '无法准备本轮会话权限，已阻止启动。请检查临时目录和工位设置。', { permissionDenied: true })
      }
      settingsFile = join(dir, 'settings.json')
      try {
        await writeFile(settingsFile, JSON.stringify(settings), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      } catch {
        throw failure('permission', '无法写入临时会话权限文件，已阻止启动。请检查临时目录和工位设置。', { permissionDenied: true })
      }
    }
    options.signal.throwIfAborted()
    return await runTurn(options, binary, supported?.logFile && dir && join(dir, 'cli.log'), settingsFile)
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {})
  }
}

async function runTurn({ cwd, readOnly, threadId, prompt, signal, onThread, onEvent, onDelta, onActivity, onProgress, onHealthProbe, outputSchema,
  model, reasoningEffort, managedTimeout, geminiSettings }, binary, logFile, settingsFile) {
  const directory = await realpath(cwd)
  const selected = model || defaultGeminiModel()
  if (!/^gemini-[\w.-]+$/.test(selected)) throw failure('model', '请将 AGY_MODEL 设置为 agy models 列出的 Gemini 模型。')

  // A single NDJSON turn avoids shell quoting and the Windows command-line length limit.
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--mode', readOnly ? 'plan' : 'accept-edits', '--disable-slash-commands',
    '--model', reasoningEffort ? geminiFamily(selected) : selected]
  // --sandbox takes precedence over the session file. Keep forcing it on
  // unless this turn has its own explicit opt-out in --settings.
  if (!settingsFile || geminiSettings?.enableTerminalSandbox !== false) args.push('--sandbox')
  if (reasoningEffort) args.push('--effort', reasoningEffort)
  if (threadId) args.push('--conversation', threadId)
  if (outputSchema) args.push('--json-schema', JSON.stringify(outputSchema))
  if (settingsFile) args.push('--settings', settingsFile)
  if (logFile) args.push('--log-file', logFile)

  await onEvent('Gemini 工位正在启动 Antigravity CLI')
  signal.throwIfAborted()
  const deadline = managedTimeout ? signal : AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)])
  function checkCancellation() {
    signal.throwIfAborted()
    if (deadline.aborted) throw failure('timeout', 'Antigravity CLI 执行超过 30 分钟，请核对执行记录后再决定是否重试。')
  }
  let child
  try {
    child = spawn(binary, args, {
      cwd: directory, windowsHide: true, env: cliEnvironment(), signal: deadline, stdio: ['pipe', 'pipe', 'pipe']
    })
  } catch {
    checkCancellation()
    throw failure('unavailable', 'Antigravity CLI 无法启动，请检查 agy 安装和本轮设置。')
  }
  const closed = new Promise(resolve => child.once('close', resolve))
  let spawnError, writeError, result, conversationId
  let response = '', responseId, responseState
  let diagnostic = '', streamed = false, started = false, results = 0
  child.once('error', error => { spawnError = error })
  child.stdin.on('error', error => { writeError = error })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000) })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  try {
    onHealthProbe?.(() => child.exitCode === null && child.signalCode === null && !child.killed && child.stdout.readable)
    child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n')
    for await (const line of lines) {
      checkCancellation()
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) }
      catch { throw failure('protocol', 'Antigravity CLI 返回了无效数据，请检查 CLI 版本。') }
      if (event?.event === 'init' && typeof event.conversation_id === 'string' && event.conversation_id) {
        onActivity?.()
        response = ''
        conversationId = event.conversation_id
        await onThread(conversationId)
      } else if (event?.event === 'step_update') {
        const step = event.step_update
        started = true
        if (typeof step?.step_type === 'string' && step.step_type) {
          if(!onProgress) onActivity?.()
          else if(step.step_type!=='agent_response') {
            const tool=step.step_type==='tool'
            if(tool && ['DONE','FAILED','ERROR'].includes(step.state) && (step.text_delta || step.command || step.error || step.output)) {
              const key=createHash('sha256').update(JSON.stringify([step.command,step.text_delta,step.output,step.error,step.state])).digest('hex')
              onProgress({type:'tool',key,failed:step.state!=='DONE',label:'工具已返回'})
            } else if(step.text_delta) onProgress({type:'stream',label:tool?'正在使用工具':'正在处理任务'})
            else onProgress({type:'pulse'})
          }
        }
        // A draft preceding a tool call is not the final answer. Keep only
        // contiguous deltas from the last assistant step, even without a UI.
        const id = step?.step_index ?? step?.step_id ?? step?.index
        if (step?.step_type !== 'agent_response' || id !== responseId || results) response = ''
        responseId = id
        responseState = step?.state
        if (!results && step?.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
          response += step.text_delta
          if (onDelta) {
            streamed = true
            await onDelta(step.text_delta)
          }
        }
      } else if (event?.event === 'result') {
        result = event.result
        if (typeof result?.status === 'string' && result.status) onActivity?.()
        results++
      }
    }
    const code = await closed
    checkCancellation()
    if (spawnError) throw failure('unavailable', 'Antigravity CLI 启动失败，请检查 agy 是否已安装或配置 AGY_BIN。')
    const success = code === 0 && !writeError && result?.status === 'SUCCESS' && !result.error
    const reason = [typeof result?.error === 'string' ? result.error : JSON.stringify(result?.error), diagnostic].join('\n')
    let text = outputSchema && result?.structured_output != null
      ? JSON.stringify(result.structured_output) : typeof result?.response === 'string' && result.response.trim()
    const blocked = await deniedConfirmation(logFile, reason)
    checkCancellation()
    if (blocked && (!success || !text)) {
      throw failure('permission', 'Antigravity CLI 在非交互模式下拒绝了需要确认的工具操作，Gemini 未返回最终答复。请在工位的「设置模型」检查授权，或转交其他员工。',
        { emptyResponse: true, permissionDenied: true })
    }
    if (blocked) await onEvent('部分工具操作需要额外授权，Antigravity CLI 已拒绝执行。本轮仍有答复，请核对完成范围。')
    if (!success) {
      const error = classify(reason, code)
      // Some CLI versions send only a terminal result. Any evidence of a
      // started turn makes a second submission unsafe, even on a nonzero exit.
      const turnObserved = started || conversationId || results > 1 || result?.conversation_id ||
        result?.usage || result?.num_turns > 0 || result?.response || result?.structured_output != null || result?.status === 'SUCCESS'
      if (threadId && (error.code === 'execution' || error.code === 'protocol') &&
          /conversation (?:[a-z0-9-]+ )?(?:not found|does not exist)|unknown conversation|no conversation found/i.test(reason)) {
        // The meeting scheduler also retries generic CLI failures once.
        if (turnObserved) error.unconfirmedTurn = true
        else error.missingConversation = true
      }
      throw error
    }
    if (!text && results === 1 &&
      (!responseState || /^(DONE|COMPLETED|SUCCESS)$/i.test(responseState))) text = response.trim()
    if (!text) {
      throw failure('empty', 'Gemini 未返回最终答复，无法确认工作是否完成。请检查 Antigravity CLI 会话中的工具确认和执行记录。',
        { emptyResponse: true, permissionDenied: false })
    }
    if (result.conversation_id && result.conversation_id !== conversationId) {
      conversationId = result.conversation_id
      await onThread(conversationId)
    }
    if (!streamed && onDelta) await onDelta(text)
    checkCancellation()
    const reply = { text, threadId: conversationId || threadId }
    const modelUsage = results === 1 && singleTurnUsage(result)
    if (modelUsage) reply.modelUsage = modelUsage
    return reply
  } catch (error) {
    checkCancellation()
    throw error
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    // The caller can restore the workspace snapshot only once the process has stopped.
    await closed
    onHealthProbe?.(null)
  }
}

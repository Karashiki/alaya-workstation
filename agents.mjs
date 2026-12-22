import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { antigravityBinary, codexBinary, codexEnvironment, defaultDeepSeekModel, modelCatalog, normalizeModelSettings } from './models.mjs'
import { runGemini } from './antigravity.mjs'
import { VERSION } from './version.mjs'
import { withUserRestrictions } from './worker-policy.mjs'
import { deepSeekDefaults, requestDeepSeek } from './deepseek.mjs'
import { elapsed, firstTokenMs } from './run-timing.mjs'
import { closeCodex } from './meeting-sessions.mjs'
import { unityBuildTool } from './unity-tool.mjs'
import { checkCodexRuntime, codexSandboxMode, codexSandboxStatus, isProvisioningFailure, runtimeUnavailable } from './codex-runtime.mjs'

const noEvent = async () => {}
const denyApproval = async () => false
const maxImageBytes = 64 * 1024 * 1024
const cliProbes = new Map()

function cliAvailable(binary) {
  const cached = cliProbes.get(binary)
  if (cached && Date.now() - cached.at < 60_000) return cached.available
  const result = spawnSync(binary, ['--version'], {
    timeout: 3000, windowsHide: true, env: codexEnvironment(), encoding: 'utf8'
  })
  const available = result.status === 0
  cliProbes.set(binary, { at: Date.now(), available })
  return available
}

export function agentAvailability() {
  return {
    codex: cliAvailable(codexBinary()),
    gemini: cliAvailable(antigravityBinary()),
    deepseek: Boolean(process.env.DEEPSEEK_API_KEY?.trim()),
    model: defaultDeepSeekModel()
  }
}

async function streamedReply(response, onDelta) {
  if (!response.body) throw new Error('DeepSeek 没有返回数据。')
  const lines = createInterface({ input: Readable.fromWeb(response.body), crlfDelay: Infinity })
  let data = [], text = '', reason = null, model, usage
  async function consume() {
    if (!data.length) return
    const message = data.join('\n')
    data = []
    if (message === '[DONE]') return
    const event = JSON.parse(message)
    if (event.error) throw new Error('DeepSeek 流式请求失败，请稍后重试。')
    const choice = event.choices?.[0]
    if (choice?.delta?.content) {
      text += choice.delta.content
      await onDelta(choice.delta.content)
    }
    if (choice?.finish_reason) reason = choice.finish_reason
    if (event.model) model = event.model
    // A compatible gateway may send usage in a separate, choice-less SSE
    // frame after finish_reason. Never add up intermediate chunk snapshots.
    if (reason && event.usage) usage = event.usage
  }
  for await (const line of lines) {
    if (line === '') await consume()
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  await consume()
  if (!reason) throw new Error('DeepSeek 回复途中断开，请重试。')
  return { choices: [{ finish_reason: reason, message: { content: text } }], model, usage }
}

function deepSeekUsage({ usage, model }) {
  if (!usage) return
  const { prompt_tokens: input_tokens, completion_tokens: output_tokens, total_tokens } = usage
  const count = n => Number.isSafeInteger(n) && n >= 0
  if (![input_tokens, output_tokens, total_tokens].every(count) || total_tokens !== input_tokens + output_tokens) return
  const result = { input_tokens, output_tokens, total_tokens }
  const cached = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  if (count(cached) && cached <= input_tokens) result.cached_input_tokens = cached
  if (count(reasoning) && reasoning <= output_tokens) result.reasoning_output_tokens = reasoning
  if (typeof model === 'string' && /^[\w./:-]{1,160}$/.test(model)) result.model = model
  return result
}

async function runDeepSeek({ prompt, signal, onEvent, onDelta, model, reasoningEffort, deepseekConfig }) {
  const config = deepseekConfig || { ...deepSeekDefaults(), apiKey: process.env.DEEPSEEK_API_KEY?.trim() }
  await onEvent('正在请求 DeepSeek API')
  const response = await requestDeepSeek(config, '/chat/completions', {
    signal, body: {
      model: model || defaultDeepSeekModel(),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      ...(config.maxTokens ? { max_tokens: config.maxTokens } : {}),
      messages: [{ role: 'user', content: prompt }],
      ...(onDelta ? { stream: true } : {}),
      // Leave custom OpenAI-compatible gateways' request bodies unchanged.
      ...(onDelta && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(config.baseUrl)
        ? { stream_options: { include_usage: true } } : {})
    }
  })
  const streaming = onDelta && response.headers.get('content-type')?.includes('text/event-stream')
  const reply = streaming ? await streamedReply(response, onDelta) : await response.json()
  const choice = reply.choices?.[0]
  if (choice?.finish_reason && choice.finish_reason !== 'stop') {
    throw new Error('DeepSeek 回复未完成（' + choice.finish_reason + '），可调整任务后重试。')
  }
  const text = choice?.message?.content?.trim()
  if (!text) throw new Error('DeepSeek 没有返回文字。')
  if (onDelta && !streaming) await onDelta(text)
  const modelUsage = deepSeekUsage(reply)
  return modelUsage ? { text, modelUsage } : { text }
}

// A process owns one subscribed thread. Between turns detach every
// callback (including approvals) while retaining the subscription briefly.
function startCodex(cwd, onMessage) {
  const env = codexEnvironment()
  const child = spawn(codexBinary(), ['app-server', '--listen', 'stdio://', '-c', 'thread_unload_delay_secs=0'], {
    cwd, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe']
  })
  const pending = new Map()
  const terminal = Promise.withResolvers()
  const exited = Promise.withResolvers()
  terminal.promise.catch(() => {})
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let nextId = 0
  let closed = false
  let compactions = 0
  let lastDiagnostic = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { lastDiagnostic = (lastDiagnostic + chunk).slice(-1200) })

  function finish(error) {
    if (closed) return
    closed = true
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
    terminal.reject(error)
  }
  child.on('error', error => finish(new Error('Codex CLI 启动失败：' + error.message)))
  child.stdin.on('error', finish)
  child.on('close', code => {
    exited.resolve()
    const hint = /home directory|CODEX_HOME/i.test(lastDiagnostic) ? '，请检查用户目录和 CODEX_HOME' : ''
    finish(new Error('Codex CLI 已退出（' + code + '）' + hint + '。'))
  })

  function send(message) {
    if (closed || child.stdin.destroyed) throw new Error('Codex CLI 连接已关闭。')
    child.stdin.write(JSON.stringify(message) + '\n')
  }
  lines.on('line', line => {
    try {
      const message = JSON.parse(line)
      if (!message.method && pending.has(message.id)) {
        const entry = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) entry.reject(Object.assign(new Error('Codex：' + message.error.message), { rpcCode: message.error.code }))
        else entry.resolve(message.result)
      } else if (message.method) {
        if (message.method === 'thread/compacted' || message.params?.item?.type === 'contextCompaction') compactions++
        if (onMessage) Promise.resolve(onMessage(message, send)).catch(finish)
        else if (message.id != null) handleServerRequest(message, send, denyApproval).catch(finish)
      }
    } catch (error) {
      finish(error)
    }
  })

  return {
    ended: terminal.promise,
    get closed() { return closed },
    get connected() { return !closed && child.exitCode == null && child.signalCode == null && !child.stdout.destroyed && !child.stdin.destroyed },
    get compactions() { return compactions },
    listen(handler) { onMessage = handler },
    send,
    async request(method, params, timeoutMs = 90_000) {
      const id = ++nextId
      const reply = Promise.withResolvers()
      pending.set(id, reply)
      const timeout = setTimeout(() => reply.reject(new Error('Codex 接口超时：' + method)), timeoutMs)
      try {
        send({ method, id, params })
        return await reply.promise
      } finally {
        clearTimeout(timeout)
        pending.delete(id)
      }
    },
    async stop() {
      lines.close()
      finish(new Error('Codex 会话已结束。'))
      child.stdin.end()
      // Closing stdio lets the app server tear down tools before being reaped.
      const timer = setTimeout(() => child.kill(), 3000)
      timer.unref()
      try { await exited.promise } finally { clearTimeout(timer) }
    }
  }
}

async function handleServerRequest({ id, method, params }, send, approve) {
  let result
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    const fields = [params.command, params.reason, params.cwd, params.grantRoot]
    if (params.networkApprovalContext) fields.push(JSON.stringify(params.networkApprovalContext))
    const action = method.includes('fileChange') ? 'Codex 请求修改文件' : 'Codex 请求执行命令'
    const allowed = await approve([action, ...fields].filter(Boolean).join('\n'))
    result = { decision: allowed ? 'accept' : 'decline' }
  } else if (method === 'item/permissions/requestApproval') {
    const allowed = await approve(['Codex 请求临时权限', params.reason, JSON.stringify(params.permissions)].filter(Boolean).join('\n'))
    result = { permissions: allowed ? params.permissions : {}, scope: 'turn' }
  } else if (method === 'mcpServer/elicitation/request') {
    // A boolean consent cannot stand in for answers to an MCP form.
    const needsInput = params.mode !== 'form' || Object.keys(params.requestedSchema?.properties || {}).length > 0
    const allowed = !needsInput && await approve([params.serverName, params.message].filter(Boolean).join('\n'))
    result = { action: allowed ? 'accept' : 'decline', content: allowed ? {} : null }
  } else if (method === 'item/tool/requestUserInput') {
    result = { answers: {} }
  } else {
    send({ id, error: { code: -32601, message: 'Client does not support ' + method } })
    return
  }
  send({ id, result })
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png'
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return null
}

async function existingImage(file, allowedDirectories) {
  const canonical = await realpath(file)
  if (!allowedDirectories.some(directory => isInside(directory, canonical))) throw new Error('图片路径超出本次交付目录。')
  const handle = await open(canonical, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > maxImageBytes) throw new Error('图片文件无效或超过 64 MiB。')
    const header = Buffer.alloc(12)
    await handle.read(header, 0, header.length, 0)
    if (!imageFormat(header)) throw new Error('输出文件不是有效的 PNG、JPEG 或 WebP 图片。')
    return canonical
  } finally {
    await handle.close()
  }
}

async function collectImage(item, cwd, requestedFile) {
  try {
    return await existingImage(requestedFile, [cwd])
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let bytes
  if (item?.savedPath) {
    const generated = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'generated_images')
    const allowed = [cwd]
    try { allowed.push(await realpath(generated)) } catch (error) { if (error.code !== 'ENOENT') throw error }
    try {
      const source = await existingImage(item.savedPath, allowed)
      if (isInside(cwd, source)) return source
      bytes = await readFile(source)
    } catch (error) {
      if (error.code !== 'ENOENT' || !item.result) throw error
    }
  }
  if (!bytes && item?.result) {
    const payload = item.result.replace(/^data:image\/(?:png|jpeg|webp);base64,/i, '')
    if (payload.length > 4 * Math.ceil(maxImageBytes / 3)) throw new Error('生成的图片过大。')
    bytes = Buffer.from(payload, 'base64')
  }
  const format = bytes && imageFormat(bytes)
  if (!format) throw new Error('Codex 没有交付可读取的图片，请检查 CLI 图像生成能力后重试。')
  const output = path.join(cwd, 'art-' + randomUUID() + '.' + format)
  await writeFile(output, bytes, { flag: 'wx' })
  return output
}

// The old app server may still be releasing its writer after unsubscribe.
// Allow six seconds of backoff in total before creating a separate history.
const writerBackoffMs = [400, 800, 1600, 3200]

// A short prompt may depend on the previous thread. Never fall back to it if
// reconstructing the full prompt failed, or retry a turn already in progress.
async function rebuildPrompt(recoveryPrompt, signal) {
  signal.throwIfAborted()
  const text = await recoveryPrompt()
  signal.throwIfAborted()
  if (typeof text !== 'string' || !text.trim()) throw new Error('未能重建本轮上下文，任务尚未提交。')
  return text
}

// Recovery belongs here, before any turn is submitted. Retrying a turn after an ambiguous
// transport failure could repeat commands or generate a second image.
async function acquireThread(client, threadId, options, {signal, onEvent, recoverFromTranscript, startThread, timing}) {
  signal.throwIfAborted()
  if (!threadId) return startThread()
  const params = { ...options, threadId }
  const writerBusy = error => /already has an active writer/i.test(error.message)
  const missingThread = error => /(?:thread|rollout|session).*(?:not found|missing|does not exist)|no rollout found|unknown thread/i.test(error.message)
  for (let attempt = 0; attempt <= writerBackoffMs.length; attempt++) {
    signal.throwIfAborted()
    try {
      const session = await client.request('thread/resume', params)
      timing.sessionMode = 'resume'
      return session
    }
    catch (error) {
      signal.throwIfAborted()
      if (recoverFromTranscript && error.rpcCode !== -32601 && missingThread(error)) {
        await onEvent('原会话不存在，将用工作站保存的任务记录重建上下文')
        signal.throwIfAborted()
        return startThread()
      }
      if (!writerBusy(error)) throw error
      timing.writerConflicts = attempt + 1
      if (attempt === writerBackoffMs.length) break
      if (attempt === 0) await onEvent('原会话正在释放写入权，稍后重连')
      await delay(writerBackoffMs[attempt], undefined, { signal })
    }
  }
  await onEvent('原会话仍被占用，已尝试续接 ' + (writerBackoffMs.length + 1) + ' 次，正在从历史记录创建分支')
  signal.throwIfAborted()
  try {
    const session = await client.request('thread/fork', params)
    timing.sessionMode = 'fork'
    timing.forkFrom = threadId
    return session
  }
  catch (error) {
    signal.throwIfAborted()
    if (!recoverFromTranscript || (!writerBusy(error) && !missingThread(error) && error.rpcCode !== -32601)) throw error
    await onEvent('无法创建历史分支，将从会议记录和交接文件重建本轮上下文')
    signal.throwIfAborted()
    return startThread()
  }
}

// A resumed thread can remember the previous turn's overrides. Resolve inherited values
// against the CLI configuration for this work directory before replacing those overrides.
async function codexTurnSettings(client, directory, threadId, settings) {
  if (!settings || (!threadId && !settings.model && !settings.reasoningEffort)) return {}
  let { model, reasoningEffort } = settings
  if (model && reasoningEffort) return { model, effort: reasoningEffort }
  const { config } = await client.request('config/read', { cwd: directory })
  model ||= config.model
  let option = model && modelCatalog().codex.find(m => m.id === model)
  if (!model || (!option && !reasoningEffort && !config.model_reasoning_effort)) {
    let cursor
    do {
      const page = await client.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) })
      const match = page.data.find(m => model ? m.model === model : m.isDefault)
      if (match) {
        model = match.model
        option = { defaultEffort: match.defaultReasoningEffort, efforts: match.supportedReasoningEfforts.map(e => ({id:e.reasoningEffort})) }
        break
      }
      cursor = page.nextCursor
    } while (cursor)
  }
  if (reasoningEffort && option && !option.efforts.some(e => e.id === reasoningEffort)) throw new Error('当前 CLI 默认模型不支持所选推理强度')
  if (!reasoningEffort) {
    const inherited = config.model_reasoning_effort
    reasoningEffort = inherited && (!option || option.efforts.some(e => e.id === inherited)) ? inherited : option?.defaultEffort
  }
  return { ...(model ? { model } : {}), ...(reasoningEffort ? { effort: reasoningEffort } : {}) }
}

async function runCodex({ threadId, cwd, prompt, signal, onEvent, onDelta, onThread, art, approve, unattended, inputImages, outputSchema, recoverFromTranscript, recoveryPrompt, settings, onSteer, readOnly, terminalSandbox, workerId, meetingSession, onHealthProbe, onActivity, onTiming, unityBuild }) {
  const start = performance.now()
  const timing = { toolCount:0, toolMs:0 }
  const tools = new Map()
  let submitted, rollout
  const directory = await realpath(cwd)
  const attachments = []
  for (const file of inputImages) {
    if (!path.isAbsolute(file)) throw new Error('图像输入需要工位内的绝对路径。')
    const staged = await existingImage(file, [path.join(directory, '.inputs')])
    attachments.push({ type: 'localImage', path: staged, detail: 'high' })
  }
  const imageFile = path.join(directory, 'art-' + randomUUID() + '.png')
  const messages = new Map()
  const completed = Promise.withResolvers()
  completed.promise.catch(() => {})
  let imageItem
  let activeTurn
  let acquiredId
  let streamedItem
  const accumulated = new Map()
  const unavailableTools = new Set()
  let notifications = Promise.resolve()
  const {pool, roomId, topic, prefix, direct, history} = meetingSession || {}
  const sandbox = codexSandboxMode(readOnly, terminalSandbox)
  const canBuild = !readOnly && !art && typeof unityBuild === 'function'
  const key = JSON.stringify([roomId, topic, workerId, directory, sandbox, unattended, settings, codexBinary(), process.env.CODEX_HOME, canBuild])
  const warm = threadId && pool ? await pool.take(threadId, key, timing) : undefined
  timing.warm = Boolean(warm)
  if (warm) timing.sessionMode = 'warm'
  timing.acquireMs = elapsed(start)
  let sandboxType = warm?.sandboxType
  let prefixHash
  let reusable = false
  let submitting = false
  let terminalSeen = false
  const turnReady = Promise.withResolvers()
  let nativeBuild = canBuild && warm?.nativeBuild !== false
  const buildCalls = new Set()
  let building = false
  async function handleBuild({ id, params }, send) {
    const reply = value => send({id, result:{success:value.ok, contentItems:[{type:'inputText', text:JSON.stringify(value)}]}})
    const deny = () => reply({ok:false, error:'本次工具调用无效或不可用。'})
    const active = () => submitting && !terminalSeen && !signal.aborted && !client.closed
    if (!nativeBuild || sandboxType === 'readOnly' || !active() || !threadId || params?.threadId !== threadId) return deny()
    const { callId, arguments:args } = params
    if (params.tool !== unityBuildTool.name || params.namespace != null || typeof callId !== 'string' || !callId.trim() ||
        !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return deny()
    // A server request may race the turn/start reply or follow a queued
    // turn/completed. Do not queue a second build behind an active one.
    await notifications
    const expected = await turnReady.promise
    if (!active()) return
    if (!expected || params.turnId !== expected || buildCalls.has(callId)) return deny()
    buildCalls.add(callId)
    if (building) return deny()
    building = true
    onActivity?.()
    let result = {ok:false, error:'Unity 构建工具执行失败。'}
    try {
      const {ok, error, output, executable, summary, exitCode, sourceHash} = await unityBuild({})
      if (typeof ok === 'boolean') result = {ok, error, output, executable, summary, exitCode, sourceHash}
    } catch { /* Do not forward exception text, paths or logs. */ }
    finally { building = false }
    if (active()) {
      onActivity?.()
      reply(result)
    }
  }
  function handleMessage(message, send) {
    const { method, params } = message
    if (message.id != null) {
      if (method === 'item/tool/call') return handleBuild(message, send)
      // An approval must never escape into the next employee request.
      if (unattended || !submitting || signal.aborted) return handleServerRequest(message, send, denyApproval)
      if (!warm) return handleServerRequest(message, send, approve)
      return turnReady.promise.then(id => {
        const current = id && submitting && !signal.aborted && params?.threadId === threadId && params.turnId === id
        return handleServerRequest(message, send, current ? approve : denyApproval)
      })
    }
    if (!submitting || !threadId || params?.threadId !== threadId) return
    notifications = notifications.then(async () => {
      // A notification can precede the RPC reply, or belong to the last turn.
      const expected = await turnReady.promise
      const id = params.turnId ?? params.turn?.id
      if (!expected || (id && expected !== id) || (warm && !id)) return
      if (method?.startsWith('item/') || method === 'turn/completed') onActivity?.()
      if (method === 'item/started') {
        const {type, id} = params.item
        if (['commandExecution','fileChange','imageGeneration','mcpToolCall','dynamicToolCall','webSearch','imageView'].includes(type)) {
          timing.firstToolMs ??= elapsed(submitted)
          timing.toolCount++
          tools.set(id, performance.now())
        }
        const labels = { commandExecution: '正在执行命令', fileChange: '正在修改文件', imageGeneration: '正在生成图片' }
        if (labels[params.item.type]) await onEvent(labels[params.item.type])
      }
      if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
        if (params.delta) timing.firstTextMs ??= elapsed(submitted)
        accumulated.set(params.itemId, (accumulated.get(params.itemId) || '') + params.delta)
        if (onDelta) {
          const separator = streamedItem && streamedItem !== params.itemId ? '\n\n' : ''
          await onDelta(separator + params.delta)
        }
        streamedItem = params.itemId
      }
      if (method === 'item/completed') {
        const item = params.item
        if (tools.has(item.id)) {
          timing.toolMs += Number.isSafeInteger(item.durationMs) && item.durationMs >= 0 ? item.durationMs : elapsed(tools.get(item.id))
          tools.delete(item.id)
        }
        if (item.type === 'agentMessage' && item.text) timing.firstTextMs ??= elapsed(submitted)
        if (item.type === 'commandExecution' || item.type === 'fileChange') {
          const command = item.type === 'commandExecution'
          const label = command ? '命令执行' : '文件修改'
          const exit = command && Number.isSafeInteger(item.exitCode) ? item.exitCode : null
          const declined = item.status === 'declined'
          if (declined || item.status === 'failed' || (exit !== null && exit !== 0)) {
            // Inspect only failed tool diagnostics. Never publish commands, file
            // paths, patches or output, or infer failure from the model's prose.
            const diagnostics = [item.aggregatedOutput, item.error?.message ?? item.error, item.failure?.message ?? item.failure]
            const unavailable = !declined && diagnostics.some(text => typeof text === 'string' && isProvisioningFailure(text))
            if (unavailable) unavailableTools.add(item.type)
            const reason = unavailable ? '运行环境不可用' : declined ? '未获批准' : exit !== null ? '退出码 ' + exit : ''
            await onEvent(label + '失败' + (reason ? '（' + reason + '）' : ''))
          } else if ((item.status === 'completed' || exit === 0) && unavailableTools.delete(item.type)) {
            await onEvent(label + '已恢复')
          }
        }
        if (item.type === 'agentMessage' && item.text) messages.set(item.id, { text: item.text, phase: item.phase })
        if (item.type === 'imageGeneration' && !item.failure) imageItem = item
      }
      if (method === 'turn/completed') {
        timing.turnMs = elapsed(submitted)
        const ttft = params.turn.timeToFirstTokenMs
        if (Number.isSafeInteger(ttft) && ttft >= 0) timing.firstTokenMs = ttft
        terminalSeen = true
        if (building && !signal.aborted) {
          // Closing the connection lets the owner cancel the build. A meeting
          // retry could otherwise approve or publish a second copy.
          completed.reject(Object.assign(new Error('Unity 构建结果尚未确认，Codex 回合已提前结束。'), {unconfirmedTurn:true}))
        } else if (params.turn.status === 'completed') completed.resolve()
        else completed.reject(new Error(params.turn.error?.message || 'Codex 回合已中断。'))
      }
    })
    return notifications
  }
  const cliStart = performance.now()
  const client = warm?.client || startCodex(directory, handleMessage)
  onHealthProbe?.(() => client.connected)
  if (warm) client.listen(handleMessage)
  const generation = client.compactions
  const aborted = Promise.withResolvers()
  aborted.promise.catch(() => {})
  function cancel() {
    if (activeTurn && threadId) {
      try { client.send({ id: 'interrupt', method: 'turn/interrupt', params: { threadId, turnId: activeTurn } }) } catch {}
    }
    aborted.reject(signal.reason || new Error('已取消。'))
  }
  signal.addEventListener('abort', cancel, { once: true })
  // Resume and fork inherit the original thread's tools. Older servers can
  // still use the text protocol. Retry only an explicit option rejection.
  async function requestWithTools(method, defaults, extra) {
    if (nativeBuild) {
      try { return await client.request(method, {...defaults, ...extra}) }
      catch (error) {
        signal.throwIfAborted()
        if (![-32600, -32601, -32602].includes(error.rpcCode) || !/dynamic[_ ]?tools|experimental[_ ]?api/i.test(error.message)) throw error
        nativeBuild = false
        await onEvent('当前 Codex CLI 不支持原生构建工具，改用工作站文本协议')
        signal.throwIfAborted()
      }
    }
    return client.request(method, defaults)
  }
  async function execute() {
    signal.throwIfAborted()
    if (!warm) {
      await requestWithTools('initialize', {
        clientInfo: { name: 'alaya', title: 'Alaya', version: VERSION },
        capabilities: { experimentalApi: false }
      }, { capabilities: { experimentalApi: true } })
      client.send({ method: 'initialized' })
      timing.initMs = elapsed(cliStart)
      if (process.platform === 'win32') {
        signal.throwIfAborted()
        const probe = performance.now()
        let checked
        try { checked = await checkCodexRuntime(client, directory, readOnly, terminalSandbox) }
        finally { timing.checkMs = elapsed(probe) }
        signal.throwIfAborted()
        const label = sandbox === 'danger-full-access' ? '进程' : '沙箱进程'
        await onEvent(checked ? 'Codex Windows ' + label + '启动自检通过' : '当前 Codex CLI 未提供' + label + '启动自检接口，继续执行本轮任务')
      }
    }
    const threadStart = performance.now()
    rollout = warm?.rollout
    const modelOptions = await codexTurnSettings(client, directory, threadId, settings)
    const options = { cwd: directory, sandbox, approvalPolicy: unattended ? 'never' : 'on-request', approvalsReviewer: 'user' }
    if (modelOptions.model) options.model = modelOptions.model
    if (modelOptions.effort) options.config = { model_reasoning_effort: modelOptions.effort }
    let lostHistory = false
    if (!warm) {
      const startThread = async () => {
        // A successful resume or fork retains history, even with a new ID.
        lostHistory = Boolean(threadId)
        const session = await requestWithTools('thread/start', options, {dynamicTools:[unityBuildTool]})
        timing.sessionMode = lostHistory ? 'rebuild' : 'new'
        return session
      }
      const session = await acquireThread(client, threadId, options, {signal, onEvent, recoverFromTranscript, startThread, timing})
      threadId = session?.thread?.id
      if (typeof threadId !== 'string' || !threadId.trim()) throw new Error('Codex 未返回有效的会话 ID，任务尚未提交。')
      rollout = session.thread.path
      sandboxType = session.sandbox?.type
    }
    timing.threadMs = elapsed(threadStart)
    acquiredId = threadId
    await onEvent(codexSandboxStatus(sandbox, sandboxType))
    if (lostHistory && recoveryPrompt) prompt = await rebuildPrompt(recoveryPrompt, signal)
    prefixHash = prefix && prompt.startsWith(prefix) ? createHash('sha256').update(prefix).digest('hex') : null
    await onThread(threadId)
    signal.throwIfAborted()
    if (warm) {
      const unchanged = prefixHash && warm.prefixHash === prefixHash && warm.generation === client.compactions
      if (unchanged) {
        let body = prompt.slice(prefix.length)
        if (direct && history && body.startsWith(history)) body = body.slice(history.length)
        prompt = '沿用上轮岗位、项目和有效规范。\n' + body
      }
      await onEvent((direct ? '已沿用当前对话的工位连接' : '已沿用本会议的工位连接') + (unchanged ? '及未变的岗位资料' : ''))
    }
    const instruction = art ? '$imagegen\n' + prompt + '\n请使用内置图像生成功能生成一张成品图，将得到的 PNG 保存或复制到本轮工位文件：' + imageFile + '。如果工具直接返回原图但无法复制，工作站也可以接收图像生成事件中的图片。' : prompt
    await onEvent(art ? '已派给 Codex 美术工位' : 'Codex 工位已开始工作')
    signal.throwIfAborted()
    const turn = { threadId, ...modelOptions, input: [{ type: 'text', text: instruction }, ...attachments] }
    if (outputSchema !== undefined) turn.outputSchema = outputSchema
    timing.promptChars = instruction.length
    timing.readyMs = elapsed(start)
    submitted = performance.now()
    submitting = true
    const started = await client.request('turn/start', turn)
    activeTurn = started.turn.id
    turnReady.resolve(activeTurn)
    onSteer?.(async text => {
      const accepted = await client.request('turn/steer', {
        threadId, expectedTurnId:activeTurn, input:[{type:'text',text}]
      }, 10000)
      return accepted.turnId === activeTurn
    })
    await completed.promise
    signal.throwIfAborted()
    // A completed model turn does not prove a blocked tool ever ran.
    if (unavailableTools.size) throw runtimeUnavailable()
    const entries = [...messages.values()]
    const finals = entries.filter(entry => entry.phase === 'final_answer')
    const text = (finals.length ? finals : entries).map(entry => entry.text).join('\n\n') || [...accumulated.values()].join('\n\n')
    if (onDelta && !streamedItem && text) await onDelta(text)
    const result = { text, threadId }
    if (typeof unityBuild === 'function' && sandboxType === 'readOnly') result.unityBuildBlocked = true
    if (art) result.imagePaths = [await collectImage(imageItem, directory, imageFile)]
    return result
  }
  try {
    const result = await Promise.race([execute(), client.ended, aborted.promise])
    reusable = true
    return result
  } catch (error) {
    // The meeting scheduler normally retries a failed step once. A dropped
    // connection after submission is ambiguous, so never start a second copy.
    if (pool && submitting && !terminalSeen && !signal.aborted && error.rpcCode == null) {
      throw Object.assign(new Error(error.message + '。已提交的回合结果未确认，请核对记录后再重试。', {cause:error}), {unconfirmedTurn:true})
    }
    throw error
  } finally {
    submitting = false
    turnReady.resolve(null)
    signal.removeEventListener('abort', cancel)
    onSteer?.(null)
    onHealthProbe?.(null)
    const parked = reusable && !signal.aborted && acquiredId && pool?.park({
      client, roomId, threadId:acquiredId, key, prefixHash, generation, sandboxType, rollout, workerId, topic, nativeBuild
    })
    if (!parked) await closeCodex(client, acquiredId || warm?.threadId)
    if (onTiming) {
      // Different CLI releases may send more than one signal per compaction.
      timing.compacted = client.compactions !== generation
      if (terminalSeen && timing.firstTokenMs == null) timing.firstTokenMs = await firstTokenMs(rollout, acquiredId, activeTurn)
      onTiming({...timing, agentMs:elapsed(start)})
    }
  }
}

export async function runAgent({ engine, workerId, threadId, cwd, prompt, onSteer, readOnly=false, terminalSandbox=true, signal = new AbortController().signal, onEvent = noEvent, onDelta, onThread = noEvent, art = false, approve = denyApproval, unattended = false, inputImages = [], outputSchema, recoverFromTranscript = false, recoveryPrompt, model, reasoningEffort, deepseekConfig, meetingSession, geminiSettings, managedTimeout, onActivity, onHealthProbe, onTiming, unityBuild }) {
  signal.throwIfAborted()
  if (!prompt?.trim()) throw new Error('任务内容不能为空。')
  const settings = model !== undefined || reasoningEffort !== undefined ? normalizeModelSettings(engine, { model, reasoningEffort }) : undefined
  if (engine === 'codex') return runCodex({ workerId, threadId, onSteer, readOnly, terminalSandbox, cwd, prompt, signal, onEvent, onDelta, onThread, art, approve, unattended, inputImages, outputSchema, recoverFromTranscript, recoveryPrompt, settings, meetingSession, onActivity, onHealthProbe, onTiming, unityBuild })
  if (inputImages.length) throw new Error('当前图像输入需要 Codex CLI。')
  if (engine === 'gemini' && !art) {
    const options={readOnly,cwd,prompt,signal,onEvent,onDelta,onThread,outputSchema,...settings,
      geminiSettings:geminiSettings && withUserRestrictions(geminiSettings),managedTimeout,onActivity,onHealthProbe}
    try { return await runGemini({...options,threadId}) }
    catch (error) {
      if (!recoverFromTranscript || !error.missingConversation) throw error
      signal.throwIfAborted()
      await onEvent('Gemini 会话已不存在，使用已保存的工作记录重新开始')
      if (recoveryPrompt) options.prompt = await rebuildPrompt(recoveryPrompt, signal)
      return runGemini(options)
    }
  }
  if (outputSchema) throw new Error('结构化输出需要 Codex CLI 或 Antigravity CLI。')
  if (engine === 'deepseek' && !art) return runDeepSeek({ prompt, signal, onEvent, onDelta, deepseekConfig, ...settings })
  throw new Error(art ? '美术工位需要使用 Codex CLI。' : '不支持此员工引擎。')
}

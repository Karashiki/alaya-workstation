import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { allowedModel, engines, isApi, getEngine } from './providers.mjs'
import { runProviderApi } from './provider-api.mjs'
import { cliReady, runProviderCli } from './provider-cli.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { antigravityBinary, codexBinary, codexEnvironment, defaultDeepSeekModel, modelCatalog, normalizeModelSettings } from './models.mjs'
import { runGemini, runGeminiChat } from './antigravity.mjs'
import { VERSION } from './version.mjs'
import { imageFormat } from './visual-inputs.mjs'
import { withUserRestrictions } from './worker-policy.mjs'
import { elapsed, firstTokenMs } from './run-timing.mjs'
import { closeCodex } from './meeting-sessions.mjs'
import { unityBuildTool } from './unity-tool.mjs'
import { desktopApprovalPolicy, desktopRequest } from './computer-use.mjs'
import { checkCodexRuntime, codexSandboxMode, codexSandboxStatus, createCodexTemp, isProvisioningFailure, runtimeUnavailable } from './codex-runtime.mjs'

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
  const ready = {model:defaultDeepSeekModel()}
  for (const driver of engines()) {
    const {engine} = driver
    if (engine === 'codex') ready[engine] = cliAvailable(codexBinary())
    else if (engine === 'gemini') ready[engine] = cliAvailable(antigravityBinary())
    else if (driver.mode === 'cli') ready[engine] = cliReady(engine)
    else ready[engine] = Boolean(driver.keyOptional || (driver.baseUrl && process.env[driver.env+'_API_KEY']?.trim()))
  }
  return ready
}

// A process owns one subscribed thread. Between turns detach every
// callback (including approvals) while retaining the subscription briefly.
function startCodex(cwd, onMessage, localTools, disableSearch) {
  const args = ['app-server', '--listen', 'stdio://', '-c', 'thread_unload_delay_secs=0']
  if (localTools) {
    for (const name of ['apps','plugins','multi_agent','memories']) args.push('-c','features.'+name+'=false')
    if (disableSearch) args.push('-c','web_search="disabled"')
  }
  const temp = createCodexTemp(codexEnvironment())
  let child
  try {
    child = spawn(codexBinary(), args, {
      cwd, windowsHide: true, env: temp.env, stdio: ['pipe', 'pipe', 'pipe']
    })
  } catch (error) {
    temp.discardEmpty()
    throw error
  }
  const pending = new Map()
  const terminal = Promise.withResolvers()
  const exited = Promise.withResolvers()
  terminal.promise.catch(() => {})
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
  child.once('close', code => {
    // A parked connection can serve more turns or die while idle. Only
    // close releases its temp directory. stop() also awaits the cleanup.
    exited.resolve(temp.cleanup())
    const hint = /home directory|CODEX_HOME/i.test(lastDiagnostic) ? '，请检查用户目录和 CODEX_HOME' : ''
    finish(new Error('Codex CLI 已退出（' + code + '）' + hint + '。'))
  })

  function send(message) {
    if (closed || child.stdin.destroyed) throw new Error('Codex CLI 连接已关闭。')
    child.stdin.write(JSON.stringify(message) + '\n')
  }
  function receive(line) {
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
  }

  // Codex frames JSON by LF. readline also splits on U+2028 and U+2029,
  // which are valid inside strings in both live output and replayed history.
  // Decode UTF-8 across chunks and scan only new text, even for large resumes.
  let partial = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('error', finish)
  child.stdout.on('data', chunk => {
    if (closed) return
    let start = 0
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      // JSON.parse accepts the trailing CR of CRLF as whitespace.
      receive(partial + chunk.slice(start, end))
      partial = ''
      if (closed) return
      start = end + 1
    }
    partial += chunk.slice(start)
  })
  child.stdout.on('end', () => {
    if (!closed && partial) receive(partial)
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
    const needsInput = params._meta?.connector_id === 'computer-use' ||
      params.mode !== 'form' || Object.keys(params.requestedSchema?.properties || {}).length > 0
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

async function existingImage(file, allowedDirectories, returnBytes = false) {
  const canonical = await realpath(file)
  if (!allowedDirectories.some(directory => isInside(directory, canonical))) throw new Error('图片路径超出本次交付目录。')
  const handle = await open(canonical, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > maxImageBytes) throw new Error('图片文件无效或超过 64 MiB。')
    const header = Buffer.alloc(12)
    await handle.read(header, 0, header.length, 0)
    if (!imageFormat(header)) throw new Error('输出文件不是有效的 PNG、JPEG 或 WebP 图片。')
    return returnBytes ? await handle.readFile() : canonical
  } finally {
    await handle.close()
  }
}

// Only accept the image-generation event of the current turn. Never treat
// paths or Markdown emitted by the assistant as files the host should read.
async function previewBytes(item, threadId) {
  if (item.result) {
    if (typeof item.result !== 'string') return
    const data = item.result.replace(/^data:image\/(?:png|jpeg|webp);base64,/i, '')
    if (data.length > 4 * Math.ceil(maxImageBytes / 3) || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) return
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length <= maxImageBytes && imageFormat(bytes)) return bytes
    return
  }
  if (typeof item.savedPath !== 'string' || !path.isAbsolute(item.savedPath) || !/^[\w-]{1,160}$/.test(threadId)) return
  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex')
  const root = path.join(await realpath(home), 'generated_images', threadId)
  if (path.relative(root, path.dirname(item.savedPath)) || path.relative(root, await realpath(root))) return
  return existingImage(item.savedPath, [root], true)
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

const missingThread = error => /(?:thread|rollout|session).*(?:not found|missing|does not exist)|no rollout found|unknown thread/i.test(error.message)
function missingBranch(error) {
  if (!Number.isInteger(error.rpcCode) || /permission|access denied|unauthori[sz]ed|forbidden/i.test(error.message)) return false
  return error.rpcCode === -32601 || missingThread(error) ||
    /(?:turn|checkpoint).*(?:not found|missing|does not exist)|no (?:such |matching )?turn|unknown (?:field .?last_?turn_?id|turn)|(?:fork|last_?turn_?id).*(?:unsupported|not supported)/i.test(error.message)
}

// Recovery belongs here, before any turn is submitted. Retrying a turn after an ambiguous
// transport failure could repeat commands or generate a second image.
async function acquireThread(client, threadId, options, {signal, onEvent, recoverFromTranscript, startThread, timing, branchFrom, recoverBranch, verifyBranch}) {
  signal.throwIfAborted()
  // A user-selected branch is never a request to resume the parent or start
  // over from a transcript. Older servers can silently ignore lastTurnId.
  if (branchFrom) {
    const {threadId:parent, turnId} = branchFrom
    let session
    try {
      session = await client.request('thread/fork', {
        ...options, threadId:parent, ...(turnId ? {lastTurnId:turnId} : {})
      })
    } catch (error) {
      signal.throwIfAborted()
      if (!recoverBranch || !missingBranch(error)) throw error
      return recoverBranch()
    }
    signal.throwIfAborted()
    const fork = session?.thread
    if (!fork?.id || typeof fork.id !== 'string' || fork.id.trim() !== fork.id || fork.id === parent ||
        (fork.forkedFromId != null && fork.forkedFromId !== parent)) {
      throw Object.assign(new Error('无法确认 Codex 已创建独立分支，未提交消息。请检查 CLI 版本和原会话。'),{code:'permission'})
    }
    verifyBranch?.(session)
    if (turnId && (!Array.isArray(fork.turns) || fork.turns.at(-1)?.id !== turnId)) {
      if (!recoverBranch) throw new Error('无法确认 Codex 已在所选位置创建独立分支，未提交消息。请检查 CLI 版本和原会话。')
      await client.request('thread/unsubscribe', {threadId:fork.id}, 2000)
      return recoverBranch(fork.id)
    }
    timing.sessionMode = 'fork'
    timing.forkFrom = parent
    return session
  }
  if (!threadId) return startThread()
  const params = { ...options, threadId }
  const writerBusy = error => /already has an active writer/i.test(error.message)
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
async function codexTurnSettings(client, directory, threadId, settings, loaded) {
  if (!settings || (!threadId && !settings.model && !settings.reasoningEffort)) return {}
  let { model, reasoningEffort } = settings
  if (model && reasoningEffort) return { model, effort: reasoningEffort }
  const config = loaded || (await client.request('config/read', { cwd: directory })).config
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
  if (model && !allowedModel(model)) throw new Error('当前 CLI 默认模型不可用，请指定受支持的模型。')
  if (reasoningEffort && option && !option.efforts.some(e => e.id === reasoningEffort)) throw new Error('当前 CLI 默认模型不支持所选推理强度')
  if (!reasoningEffort) {
    const inherited = config.model_reasoning_effort
    reasoningEffort = inherited && (!option || option.efforts.some(e => e.id === inherited)) ? inherited : option?.defaultEffort
  }
  return { ...(model ? { model } : {}), ...(reasoningEffort ? { effort: reasoningEffort } : {}) }
}

// Match tool diagnostics only. A failed assertion or a timeout in application
// code does not prove the browser or display itself is unavailable.
function environmentFailure(item) {
  const diagnostic=[item.aggregatedOutput,item.error?.message,item.failure?.message]
    .filter(x=>typeof x==='string').join(' ');
  if(/(?:GPU process (?:isn't usable|launch failed)|no (?:usable )?display|missing X server|GPU进程不可用)/i.test(diagnostic)) return '显示环境';
  if(/(?:chrome|chromium|msedge|browserType\.launch|浏览器|DevToolsActivePort|DevTools endpoint).{0,80}(?:启动失败|启动超时|无法启动|超时|timed? ?out|timeout|failed to (?:start|launch)|doesn't exist|not found)|failed to launch (?:the )?browser/i.test(diagnostic)) return '浏览器启动';
}

// Exploration has a single persistent workspace. A new, resumed or forked
// thread must confirm its effective policy before it receives any input.
function checkExplorationSession(session, directory) {
  const policy = session?.sandbox
  const same = p => typeof p === 'string' && path.isAbsolute(p) && !path.relative(directory,p)
  const scoped = roots => Array.isArray(roots) && roots.every(same)
  if (policy?.type !== 'workspaceWrite' || policy.networkAccess !== false ||
      !scoped(policy.writableRoots) || policy.excludeTmpdirEnvVar === false || policy.excludeSlashTmp === false ||
      (session.runtimeWorkspaceRoots != null && !scoped(session.runtimeWorkspaceRoots)) ||
      (session.approvalPolicy != null && session.approvalPolicy !== 'never') ||
      !same(session.cwd ?? session.thread?.cwd) || (session.thread?.cwd != null && !same(session.thread.cwd))) {
    throw Object.assign(new Error('Codex 未确认仅允许写入当前探索目录，已停止提交。请检查终端沙箱和工作区配置。'),{code:'permission'})
  }
}

// A handoff can change both permissions and the working directory. Check
// the effective policy before publishing the new thread ID.
function checkHandoffSession(session, directory, approvalPolicy) {
  const policy = session?.sandbox
  const same = p => typeof p === 'string' && path.isAbsolute(p) && !path.relative(directory,p)
  const scoped = roots => Array.isArray(roots) && roots.every(same)
  if (!same(session?.cwd) || (session.runtimeWorkspaceRoots != null && !scoped(session.runtimeWorkspaceRoots)) ||
      (policy?.writableRoots != null && !scoped(policy.writableRoots))) {
    throw Object.assign(new Error('Codex 未确认交接会话的工作目录，未提交消息。'),{code:'permission'})
  }
  const approved = session.approvalPolicy === 'never' || (approvalPolicy === desktopApprovalPolicy &&
    Object.entries(desktopApprovalPolicy.granular).every(([key,value])=>session.approvalPolicy?.granular?.[key] === value))
  if (policy?.type !== 'workspaceWrite' || policy.networkAccess !== false || !approved) {
    throw Object.assign(new Error('Codex 未确认交接会话的工作区写入权限和审批策略，未提交消息。'),{code:'permission'})
  }
}

async function runCodex({ threadId, branchFrom, handoff, explorationWorkspace, lockedDiscussion, attachmentRoot, cwd, prompt, signal, onEvent, onDelta, onThread, art, approve, approveComputerUse, unattended, inputImages, outputSchema, recoverFromTranscript, recoveryPrompt, settings, onSteer, readOnly, terminalSandbox, workerId, meetingSession, onHealthProbe, onActivity, onTiming, unityBuild }) {
  const start = performance.now()
  const timing = { toolCount:0, toolMs:0 }
  const tools = new Map()
  let submitted, rollout
  const directory = await realpath(cwd)
  const attachments = []
  async function attach(files) {
    attachments.length = 0
    for (const file of files) {
      if (!path.isAbsolute(file)) throw new Error('图像输入需要工位内的绝对路径。')
      const staged = await existingImage(file, [attachmentRoot || path.join(directory, '.inputs')])
      attachments.push({ type: 'localImage', path: staged, detail: 'high' })
    }
  }
  await attach(inputImages)
  const imageFile = path.join(directory, 'art-' + randomUUID() + '.png')
  const messages = new Map()
  const completed = Promise.withResolvers()
  completed.promise.catch(() => {})
  let imageItem, batchTimer, generatedCount=0
  const generatedHashes=new Set()
  const previews=[]
  let previewSize=0
  let activeTurn
  let acquiredId
  let streamedItem
  const accumulated = new Map()
  const unavailableTools = new Set()
  let lastFailure, packageCalls=0
  const warned=new Set()
  let notifications = Promise.resolve()
  const restricted = explorationWorkspace || lockedDiscussion
  const compact = meetingSession?.compactTools === true
  // Keep native tools and skills stable when only the write policy changes.
  // Plugin and MCP processes may have independent filesystem permissions.
  const localTools = restricted || compact || (meetingSession?.isTopic && meetingSession.externalTools !== true)
  if (restricted && threadId) await meetingSession?.pool?.releaseThread?.(threadId)
  const {pool, roomId, topic, prefix, direct, history} = restricted ? {} : meetingSession || {}
  const sandbox = codexSandboxMode(readOnly, terminalSandbox)
  const canBuild = !readOnly && !art && typeof unityBuild === 'function'
  const canUseDesktop = !localTools && !readOnly && !art && typeof approveComputerUse === 'function'
  const key = JSON.stringify([roomId, topic, workerId, directory, sandbox, unattended, settings, codexBinary(), process.env.CODEX_HOME, canBuild, canUseDesktop, !!localTools])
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
  // A steer is scoped to this turn. Do not cancel the entire job and lose files.
  async function remind(turnId,reason,text,batch=false) {
    if (warned.has(reason) || signal.aborted || terminalSeen) return
    warned.add(reason)
    let delivered=false
    try {
      const reply=await client.request('turn/steer',{threadId,expectedTurnId:turnId,input:[{type:'text',text}]},5000)
      delivered=reply.turnId===turnId
    } catch { /* The turn may have just ended. Never retry the model request. */ }
    await onEvent(reason+(delivered?(batch?'，已提醒画师保存并交付当前批次':'，已通知员工核对范围并停止重复排障'):'，未确认止损提示送达'))
  }
  function finishBatch(id,reason) {
    clearTimeout(batchTimer)
    return remind(id,reason,'请立即收尾本批次。停止发起新的图片生成，保存并检查已有成套文件，汇报完成项、未完成项及续作位置，交由主持人派发下一批。',true)
  }
  let nativeBuild = canBuild && warm?.nativeBuild !== false
  let desktopApi = canUseDesktop && warm?.desktopApi !== false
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
  const desktopRequests = new Map()
  function cancelDesktopRequests() {
    for (const request of desktopRequests.values()) request.abort()
    desktopRequests.clear()
  }
  async function handleDesktop({ id, params }, send) {
    const target = desktopRequest(params)
    const valid = () => desktopApi && target && submitting && !terminalSeen && !signal.aborted &&
      params.threadId === threadId && !!params.turnId
    const reply = accepted => send({id, result:{action:accepted ? 'accept' : 'decline', content:accepted ? {} : null}})
    if (!valid()) return reply(false)
    if (desktopRequests.has(id)) return
    const controller = new AbortController()
    desktopRequests.set(id, controller)
    try {
      // A server request can arrive before the turn/start response. A canceled
      // or already resolved request must never authorize a later turn.
      await notifications
      const expected = await turnReady.promise
      const current = () => valid() && params.turnId === expected && !controller.signal.aborted
      const allowed = current() && await approveComputerUse(target, controller.signal)
      if (!controller.signal.aborted && !client.closed) reply(current() && allowed === true)
    } finally {
      if (desktopRequests.get(id) === controller) desktopRequests.delete(id)
    }
  }
  function handleMessage(message, send) {
    const { method, params } = message
    if (method === 'serverRequest/resolved' && params?.threadId === threadId) {
      desktopRequests.get(params.requestId)?.abort()
      return
    }
    if (message.id != null) {
      if (method === 'item/tool/call') return handleBuild(message, send)
      if (method === 'mcpServer/elicitation/request' && params?._meta?.connector_id === 'computer-use') {
        return handleDesktop(message, send)
      }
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
      if (method?.startsWith('item/')) {
        if(method.endsWith('Delta') && params.delta) onActivity?.({type:'stream',label:'正在处理工具输出'})
        else onActivity?.({type:'pulse'})
      }
      if (method === 'item/started') {
        const {type, id} = params.item
        if (['commandExecution','fileChange','imageGeneration','mcpToolCall','dynamicToolCall','webSearch','imageView'].includes(type)) {
          timing.firstToolMs ??= elapsed(submitted)
          timing.toolCount++
          tools.set(id, performance.now())
        }
        const labels = { commandExecution: '正在执行命令', fileChange: '正在修改文件', imageGeneration: '正在生成图片' }
        if (labels[type]) {
          const long=type==='imageGeneration' || type==='commandExecution' && /\b(unity|msbuild|dotnet|gradle|cmake|pytest|build|test|compile|cargo|ffmpeg)\b/i.test(params.item.command || '')
          onActivity?.({type:'start',label:labels[type],long})
          await onEvent(labels[type])
        }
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
        const failed=item.status==='failed' || item.status==='declined' || !!item.failure || !!item.exitCode
        if(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','imageView'].includes(item.type)) {
          const evidence=[item.command,item.tool,item.arguments,item.changes,item.query,item.path,item.aggregatedOutput,item.error,item.result]
          const key=evidence.some(Boolean)?createHash('sha256').update(JSON.stringify([item.type,item.exitCode,item.status,...evidence])).digest('hex'):null
          onActivity?.({type:'tool',key,failed,label:failed?'工具操作失败':'已完成工具操作'})
        }
        if(item.type==='imageGeneration' && failed) onActivity?.({type:'tool',failed,key:'image-failed',label:'图片生成失败'})
        // Wrapped tools sometimes report success even when the nested browser
        // cannot start. A scope reminder must not assert that the test failed.
        if (meetingSession?.phase==='package' && !readOnly && !direct &&
          ['commandExecution','mcpToolCall','dynamicToolCall','customToolCall'].includes(item.type) &&
          ++packageCalls===12 && !warned.size) {
          await remind(expected,'打包已调用工具 12 次','核对本次打包范围。若已验证解压、依赖和路径，请交付。仅在明确要求时继续实测。同类环境故障已出现两次时停止该项排障，列出未验项，保留现有成果。')
        }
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
          if(command && exit===0 && item.status!=='failed') lastFailure=undefined
          if (declined || item.status === 'failed' || (exit !== null && exit !== 0)) {
            // Inspect only failed tool diagnostics. Never publish commands, file
            // paths, patches or output, or infer failure from the model's prose.
            const diagnostics = [item.aggregatedOutput, item.error?.message ?? item.error, item.failure?.message ?? item.failure]
            const unavailable = !declined && diagnostics.some(text => typeof text === 'string' && isProvisioningFailure(text))
            if (unavailable) unavailableTools.add(item.type)
            if (command && roomId && !direct && !readOnly && !declined && !unavailable) {
              const fault=environmentFailure(item)
              if (fault && lastFailure===fault) {
                await remind(expected,fault+'连续失败',fault+'连续失败两次。停止这项环境排障，保留成果，报告未验证项和依据，仅继续无关工作。')
              }
              lastFailure=fault
            }
            const reason = unavailable ? '运行环境不可用' : declined ? '未获批准' : exit !== null ? '退出码 ' + exit : ''
            await onEvent(label + '失败' + (reason ? '（' + reason + '）' : ''))
          } else if ((item.status === 'completed' || exit === 0) && unavailableTools.delete(item.type)) {
            await onEvent(label + '已恢复')
          }
        }
        if (item.type === 'agentMessage' && item.text) messages.set(item.id, { text: item.text, phase: item.phase })
        if (item.type === 'imageGeneration' && !failed) {
          if (meetingSession?.isTopic && !art) {
            if (id !== expected || item.status !== 'completed') return
            const bytes = previews.length < 8 && await previewBytes(item,threadId).catch(()=>null)
            if (!bytes || previewSize + bytes.length > maxImageBytes) {
              await onEvent('未收到有效预览图或已超过本轮图片上限，已跳过。')
              return
            }
            const hash = createHash('sha256').update(bytes).digest('hex')
            if (generatedHashes.has(hash)) return
            generatedHashes.add(hash)
            previews.push(bytes)
            previewSize += bytes.length
            onActivity?.({type:'artifact',label:'已生成预览图'})
            return
          }
          imageItem = item
          onActivity?.({type:'artifact',label:'已生成图片'})
          if(typeof item.result==='string' && item.result.length) {
            const raw=item.result.replace(/^data:image\/(?:png|jpeg|webp);base64,/i,'')
            generatedHashes.add(createHash('sha256').update(raw,'base64').digest('hex'))
          }
          if(art && (meetingSession?.batchArt || meetingSession?.batchMinutes) && ++generatedCount===8) await finishBatch(expected,'本批已生成 8 张图')
        }
      }
      if (method === 'turn/completed') {
        timing.turnMs = elapsed(submitted)
        const ttft = params.turn.timeToFirstTokenMs
        if (Number.isSafeInteger(ttft) && ttft >= 0) timing.firstTokenMs = ttft
        terminalSeen = true
        cancelDesktopRequests()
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
  const client = warm?.client || startCodex(directory, handleMessage, localTools, explorationWorkspace || meetingSession?.exploration || (!meetingSession?.isTopic && !compact))
  onHealthProbe?.(() => client.connected)
  if (warm) client.listen(handleMessage)
  const generation = client.compactions
  const aborted = Promise.withResolvers()
  aborted.promise.catch(() => {})
  function cancel() {
    cancelDesktopRequests()
    if (activeTurn && threadId) {
      try { client.send({ id: 'interrupt', method: 'turn/interrupt', params: { threadId, turnId: activeTurn } }) } catch {}
    }
    aborted.reject(signal.reason || new Error('已取消。'))
  }
  signal.addEventListener('abort', cancel, { once: true })
  // Resume and fork inherit the original thread's tools. Older servers can
  // still use the text protocol. Retry only an explicit option rejection.
  async function requestWithTools(method, defaults, extra) {
    // Granular MCP approvals require the experimental handshake even for
    // projects that do not use Unity dynamic tools.
    if (nativeBuild || (method === 'initialize' && desktopApi && unattended)) {
      try { return await client.request(method, {...defaults, ...extra}) }
      catch (error) {
        signal.throwIfAborted()
        if (![-32600, -32601, -32602].includes(error.rpcCode) || !/dynamic[_ ]?tools|experimental[_ ]?api/i.test(error.message)) throw error
        if (method === 'initialize' && desktopApi && unattended) {
          desktopApi = false
          await onEvent('当前 Codex CLI 不支持单独开启电脑操作审批，本次连接不开放电脑操作')
        }
        if (nativeBuild) await onEvent('当前 Codex CLI 不支持原生构建工具，改用工作站文本协议')
        nativeBuild = false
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
    const local = localTools && !warm ? (await client.request('config/read',{cwd:directory})).config : undefined
    const modelOptions = await codexTurnSettings(client, directory, branchFrom?.threadId || threadId, settings, local)
    const approvalPolicy = unattended ? (desktopApi ? desktopApprovalPolicy : 'never') : 'on-request'
    const options = { cwd: directory, sandbox, approvalPolicy, approvalsReviewer: 'user' }
    if (modelOptions.model) options.model = modelOptions.model
    if (modelOptions.effort) options.config = { model_reasoning_effort: modelOptions.effort }
    if (localTools && !warm) {
      // Config tables merge by server name, so an empty table by itself
      // would leave user-configured external tools enabled.
      const mcp_servers = Object.fromEntries(Object.keys(local.mcp_servers || {}).map(name=>[name,{enabled:false}]))
      options.config = {...options.config,mcp_servers}
      if (restricted) options.config.sandbox_workspace_write={
        writable_roots:[],network_access:false,exclude_tmpdir_env_var:true,exclude_slash_tmp:true
      }
    }
    if (handoff) options.config = {...options.config,sandbox_workspace_write:{writable_roots:[],network_access:false}}
    let lostHistory = false
    if (!warm) {
      const startThread = async () => {
        // A successful resume or fork retains history, even with a new ID.
        lostHistory = Boolean(threadId || handoff)
        const session = await requestWithTools('thread/start', options, {dynamicTools:[unityBuildTool]})
        timing.sessionMode = lostHistory ? 'rebuild' : 'new'
        return session
      }
      const verifyBranch = handoff ? s=>checkHandoffSession(s,directory,options.approvalPolicy) : undefined
      // Only an automatic work handoff with a complete replacement
      // brief can recover. Explicit topic branches must keep their boundary.
      const recoverBranch = handoff && recoverFromTranscript && typeof recoveryPrompt === 'function' ? async discarded => {
        signal.throwIfAborted()
        const fresh = await startThread()
        const created = fresh?.thread
        if (typeof created?.id !== 'string' || !created.id.trim() || created.id.trim() !== created.id ||
            created.id === branchFrom.threadId || created.id === discarded || created.forkedFromId || created.turns?.length) {
          throw Object.assign(new Error('Codex 未返回独立的交接会话，未提交消息。'),{code:'permission'})
        }
        verifyBranch(fresh)
        return fresh
      } : undefined
      const session = await acquireThread(client, threadId, options, {signal, onEvent, recoverFromTranscript, startThread, timing, branchFrom, recoverBranch, verifyBranch})
      if (explorationWorkspace) checkExplorationSession(session,directory)
      if ((meetingSession?.isTopic || restricted) && timing.sessionMode === 'resume' && session?.thread?.id !== threadId) {
        throw Object.assign(new Error('Codex 未续接指定会话，尚未提交本轮消息。'),{code:'permission'})
      }
      if (lockedDiscussion && (session?.sandbox?.type !== 'readOnly' || session.sandbox.networkAccess !== false ||
          session.approvalPolicy !== 'never' || !session.cwd || path.relative(directory,session.cwd))) {
        throw Object.assign(new Error('Codex 未确认当前目录的只读沙箱，尚未提交本轮消息。'),{code:'permission'})
      }
      if (meetingSession?.isTopic && sandbox === 'workspace-write' && session?.sandbox?.type !== 'workspaceWrite') {
        throw Object.assign(new Error('Codex 未确认工作区写入权限，尚未提交本轮消息。'),{code:'permission'})
      }
      threadId = session?.thread?.id
      if (typeof threadId !== 'string' || !threadId.trim()) throw new Error('Codex 未返回有效的会话 ID，任务尚未提交。')
      rollout = session.thread.path
      sandboxType = session.sandbox?.type
    }
    timing.threadMs = elapsed(threadStart)
    acquiredId = threadId
    await onEvent(codexSandboxStatus(sandbox, sandboxType))
    if (lostHistory && recoveryPrompt) prompt = await rebuildPrompt(recoveryPrompt, signal)
    if (lostHistory && meetingSession?.freshImages) await attach(meetingSession.freshImages())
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
    const resumeArt=art && meetingSession?.progress
    const instruction = resumeArt ? prompt+'\n优先核对并交付已有成果，仅缺图时生成。' :
      art ? '$imagegen\n' + prompt + '\n请使用内置图像生成功能生成一张成品图，将得到的 PNG 保存或复制到本轮工位文件：' + imageFile + '。如果工具直接返回原图但无法复制，工作站也可以接收图像生成事件中的图片。' : prompt
    await onEvent(art ? '已派给 Codex 美术工位' : 'Codex 工位已开始工作')
    signal.throwIfAborted()
    const turn = { threadId, ...modelOptions, input: [{ type: 'text', text: instruction }, ...attachments] }
    if (outputSchema !== undefined) turn.outputSchema = outputSchema
    timing.promptChars = instruction.length
    timing.readyMs = elapsed(start)
    submitted = performance.now()
    submitting = true
    const started = await client.request('turn/start', turn)
    activeTurn = started?.turn?.id
    if (typeof activeTurn !== 'string' || !activeTurn.trim()) {
      throw Object.assign(new Error('Codex 未返回有效回合 ID，请核对执行结果。'), {unconfirmedTurn:true})
    }
    turnReady.resolve(activeTurn)
    if(art && meetingSession?.batchMinutes && meetingSession.batchMinutes*48_000<=2147483647) {
      batchTimer=setTimeout(()=>finishBatch(activeTurn,'本批接近执行时限').catch(()=>{}),
        Math.max(1,meetingSession.batchMinutes*48_000-elapsed(start)))
      batchTimer.unref()
    }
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
    const result = { text, threadId, turnId:activeTurn }
    if (previews.length) result.previewImages = previews
    if(generatedHashes.size) result.generatedHashes=[...generatedHashes]
    if (typeof unityBuild === 'function' && sandboxType === 'readOnly') result.unityBuildBlocked = true
    // Reused images copied to the workspace are validated by store.collect.
    if (art && (!resumeArt || imageItem)) result.imagePaths = [await collectImage(imageItem, directory, imageFile)]
    return result
  }
  try {
    const result = await Promise.race([execute(), client.ended, aborted.promise])
    reusable = true
    return result
  } catch (error) {
    // The meeting scheduler normally retries a failed step once. A dropped
    // connection after submission is ambiguous, so never start a second copy.
    if ((pool || restricted) && submitting && !terminalSeen && !signal.aborted && error.rpcCode == null) {
      throw Object.assign(new Error(error.message + '。已提交的回合结果未确认，请核对记录后再重试。', {cause:error}), {unconfirmedTurn:true})
    }
    throw error
  } finally {
    submitting = false
    cancelDesktopRequests()
    turnReady.resolve(null)
    clearTimeout(batchTimer)
    signal.removeEventListener('abort', cancel)
    onSteer?.(null)
    onHealthProbe?.(null)
    const parked = reusable && !signal.aborted && acquiredId && pool?.park({
      client, roomId, threadId:acquiredId, key, prefixHash, generation, sandboxType, rollout, workerId, topic, nativeBuild, desktopApi
    })
    if (!parked) await closeCodex(client, acquiredId || warm?.threadId)
    // The last successful image can still be in the driver when the monitor
    // interrupts a turn. Stage it before rollback, never treat it as accepted.
    if (art && !readOnly && imageItem && signal.aborted && ['timeout','stalled','loop','network'].includes(signal.reason?.code)) {
      try { await collectImage(imageItem,directory,imageFile) }
      catch { await onEvent('最后一张图片未能单独取回，已落盘的文件仍按阶段成果处理。') }
    }
    if (onTiming) {
      // Different CLI releases may send more than one signal per compaction.
      timing.compacted = client.compactions !== generation
      if (terminalSeen && timing.firstTokenMs == null) timing.firstTokenMs = await firstTokenMs(rollout, acquiredId, activeTurn)
      onTiming({...timing, agentMs:elapsed(start)})
    }
  }
}

export async function runAgent({ engine, cliWorkspace=false, workerId, threadId, branchFrom, projectChat=false, explorationWorkspace=false, readAttachments=false, attachmentRoot, cwd, prompt, onSteer, readOnly=false, terminalSandbox=true, signal = new AbortController().signal, onEvent = noEvent, onDelta, onThread = noEvent, art = false, approve = denyApproval, approveComputerUse, unattended = false, inputImages = [], outputSchema, recoverFromTranscript = false, recoveryPrompt, model, reasoningEffort, deepseekConfig, meetingSession, geminiSettings, managedTimeout, onActivity, onProgress, onHealthProbe, onTiming, unityBuild }) {
  signal.throwIfAborted()
  if (!prompt?.trim()) throw new Error('任务内容不能为空。')
  const lockedDiscussion = engine === 'codex' && projectChat
  if ((readAttachments || attachmentRoot) && (!lockedDiscussion || explorationWorkspace || art)) {
    throw new Error('附件只读模式仅用于 Codex 项目讨论。')
  }
  if (lockedDiscussion) {
    if (art) throw new Error('只读话题不能出图。')
    readOnly = unattended = terminalSandbox = true
    approveComputerUse = unityBuild = undefined
  }
  if (explorationWorkspace) {
    if (!['codex','gemini'].includes(engine) || projectChat || art || (engine==='codex' && readOnly)) {
      throw Object.assign(new Error('探索执行仅支持 Codex 或 Gemini 的独立工作目录。'),{code:'permission'})
    }
    terminalSandbox = true
    unattended = true
    approveComputerUse = unityBuild = undefined
  }
  // Ordinary topic forks (including read-only and exploration) must retain
  // their explicit boundary. Only a designated work handoff can rebuild.
  const handoff = engine === 'codex' && branchFrom != null && !readOnly && !explorationWorkspace &&
    (meetingSession?.isTopic === false || (meetingSession?.isTopic === true &&
      meetingSession.workHandoff === true && !meetingSession.exploration && !art))
  if (branchFrom != null) {
    const valid = id => typeof id === 'string' && id.trim() && id === id.trim() && !/[\r\n]/.test(id)
    if (!valid(branchFrom.threadId) || (branchFrom.turnId != null && !valid(branchFrom.turnId))) {
      throw new Error('缺少有效的原会话或分支位置。')
    }
    if (engine !== 'codex' && !(engine === 'gemini' && projectChat && !art)) {
      throw new Error('当前驱动或执行方式不支持原生会话分支。')
    }
    if (handoff) {
      if (!branchFrom.turnId) throw new Error('工作交接需要指定原会话回合，未提交消息。')
      terminalSandbox = unattended = true
    }
    // Never take a warm connection to the parent for a branch request.
    threadId = undefined
  }
  const settings = model !== undefined || reasoningEffort !== undefined ? normalizeModelSettings(engine, { model, reasoningEffort }) : undefined
  if (engine === 'codex') return runCodex({ workerId, threadId, branchFrom, handoff, explorationWorkspace, lockedDiscussion, attachmentRoot, onSteer, readOnly, terminalSandbox, cwd, prompt, signal, onEvent, onDelta, onThread, art, approve, approveComputerUse, unattended, inputImages, outputSchema, recoverFromTranscript, recoveryPrompt, settings, meetingSession, onActivity, onHealthProbe, onTiming, unityBuild })
  if (inputImages.length) throw new Error('当前图像输入需要 Codex CLI。')
  if (engine === 'gemini' && !art) {
    if (projectChat && outputSchema) throw new Error('Gemini 项目对话仅支持文字回复。')
    const run=projectChat ? runGeminiChat : runGemini
    const options={cwd,prompt,signal,onEvent,onDelta,onThread,...settings,managedTimeout,onActivity,onProgress,onHealthProbe,
      ...(projectChat ? {branchFrom} : {readOnly,outputSchema,explorationWorkspace,geminiSettings:geminiSettings && withUserRestrictions(geminiSettings)})}
    try { return await run({...options,threadId}) }
    catch (error) {
      if (branchFrom || !recoverFromTranscript || !error.missingConversation || (projectChat && (!recoveryPrompt || error.unconfirmedTurn))) throw error
      signal.throwIfAborted()
      await onEvent('Gemini 会话已不存在，使用已保存的工作记录重新开始')
      if (recoveryPrompt) options.prompt = await rebuildPrompt(recoveryPrompt, signal)
      return run(options)
    }
  }
  if (outputSchema) throw new Error('结构化输出需要 Codex CLI 或 Antigravity CLI。')
  const request={engine,prompt,signal,onEvent,onDelta,...settings}
  if (!art && isApi(engine)) return runProviderApi({...request,deepseekConfig})
  if (!art && getEngine(engine)?.mode==='cli') {
    return runProviderCli({...request,cwd,onActivity,onHealthProbe,managedTimeout,readOnly,
      cliWorkspace:cliWorkspace && !readOnly && getEngine(engine).workspace})
  }
  throw new Error(art ? '美术工位需要使用 Codex CLI。' : '不支持此员工引擎。')
}

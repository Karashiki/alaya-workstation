import {createHash} from 'node:crypto'
import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { allowedModel, getEngine } from './providers.mjs'

const windows = process.platform === 'win32'
const probes = new Map()
const error = (code, message, flags) => Object.assign(new Error(message), { code }, flags)

// A Windows npm shim is a batch file. Resolve its Node entry point once, never
// pass a prompt, model or project path to cmd.exe or to a shell command string.
function executable(file) {
  try {
    const info = statSync(file)
    if (!info.isFile()) return
    if (/\.[cm]?js$/i.test(file)) return [process.execPath, file]
    if (windows && /\.cmd$/i.test(file)) {
      if (info.size > 64 * 1024) return
      const script = readFileSync(file, 'utf8')
      const entry = script.match(/"%(?:dp0%|~dp0)[\\/]([^"%\r\n]+)"[ \t]+%\*/i)?.[1]
      if (!entry) return
      const target = resolve(dirname(file), entry)
      if (!statSync(target).isFile()) return
      if (/\.exe$/i.test(target)) return [target]
      if (/\.(?:bat|cmd|ps1)$/i.test(target)) return
      return [process.execPath, target]
    }
    if (windows && !/\.exe$/i.test(file)) return
    accessSync(file, constants.X_OK)
    return [file]
  } catch { /* Missing or inaccessible PATH entry. */ }
}

function locate({ driver, env }) {
  const override = process.env[env + '_BIN']?.trim()
  if (override) return isAbsolute(override) ? executable(override) : undefined
  for (const part of (process.env.PATH || '').split(delimiter)) {
    const dir = part.trim().replace(/^"(.*)"$/, '$1')
    if (!isAbsolute(dir)) continue
    for (const extension of windows ? ['.exe', '.cmd'] : ['']) {
      const command = executable(join(dir, driver + extension))
      if (command) return command
    }
  }
}

// Check files only. Running 12 --version commands during a state refresh
// would block the server and can trigger logins and auto-updates.
export function cliReady(engine) {
  const config = getEngine(engine)
  if (config?.mode !== 'cli' || !config.driver) return false
  const path = process.env.PATH, override = process.env[config.env + '_BIN']
  const last = probes.get(engine)
  if (last && last.path === path && last.override === override && Date.now() < last.until) return last.ready
  const ready = Boolean(locate(config))
  probes.set(engine, { path, override, ready, until: Date.now() + 30_000 })
  return ready
}

// Login state stays with the native client. Never forward the workstation's
// .env wholesale, other provider keys, or an employee's stored API connection.
const clientVars = {
  'deepseek-cli': ['DEEPSEEK_API_KEY'],
  'qwen-cli': ['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'QWEN_CODE_HOME'],
  'kimi-cli': ['KIMI_SHARE_DIR', 'KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  'minimax-cli': ['MINIMAX_API_KEY', 'MINIMAX_PROFILE'],
  'grok-cli': ['XAI_API_KEY', 'GROK_API_KEY'],
  'doubao-cli': ['ARK_API_KEY', 'ARK_PROFILE', 'DOUBAO_API_KEY'],
  'hunyuan-cli': ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_CONFIG_DIR'],
  'ollama-cli': ['OLLAMA_HOST', 'OLLAMA_MODELS'],
  'lmstudio-cli': ['LM_STUDIO_HOME', 'LM_API_TOKEN'],
  'openrouter-cli': ['OPENROUTER_API_KEY'],
  'custom-cli': ['OPENCODE_API_KEY']
}
const commonVars = new Set(('PATH PATHEXT SYSTEMROOT WINDIR COMSPEC TEMP TMP TMPDIR USERPROFILE HOMEDRIVE HOMEPATH HOME ' +
  'APPDATA LOCALAPPDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMDATA USERNAME USER USERDOMAIN COMPUTERNAME SHELL ' +
  'LANG LC_ALL LC_CTYPE TZ XDG_DATA_HOME XDG_CONFIG_HOME XDG_CACHE_HOME XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS ' +
  'HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS').split(' '))

function environment(engine) {
  const env = { NO_COLOR: '1', TERM: 'dumb' }
  for (const [key, value] of Object.entries(process.env)) {
    if (commonVars.has(key.toUpperCase()) || clientVars[engine]?.includes(key.toUpperCase())) env[key] = value
  }
  if (engine === 'qwen-cli' && !env.DASHSCOPE_API_KEY && env.QWEN_API_KEY) env.DASHSCOPE_API_KEY = env.QWEN_API_KEY
  if (engine === 'grok-cli' && !env.XAI_API_KEY && env.GROK_API_KEY) env.XAI_API_KEY = env.GROK_API_KEY
  if (engine === 'doubao-cli' && !env.ARK_API_KEY && env.DOUBAO_API_KEY) env.ARK_API_KEY = env.DOUBAO_API_KEY
  return env
}

async function privateFile(dir, name, data) {
  const path = join(dir, name)
  await writeFile(path, data, { mode: 0o600, flag: 'wx' })
  return path
}

// ZCode's --prompt does not implement --model. Set a *per-process* v2
// provider config, retaining only the chosen provider, outside the worktree.
async function zcodeSettings(dir, model) {
  const file = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ||
    join(process.env.ZCODE_DATA_BASE_DIR || join(homedir(), '.zcode'), 'v2', 'provider_config.json')
  const apiKey = process.env.GLM_API_KEY?.trim()
  let providerId, providerRules
  if (apiKey) {
    providerId = 'alaya-glm'
    providerRules = [{ providerId, providerName: 'GLM', config: {
      group: 'standard-personal', access: { type: 'api-key', apiKey },
      api: { type: 'openai-chat-completions', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
      personalModelIds: [model]
    } }]
  } else {
    const hint = () => error('auth', '请先在 ZCode 配置并选择智谱供应商，或在工作站环境中设置 GLM_API_KEY。')
    try {
      if (!isAbsolute(file) || (await stat(file)).size > 2 * 1024 * 1024) throw hint()
      const { config } = JSON.parse(await readFile(file, 'utf8'))
      const selected = config.defaultModelSelection
      providerId = selected?.providerId
      if (!allowedModel(providerId) || !/^glm-/i.test(selected?.modelId)) throw hint()
      providerRules = (config.providerConfigRules?.providerRules || []).filter(rule => rule.providerId === providerId)
    } catch { throw hint() }
  }
  return privateFile(dir, 'provider_config.json', JSON.stringify({ schemaVersion: 1, config: {
    providerConfigRules: { providerRules },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    defaultModelSelection: { providerId, modelId: model }
  } }))
}

const modelError = () => error('model', '请选择当前 CLI 可用的具体模型。')

async function invocation(engine, model, prompt, dir, work, env, command, signal) {
  if (!allowedModel(model)) throw modelError()
  switch (engine) {
    case 'deepseek-cli': {
      // The headless profile takes the model from the composed Agent config.
      // Isolate saved model selections so they cannot override this turn.
      env.DSH_HOME = join(dir, 'dsh')
      await mkdir(env.DSH_HOME, { mode: 0o700 })
      const patch = await privateFile(dir, 'model.yml',
        '- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: ' + JSON.stringify(model) + '\n')
      return { args: ['--profile', 'headless', '--patch', patch, '--permission-mode', work ? 'workspace-write' : 'read-only',
        '--approval-policy', 'never', '-'] }
    }
    case 'qwen-cli':
      // Non-TTY stdin starts a headless turn by itself. A bare -p would
      // consume the next option or require a second prompt.
      return { args: ['--model', model, '--input-format', 'text', '--output-format', 'json',
        ...(work ? ['--approval-mode', 'auto-edit'] : ['--safe-mode', '--approval-mode', 'plan', '--max-tool-calls', '0'])], json: 'result' }
    case 'kimi-cli': {
      // -p always auto-approves tools. Supply a tool-free agent on text turns.
      const args = ['-p', '--stdin', '--model', model, '--output-format', 'text']
      if (!work) args.push('--agent-file', await privateFile(dir, 'alaya-text.md',
        '---\nname: alaya-text\ndescription: Answer from the supplied text\ntools: []\nsubagents: []\n---\n仅基于输入文字作答，不使用任何工具。'))
      return { args }
    }
    case 'glm-cli':
      env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = await zcodeSettings(dir, model)
      return { args: ['--mode', work ? 'edit' : 'plan', '--json', '--no-color',
        ...(work ? [] : ['--disallowed-tools', 'Bash,Read,Write,Edit,Glob,Grep,Agent,WebSearch,WebFetch']),
        '--prompt', prompt], positional: true, json: 'response' }
    case 'minimax-cli':
      return { args: ['exec', '--model', model.includes('/') ? model : 'minimax/' + model,
        '--input', '-', '--input-format', 'json', '--output-format', 'text',
        ...(work ? ['--permission', 'smart'] : ['--mode', 'lightweight'])], stdin: JSON.stringify({ prompt }) }
    case 'grok-cli':
      // Grok's native sandbox profiles use Landlock/Seatbelt. Windows has
      // neither backend, so restrict tools directly on every text-only turn.
      return { args: ['--no-auto-update', '--model', model, '--output-format', 'plain',
        ...(windows ? [] : ['--sandbox', work ? 'workspace' : 'read-only']),
        ...(work ? [] : ['--no-subagents', '--no-memory', '--disable-web-search',
          '--disallowed-tools', 'bash,read,write,edit,grep,glob,web_fetch,web_search']),
        '-p', prompt], positional: true }
    case 'doubao-cli':
      return { args: ['+chat', '--model', model, '--format', 'json', '--', prompt], positional: true, json: 'content' }
    case 'hunyuan-cli':
      env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS = '1'
      return { args: ['-p', '--model', model, '--input-format', 'text', '--output-format', 'json',
        '--permission-mode', 'dontAsk', ...(work ? [] : ['--tools', ''])], json: 'result' }
    case 'ollama-cli':
      return { args: ['run', model, '--hidethinking', '--nowordwrap'] }
    case 'lmstudio-cli':
      return { args: ['chat', model, '-p', '请根据输入内容完成任务。'] }
    case 'openrouter-cli':
    case 'custom-cli': {
      const selected = engine === 'openrouter-cli' && !model.startsWith('openrouter/') ? 'openrouter/' + model : model
      if (!/^[\w.-]+\/[\w.-]/.test(selected)) throw error('model', '请填写 OpenCode 中的「供应商/模型」标识。')
      // V1 has no --standalone flag and uses singular permission rules.
      // Detect it with no key, no project and no user input. Never retry a
      // submitted turn when the protocol differs.
      const version = await execute(getEngine(engine), command, { args: ['--version'] }, {
        cwd: dir, env: environment(), signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      })
      const v1 = /^(?:opencode\s+)?v?1\.\d+\.\d+/i.test(version.text)
      if (!work) {
        await privateFile(join(dir, 'work'), 'opencode.json', JSON.stringify(v1 ? { permission: { '*': 'deny' } } : {
          permissions: [{ action: '*', resource: '*', effect: 'deny' }]
        }))
      }
      return { args: ['run', ...(v1 ? [] : ['--standalone']), '--model', selected] }
    }
    default: throw error('unavailable', '不支持此 CLI 驱动。')
  }
}

// Do not put raw diagnostics, stdout, command lines, provider errors, or the
// original spawn error (which may contain the entire prompt) in run history.
function failure(config, diagnostic) {
  const name = config.label
  if (/unauthori[sz]ed|not logged in|api[ _-]?key|authenticat|sign in|\b401\b/i.test(diagnostic)) {
    if (config.engine === 'deepseek-cli') return error('auth', 'DeepSeek Harness 需要有效的 DEEPSEEK_API_KEY。')
    return error('auth', name + ' 未登录或凭据无效，请检查本机 CLI 的登录和配置。')
  }
  if (/unknown (?:argument|option|flag)|unexpected argument|invalid option|unrecognized arguments?/i.test(diagnostic))
    return error('unavailable', name + ' 不支持所需的非交互参数，请检查 CLI 版本。')
  if (/model|provider not found|模型/i.test(diagnostic))
    return error('model', name + ' 未能使用指定模型，请检查本机模型标识、配置及权限。')
  if (/quota|rate limit|insufficient balance|\b429\b/i.test(diagnostic))
    return error('quota', name + ' 额度不足或已达到请求上限。')
  if (/forbidden|permission|access denied|\b403\b/i.test(diagnostic))
    return error('permission', name + ' 拒绝本轮操作，请核对授权和工具配置。', { permissionDenied: true })
  return error('execution', name + ' 本轮执行失败，请核对 CLI 版本、账号和模型设置。')
}

function parse(config, raw, field) {
  if (!field) return { text: stripVTControlCharacters(raw).trim() }
  let result
  try { result = JSON.parse(raw) } catch {
    throw error('protocol', config.label + ' 未返回有效的 JSON，请核对 CLI 版本。')
  }
  if (Array.isArray(result)) result = result.at(-1)
  if (/claude|anthropic/i.test(result?.model || '')) throw modelError()
  if (result?.error || result?.is_error || result?.subtype && result.subtype !== 'success' ||
      result?.terminal_reason && result.terminal_reason !== 'completed') throw failure(config, raw.slice(-2000))
  const text = typeof result?.[field] === 'string' ? result[field].trim() : ''
  const usage = result?.usage
  const input_tokens = usage?.input_tokens ?? usage?.prompt_tokens
  const output_tokens = usage?.output_tokens ?? usage?.completion_tokens
  const total_tokens = usage?.total_tokens
  if ([input_tokens, output_tokens, total_tokens].every(n => Number.isSafeInteger(n) && n >= 0)
    && total_tokens === input_tokens + output_tokens) {
    const modelUsage = { input_tokens, output_tokens, total_tokens }
    if (allowedModel(result.model)) modelUsage.model = result.model
    return { text, modelUsage }
  }
  return { text }
}

export { stop as stopProcessTree, environment as cliEnvironment }
function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); return } catch { /* already gone */ }
  } else if (isAbsolute(process.env.SystemRoot || '')) {
    // Terminate descendants too: after a cancellation the caller can restore
    // the project snapshot, so a background build must not keep writing.
    const killer = spawn(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
      { windowsHide: true, stdio: 'ignore', timeout: 5000, env: environment() })
    killer.once('error', () => child.kill('SIGKILL'))
    killer.once('close', code => { if (code !== 0) child.kill('SIGKILL') })
    return
  }
  child.kill('SIGKILL')
}

async function execute(config, [binary, ...pre], call, { cwd, env, prompt, signal, onActivity, onHealthProbe }) {
  const args = [...pre, ...call.args]
  const unavailable = () => error('unavailable', config.label + ' 无法启动，请检查安装或为 ' + config.env + '_BIN 设置完整可执行文件路径。')
  const tooLong = () => error('input', config.label + ' 的命令行输入过长，请缩短上下文或改用 API。')
  // ZCode, Grok and Ark require an argument. Fail explicitly instead of
  // truncating user input, and never retry with a different transport.
  if (call.positional && windows && [binary, ...args].reduce((n, s) => n+s.length+3, 0) > 32760) throw tooLong()
  let child
  try {
    child = spawn(binary, args, { cwd, env, windowsHide: true, detached: !windows, stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) { throw e.code === 'E2BIG' ? tooLong() : unavailable() }
  let startFailure, ioError, overflow
  let raw = '', diagnostic = ''
  const cancel = () => stop(child)
  const closed = new Promise(resolve => child.once('close', resolve))
  child.on('error', err => { startFailure = err.code || 'unknown' })
  for (const stream of [child.stdout, child.stderr, child.stdin]) stream.on('error', () => { ioError = true })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    if(chunk.trim()) onActivity?.({type:'text',key:createHash('sha256').update(chunk).digest('hex'),label:'正在接收输出'})
    if (overflow) return
    raw += chunk
    if (raw.length > 16 * 1024 * 1024) { overflow = true; cancel() }
  })
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000) })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    onHealthProbe?.(() => child.exitCode === null && child.signalCode === null && child.stdout.readable)
    if (signal.aborted) cancel()
    else child.stdin.end(call.positional ? undefined : call.stdin ?? prompt)
    const code = await closed
    signal.throwIfAborted()
    if (startFailure) throw startFailure === 'E2BIG' ? tooLong() : unavailable()
    if (overflow) throw error('protocol', config.label + ' 返回的数据过大，已停止本轮。')
    if (code !== 0 || ioError) throw failure(config, diagnostic)
    const reply = parse(config, raw, call.json)
    if (!reply.text) throw error('empty', config.label + ' 没有返回完整答复。', { emptyResponse: true })
    return reply
  } catch (e) {
    if (!startFailure && !signal.aborted && prompt && Object.isExtensible(e)) e.unconfirmedTurn = true
    throw e
  } finally {
    signal.removeEventListener('abort', cancel)
    onHealthProbe?.(null)
    if (child.exitCode === null && child.signalCode === null && !startFailure) cancel()
    await closed
  }
}

export async function runProviderCli({ engine, model, cwd, prompt, cliWorkspace, readOnly,
  signal = new AbortController().signal, onEvent, onDelta, onActivity, onHealthProbe, managedTimeout }) {
  signal.throwIfAborted()
  const config = getEngine(engine)
  const command = config?.mode === 'cli' && locate(config)
  if (!command) throw error('unavailable', (config?.label || 'CLI') + ' 未安装或不可用，请检查 PATH 或 ' + (config?.env || 'CLI') + '_BIN。')
  const work = cliWorkspace === true && config.workspace === true && !readOnly
  const env = environment(engine)
  const dir = await mkdtemp(join(tmpdir(), 'alaya-cli-'))
  try {
    const directory = work ? await realpath(cwd) : join(dir, 'work')
    if (!work) await mkdir(directory, { mode: 0o700 })
    const call = await invocation(engine, model || config.defaultModel, prompt, dir, work, env, command, signal)
    await onEvent?.('正在启动 ' + config.label + (work ? '（工程目录）' : '（临时目录）'))
    signal.throwIfAborted()
    const deadline = managedTimeout ? signal : AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)])
    const reply = await execute(config, command, call, { cwd: directory, env, prompt, signal: deadline, onActivity, onHealthProbe })
    await onDelta?.(reply.text)
    return reply
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

import { allowedModel, engines, getEngine, nativeSession } from './providers.mjs'
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const effortLabels = { none: '关闭推理', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最大', ultra: '超高（Ultra）' }
const defaultEffort = { id: '', label: '跟随默认' }
const effortOptions = ids => [defaultEffort, ...[...new Set(ids)].map(id => ({ id, label: effortLabels[id] || id }))]
const geminiModels = [
  { id: 'gemini-helium', label: 'Gemini Helium', efforts: effortOptions(['low', 'medium', 'high', 'xhigh']) },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: effortOptions(['low', 'medium', 'high', 'xhigh']) },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: effortOptions(['low', 'medium', 'high']) },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: effortOptions(['low', 'medium', 'high', 'xhigh']) }
]
const deepSeekModels = [
  { id: 'deepseek-flash', label: 'DeepSeek Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }
]
let codexCache

export function codexBinary() {
  return process.env.CODEX_BIN || 'codex'
}

export function antigravityBinary() {
  return process.env.AGY_BIN?.trim() || 'agy'
}

export function defaultGeminiModel() {
  const id = process.env.AGY_MODEL?.trim()
  return allowedModel(id) && id.startsWith('gemini-') ? id : 'gemini-4-neon-high'
}

// agy rejects a slug with an embedded effort when --effort selects another level.
export function geminiFamily(slug) {
  return slug.replace(/-(low|medium|high|xhigh|max)$/, '')
}

export function codexEnvironment(parent = process.env) {
  const environment = { ...parent }
  for (const name of Object.keys(environment)) {
    // A standalone app-server has no registration in its parent's desktop
    // runtime. Keep the CLI's own sandbox policy, permissions and user config.
    if (/^(?:OPENAI|GEMINI|DEEPSEEK|QWEN|DASHSCOPE|KIMI|MOONSHOT|GLM|ZHIPU|MINIMAX|GROK|XAI|DOUBAO|ARK|HUNYUAN|OPENROUTER|LMSTUDIO|OLLAMA|CUSTOM)_API_KEY$|^DEEPSEEK_|^CODEX_(WINDOWS_REGISTERED_CORE|INTERNAL_ORIGINATOR_OVERRIDE|THREAD_ID|SESSION_ID|TOOL_CALL_ID|APP_TOOLS_PIPE_PATH|MCP_PARENT_PID|MCP_PARENT_BINDING)$/i.test(name)) {
      delete environment[name]
    }
  }
  return environment
}

export function defaultDeepSeekModel() {
  return getEngine('deepseek').defaultModel
}

function parseCodexModels(catalog) {
  if (!Array.isArray(catalog?.models)) return []
  return catalog.models
    .filter(m => m?.visibility === 'list' && allowedModel(m.slug) && !/claude|anthropic/i.test(m.display_name || ''))
    .map(m => ({
      id: m.slug,
      label: m.display_name || m.slug,
      efforts: effortOptions((m.supported_reasoning_levels || []).map(level => level.effort).filter(id => typeof id === 'string' && id)),
      defaultEffort: m.default_reasoning_level
    }))
}

function codexModels() {
  const file = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'models_cache.json')
  const binary = codexBinary()
  // Prefer the account's local catalog. A fresh install can use the CLI's bundled catalog offline.
  if (codexCache?.file === file && codexCache.binary === binary && Date.now() < codexCache.expires) return codexCache.models
  let models = []
  try {
    if (statSync(file).size <= 12 * 1024 * 1024) models = parseCodexModels(JSON.parse(readFileSync(file, 'utf8')))
  } catch { /* The CLI may not have written its first catalog yet. */ }
  if (!models.length) {
    const result = spawnSync(binary, ['debug', 'models', '--bundled'], {
      timeout: 3000, windowsHide: true, maxBuffer: 12 * 1024 * 1024, env: codexEnvironment(), encoding: 'utf8'
    })
    if (result.status === 0) {
      try { models = parseCodexModels(JSON.parse(result.stdout)) } catch { /* Older CLIs may have a different catalog format. */ }
    }
  }
  const commonEfforts = models[0]?.efforts.filter(e => models.every(m => m.efforts.some(other => e.id === other.id)))
  models.unshift({ id: '', label: '跟随 Codex CLI', efforts: commonEfforts || [defaultEffort] })
  codexCache = { file, binary, models, expires: Date.now() + 60_000 }
  return models
}

export function modelCatalog() {
  const gemini = defaultGeminiModel()
  const family = geminiModels.find(m => m.id === geminiFamily(gemini))
  const selected = defaultDeepSeekModel()
  const efforts = effortOptions(['none', 'low', 'high', 'max'])
  const knownDefault = deepSeekModels.some(m => m.id === selected) || ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(selected)
  const extra = {}
  for (const entry of engines()) {
    if (nativeSession(entry.engine) || entry.engine === 'deepseek') continue
    const models = entry.models.map(id => ({id,label:id,efforts:[defaultEffort]}))
    const label = entry.defaultModel ? '默认（'+entry.defaultModel+'）' : '请填写模型 ID'
    extra[entry.engine] = [{id:'',label,efforts:[defaultEffort]}, ...models]
  }
  return {
    ...extra,
    codex: codexModels(),
    gemini: [{ id: '', label: '工作站默认（' + gemini + '）', efforts: family?.efforts || [defaultEffort] }, ...geminiModels],
    deepseek: [{ id: '', label: '工作站默认（' + selected + '）', efforts: knownDefault ? efforts : [defaultEffort] },
      ...deepSeekModels.map(m => ({ ...m, efforts }))]
  }
}

export function normalizeModelSettings(engine, { model = '', reasoningEffort = '' } = {}) {
  const driver = getEngine(engine)
  if (!driver) throw new Error('请选择支持的供应商与接入方式')
  if (!nativeSession(engine) && engine !== 'deepseek') {
    const id = model === '' ? driver.defaultModel : model
    if (!allowedModel(id)) throw new Error('请填写有效且受支持的模型 ID')
    if ((engine === 'custom-cli' || engine === 'openrouter-cli') && !/^[\w.-]+\/.+/.test(id)) throw new Error('请使用供应商/模型格式，例如 openai/gpt-6.2-sol')
    if (reasoningEffort !== '') throw new Error('此模型不支持所选推理强度')
    return {model, reasoningEffort}
  }
  if (engine === 'deepseek' && !model && !allowedModel(defaultDeepSeekModel())) throw new Error('默认模型不可用，请重新选择')
  const selected = modelCatalog()[engine].find(item => item.id === model)
  if (!selected) throw new Error('当前引擎没有这个模型，请重新选择')
  if (!selected.efforts.some(item => item.id === reasoningEffort)) throw new Error('此模型不支持所选推理强度')
  return { model, reasoningEffort }
}

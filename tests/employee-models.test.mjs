import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runAgent } from '../agents.mjs'
import { modelCatalog, normalizeModelSettings } from '../models.mjs'

function setEnv(t, key, value) {
  const old = process.env[key]
  process.env[key] = value
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
}

test('员工可用档位与推理强度取自本机模型列表，并排除隐藏模型', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'alaya-model-list-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  setEnv(t, 'CODEX_HOME', dir)
  const entry = { slug: 'example-sol', visibility: 'list', display_name: 'Example Sol', supported_reasoning_levels: [{effort:'low'}, {effort:'high'}] }
  await writeFile(path.join(dir, 'models_cache.json'), JSON.stringify({models:[entry, {...entry, slug:'internal', visibility:'hide'}]}))
  const catalog = modelCatalog()
  assert.deepEqual(catalog.codex.map(m => m.id), ['', 'example-sol'])
  assert.deepEqual(catalog.codex[1].efforts.map(e => e.id), ['', 'low', 'high'])
  assert.deepEqual(normalizeModelSettings('codex'), {model:'', reasoningEffort:''})
  assert.throws(() => normalizeModelSettings('codex', {model:'internal'}), /没有这个模型/)
  assert.throws(() => normalizeModelSettings('codex', {model:entry.slug, reasoningEffort:'ultra'}), /不支持/)
  assert.throws(() => normalizeModelSettings('deepseek', {model:entry.slug}), /没有这个模型/)
})

test('DeepSeek 请求使用员工所选模型与原生强度，同时保留服务端默认值', async t => {
  setEnv(t, 'DEEPSEEK_API_KEY', 'model-test')
  setEnv(t, 'DEEPSEEK_MODEL', 'deployment-default')
  const sent = []
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    sent.push(JSON.parse(request.body))
    return Response.json({choices:[{message:{content:'完成'}, finish_reason:'stop'}]})
  })
  const execute = params => runAgent({engine:'deepseek', prompt:'任务', ...params})
  for (const effort of ['none','low','high','max']) {
    await execute({model:'deepseek-v4-pro', reasoningEffort:effort})
    assert.equal(sent.at(-1).model, 'deepseek-v4-pro')
    assert.equal(sent.at(-1).reasoning_effort, effort)
  }
  await execute({model:'', reasoningEffort:''})
  assert.equal(sent.at(-1).model, 'deployment-default')
  assert.ok(!('reasoning_effort' in sent.at(-1)))
  await assert.rejects(execute({model:'deepseek-flash',reasoningEffort:'medium'}), /不支持/)
  await assert.rejects(execute({model:'',reasoningEffort:'high'}), /不支持/)
  assert.equal(sent.length, 5)
})

async function simulateCodex() {
  const { appendFileSync, readFileSync } = await import('node:fs')
  const { createInterface } = await import('node:readline')
  const threadId = 'persistent-thread', turnId = 'turn'
  const send = message => console.log(JSON.stringify(message))
  for await (const line of createInterface({input:process.stdin})) {
    const { id, method, params } = JSON.parse(line)
    const reply = result => send({id, result})
    appendFileSync('protocol.jsonl', JSON.stringify({method,params})+'\n')
    if (method === 'initialize') reply({})
    if (method === 'command/exec') reply({exitCode:0,stdout:'',stderr:''})
    if (method === 'config/read') reply({config:JSON.parse(readFileSync('cli-defaults.json'))})
    if (method === 'model/list') reply({data:[{model:'studio-base',isDefault:true,defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]})
    if (method === 'thread/start' || method === 'thread/resume') reply({thread:{id:threadId}})
    if (method === 'turn/start') {
      reply({turn:{id:turnId}})
      send({method:'turn/completed',params:{threadId,turnId,turn:{id:turnId,status:'completed'}}})
    }
    if (method === 'thread/unsubscribe') reply({status:'unsubscribed'})
  }
}

test('Codex 启动与续接都下发员工设置，切回默认后覆盖旧线程配置', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'alaya-codex-model-'))
  t.after(() => rm(cwd, { recursive:true, force:true }))
  setEnv(t, 'CODEX_HOME', cwd)
  const models = [
    {slug:'studio-pro', default_reasoning_level:'high', supported_reasoning_levels:[{effort:'high'}, {effort:'max'}]},
    {slug:'studio-base', default_reasoning_level:'low', supported_reasoning_levels:[{effort:'low'}, {effort:'high'}]}
  ].map(m => ({...m, visibility:'list'}))
  await writeFile(path.join(cwd,'models_cache.json'), JSON.stringify({models}))
  const nativeSpawn = childProcess.spawn
  const mock = t.mock.method(childProcess,'spawn', (_binary, _args, opts) =>
    nativeSpawn(process.execPath, ['--input-type=module', '-e', 'await ('+simulateCodex.toString()+')()'], opts))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const execute = params => runAgent({engine:'codex', cwd, prompt:'任务', signal:AbortSignal.timeout(10000), ...params})
  const first = await execute({model:'studio-pro', reasoningEffort:'max'})
  const defaultFile = path.join(cwd,'cli-defaults.json')
  await writeFile(defaultFile, JSON.stringify({model:'studio-base',model_reasoning_effort:'high'}))
  await execute({threadId:first.threadId, model:'', reasoningEffort:''})
  await writeFile(defaultFile, JSON.stringify({model:null,model_reasoning_effort:null}))
  await execute({threadId:first.threadId, model:'', reasoningEffort:''})
  await writeFile(defaultFile, JSON.stringify({model:'studio-pro',model_reasoning_effort:'max'}))
  await execute({threadId:first.threadId, model:'studio-base', reasoningEffort:''})
  const requests = (await readFile(path.join(cwd, 'protocol.jsonl'),'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const expected = [['studio-pro','max'],['studio-base','high'],['studio-base','low'],['studio-base','low']]
  assert.deepEqual(requests.filter(r => ['thread/start','thread/resume'].includes(r.method)).map(({params}) =>
    [params.model,params.config.model_reasoning_effort]), expected)
  assert.deepEqual(requests.filter(r => r.method === 'turn/start').map(({params}) => [params.model,params.effort]), expected)
})

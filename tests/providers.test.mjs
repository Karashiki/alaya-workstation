import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from '../server.mjs'
import { normalizeModelSettings, modelCatalog } from '../models.mjs'
import { allowedModel, engines, getEngine, providerCatalog } from '../providers.mjs'

test('10 家云厂商与 4 种扩展连接均有独立的 CLI 和 API，旧引擎 ID 保持兼容',()=>{
  const catalog=modelCatalog()
  const ids=new Set()
  const providers=providerCatalog('https://api.deepseek.com')
  assert.deepEqual(providers.map(p=>p.id),['openai','google','deepseek','qwen','kimi','glm','minimax',
    'grok','doubao','hunyuan','openrouter','ollama','lmstudio','custom'])
  for(const entry of providers) for(const mode of ['api','cli']) {
    const {engine}=entry[mode]
    const driver=getEngine(engine)
    assert.equal(driver.mode,mode)
    assert.equal(driver.provider,entry.id)
    assert.ok(catalog[engine].length)
    assert.ok(!ids.has(engine))
    ids.add(engine)
    for(const option of catalog[engine].slice(1)) {
      assert.equal(normalizeModelSettings(engine,{model:option.id}).model,option.id)
    }
    for(const model of ['claude','anthropic/claude-3.5','Sonnet','openrouter/auto','openrouter/free','foo\nbad','--prompt']) {
      assert.throws(()=>normalizeModelSettings(engine,{model}))
    }
  }
  assert.deepEqual(ids,new Set(Object.keys(catalog)))
  assert.equal(getEngine('codex').provider,'openai')
  assert.equal(getEngine('gemini').provider,'google')
  assert.equal(getEngine('deepseek').mode,'api')
  assert.ok(allowedModel('llama3.1:8b-instruct-q4_K_M'))
  assert.throws(()=>normalizeModelSettings('custom-api',{}))
  assert.throws(()=>normalizeModelSettings('custom-cli',{model:'missing-provider'}))
  assert.throws(()=>normalizeModelSettings('claude-cli',{}))
})

async function setup(t,agent) {
  const dataDir=await mkdtemp(join(tmpdir(),'alaya-provider-'))
  const availability=()=>Object.fromEntries(Array.from(engines(),d=>[d.engine,true]))
  const app=createServer({dataDir,agent,availability})
  const {studio,store}=app
  const act=(action,data)=>studio.action({action,...data})
  const project=act('project.create',{name:'测试',pm:{name:'主理人',engine:'codex'}})
  t.after(async()=>{await app.close();await rm(dataDir,{recursive:true,force:true,maxRetries:3})})
  const wait=async id=>{
    for(let i=0;i<500 && (!studio.idle() || store.get('runs',id).status==='queued');i++) await delay(20)
    const run=store.get('runs',id)
    assert.equal(run.status,'completed',run.error)
    return run
  }
  return {act,studio,store,project,wait}
}

test('切换供应商清理原生会话与权限，失败不改变原连接，保留交付与聊天',async t=>{
  const calls=[]
  const {act,store,project,wait}=await setup(t,async opts=>{
    calls.push(opts)
    if(opts.engine==='codex') await opts.onThread('old-native-thread')
    return {text:'已记录'}
  })
  const workerId=project.pmId
  const configure=payload=>act('worker.configure',{workerId,...payload})
  const chat=()=>act('chat.send',{workerId,text:'检查',mode:'chat'})
  const first=chat()
  assert.throws(()=>configure({engine:'qwen-cli'}),/切换/)
  await wait(first.id)
  assert.equal(store.get('workers',workerId).threadId,'old-native-thread')
  const task=store.add('tasks',{projectId:project.id,items:[],threads:{[workerId+'-private']:'old',unrelated:'kept'}})
  const room=store.add('meetings',{projectId:project.id,hostId:workerId,threads:{host:'old',['shared:'+workerId]:'old',other:'kept'}})
  const next=configure({engine:'custom-api',model:'local:v1',deepseek:{baseUrl:'http://localhost:11434/v1'}})
  assert.equal(next.threadId,null)
  assert.deepEqual(store.get('tasks',task.id).threads,{unrelated:'kept'})
  assert.deepEqual(store.get('meetings',room.id).threads,{other:'kept'})
  assert.throws(()=>configure({engine:'qwen-api',deepseek:{baseUrl:'http://example.org'}}))
  assert.equal(store.get('deepseek',workerId).engine,'custom-api')
  await wait(chat().id)
  assert.match(calls.at(-1).prompt,/已记录/)
  assert.equal(calls.at(-1).deepseekConfig.baseUrl,'http://localhost:11434/v1')
  configure({engine:'qwen-cli',cliWorkspace:true})
  assert.equal(store.get('deepseek',workerId),null)
  assert.equal(configure({engine:'kimi-cli'}).cliWorkspace,false)
  assert.throws(()=>configure({engine:'ollama-cli',cliWorkspace:true}))
})

test('额外 CLI 的工程权限只用于已授权的正式任务，文字成果仍可交付',async t=>{
  const calls=[]
  const {act,store,project,wait}=await setup(t,async opts=>{
    calls.push(opts)
    if(opts.cliWorkspace) await writeFile(join(opts.cwd,'test.txt'),'工程数据')
    return {text:'文字草案'}
  })
  const {id:workerId}=act('worker.create',{projectId:project.id,name:'排版',role:'撰写',engine:'qwen-cli'})
  const send=async mode=>wait(act('chat.send',{workerId,mode,text:'提交文稿'}).id)
  const draft=await send('new')
  assert.match(store.rows('artifacts').find(a=>a.runId===draft.id).name,/^delivery-.*\.md$/)
  act('worker.configure',{workerId,cliWorkspace:true})
  await send('chat')
  act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}})
  const run=await send('new')
  assert.deepEqual(calls.map(c=>c.cliWorkspace),[false,false,true])
  assert.ok(calls.at(-1).cwd.endsWith('Run-'+run.id))
  assert.notEqual(calls.at(-1).cwd,store.sharedWorkspace(project.id))
  assert.equal(store.rows('artifacts').find(a=>a.runId===run.id).name,'test.txt')
})

import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import { runAgent } from '../agents.mjs'

// Only stdio frames cross the boundary. No installed CLI, credentials or
// model session is needed, even when changing the selected model.
async function fixture(t, engine, handle) {
  const home = await realpath(await mkdtemp(join(tmpdir(),'alaya-native-')))
  const cwd = engine==='codex' ? join(home,'Workspace') : home
  if (cwd!==home) await mkdir(cwd)
  const saved = {CODEX_HOME:process.env.CODEX_HOME,AGY_MODEL:process.env.AGY_MODEL}
  Object.assign(process.env,{CODEX_HOME:home,AGY_MODEL:'gemini-4-neon-high'})
  await writeFile(join(home,'models_cache.json'),JSON.stringify({models:[{slug:'fixture',visibility:'list'}]}))
  const calls = [], threads = [], deltas = [], launches = []
  let closed = 0
  const mock = t.mock.method(childProcess,'spawn',(_,args,options) => {
    assert.equal(options.cwd,cwd)
    launches.push(args)
    assert.equal(options.env.GEMINI_API_KEY,undefined)
    if (engine === 'gemini') assert.deepEqual(args,['acp','--stdio','--disable-telemetry','--sandbox'])
    else assert.equal(args[0],'app-server')
    const child = Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough()})
    const send = frame => {
      const bytes = Buffer.from(JSON.stringify({jsonrpc:'2.0',...frame})+'\n')
      const i = bytes.indexOf(Buffer.from('\u2028')) + 1
      child.stdout.write(bytes.subarray(0,i))
      child.stdout.write(bytes.subarray(i))
    }
    function close() {
      if (child.exitCode != null) return
      child.exitCode = 0
      closed++
      child.stdout.end()
      child.stderr.end()
      child.emit('close',0)
    }
    child.kill = close
    child.stdin = new Writable({
      write(buffer,enc,done) {
        const message = JSON.parse(buffer)
        calls.push(message)
        const {method,id} = message
        const reply = result => send({id,result})
        if (method === 'command/exec') reply({exitCode:0})
        else if (method === 'thread/unsubscribe') reply({})
        else handle(message,reply,send)
        done()
      },
      final(done) { close(); done() }
    })
    return child
  })
  syncBuiltinESMExports()
  t.after(async () => {
    mock.mock.restore()
    syncBuiltinESMExports()
    for (const [key,value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home,{recursive:true,force:true,maxRetries:3})
    assert.equal(closed,mock.mock.callCount())
  })
  const run = fields => runAgent({engine,cwd,prompt:'另一个方向',readOnly:true,unattended:true,
    projectChat:true,signal:AbortSignal.timeout(5000),
    onThread:id=>threads.push(id),onDelta:chunk=>deltas.push(chunk),...fields})
  return {calls,threads,deltas,run,launches,cwd,home}
}

function codex(fork, onTurn) {
  return ({id,method,params},reply,send) => {
    if (method === 'initialize') reply({})
    if (method === 'config/read') reply({config:{}})
    const policy={cwd:params?.cwd,sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'never'}
    if (method === 'thread/fork') {
      if (fork.error) send({id,error:fork.error})
      else reply({thread:fork,...policy})
    }
    if (method === 'thread/start' || method === 'thread/resume') reply({thread:{id:'original'},...policy})
    if (method === 'turn/start') {
      reply({turn:{id:'next'}})
      const context = {threadId:params.threadId,turnId:'next'}
      onTurn?.(context,send)
      send({method:'item/completed',params:{...context,item:{id:'x',type:'agentMessage',text:'已完成'}}})
      send({method:'turn/completed',params:{...context,turn:{id:'next',status:'completed'}}})
    }
  }
}

test('Codex 显式分支优先于原会话和空闲连接，保留所选回合并返回新的回合 ID',async t => {
  const f = await fixture(t,'codex',codex({id:'branch',forkedFromId:'original',turns:[{id:'one'}]}))
  const result = await f.run({threadId:'original',branchFrom:{threadId:'original',turnId:'one'},
    meetingSession:{pool:{take:()=>assert.fail('不应复用来源'),park:()=>false}}})
  assert.deepEqual(result,{text:'已完成',threadId:'branch',turnId:'next'})
  assert.deepEqual(f.threads,['branch'])
  assert.deepEqual(f.deltas,['已完成'])
  const fork = f.calls.find(m=>m.method==='thread/fork').params
  assert.equal(fork.threadId,'original')
  assert.equal(fork.lastTurnId,'one')
  assert.equal(fork.sandbox,'read-only')
  assert.equal(fork.approvalPolicy,'never')
  assert.equal(f.calls.find(m=>m.method==='turn/start').params.threadId,'branch')
  assert.ok(!f.calls.some(m=>['thread/start','thread/resume'].includes(m.method)))
})

test('Codex 整体分支不发回合边界，后续可续接并读取新回合 ID',async t => {
  const f = await fixture(t,'codex',codex({id:'branch'}))
  await f.run({branchFrom:{threadId:'original'}})
  assert.ok(!('lastTurnId' in f.calls.find(m=>m.method==='thread/fork').params))
  const result = await f.run({threadId:'original'})
  assert.equal(result.turnId,'next')
  assert.deepEqual(f.threads,['branch','original'])
})

function exploration(change=()=>{}) {
  const normal=codex({})
  return (msg,reply,send)=>{
    const {method,params}=msg
    if (method==='config/read') return reply({config:{mcp_servers:{external:{enabled:true}}}})
    if (['thread/start','thread/resume','thread/fork'].includes(method)) {
      const cwd=params.cwd
      const session={cwd,thread:{id:'sandbox',cwd},approvalPolicy:'never',runtimeWorkspaceRoots:[cwd],
        sandbox:{type:'workspaceWrite',writableRoots:[],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true}}
      change(session,params)
      return reply(session)
    }
    if(method==='turn/start') {
      const context={threadId:params.threadId,turnId:'next'}
      send({id:222,method:'item/tool/call',params:{...context,tool:'unity_build_windows',callId:'x',arguments:{}}})
      send({id:223,method:'mcpServer/elicitation/request',params:{...context,_meta:{connector_id:'computer-use'}}})
      send({id:224,method:'item/commandExecution/requestApproval',params:{...context,command:'test'}})
    }
    normal(msg,reply,send)
  }
}

test('Codex 话题读写切换保持精简工具，只有明确开启外部工具的可写回合才能申请电脑操作',async t=>{
  const normal=exploration((session,params)=>{
    session.approvalPolicy=params.approvalPolicy
    if(params.sandbox==='read-only') session.sandbox={type:'readOnly',networkAccess:false}
  })
  let approvals=0
  const context={threadId:'sandbox',turnId:'next'}
  const f=await fixture(t,'codex',(message,reply,send)=>{
    if(message.method==='turn/start') {
      reply({turn:{id:'next'}})
      return send({id:701,method:'mcpServer/elicitation/request',params:{...context,serverName:'cua_repl',mode:'form',
        requestedSchema:{type:'object',properties:{}},_meta:{connector_id:'computer-use',
          codex_approval_kind:'mcp_tool_call',tool_params:{app:'notepad.exe'}}}})
    }
    // Keep the current turn alive until the client has actually answered.
    if(message.id===701) return send({method:'turn/completed',params:{...context,turn:{id:'next',status:'completed'}}})
    normal(message,reply,send)
  })
  const topic={isTopic:true}
  const writable={projectChat:false,readOnly:false,meetingSession:topic,approveComputerUse:()=>{approvals++;return true}}
  const threadId=(await f.run(writable)).threadId
  const enhanced={...writable,threadId,meetingSession:{...topic,externalTools:true}}
  await f.run({...enhanced,projectChat:true,terminalSandbox:false})
  await f.run({...writable,threadId,meetingSession:{...topic,externalTools:false}})
  assert.equal(approvals,0)
  await f.run(enhanced)
  assert.equal(approvals,1)
  assert.deepEqual(f.threads,Array(4).fill('sandbox'))
  assert.deepEqual(f.calls.filter(m=>m.id===701).map(m=>m.result.action),['decline','decline','decline','accept'])
  const sessions=f.calls.filter(m=>['thread/start','thread/resume'].includes(m.method)).map(m=>m.params)
  assert.deepEqual(sessions.map(s=>s.sandbox),['workspace-write','read-only','workspace-write','workspace-write'])
  for(const args of f.launches) assert.ok(!args.some(arg=>arg.startsWith('web_search=')))
  for(const session of sessions) assert.equal(session.config?.web_search,undefined)
  for(const i of [0,1,2]) {
    assert.deepEqual(f.launches[i],f.launches[0])
    for(const flag of ['features.plugins=false','features.apps=false','features.multi_agent=false','features.memories=false'])
      assert.ok(f.launches[i].includes(flag))
    assert.deepEqual(sessions[i].config.mcp_servers,{external:{enabled:false}})
    assert.equal(sessions[i].approvalPolicy,'never')
  }
  assert.ok(!f.launches[3].includes('features.plugins=false'))
  assert.ok(!f.launches[3].includes('features.apps=false'))
  assert.notEqual(sessions[3].config?.mcp_servers?.external?.enabled,false)
  assert.equal(sessions[3].approvalPolicy.granular.mcp_elicitations,true)
})

test('Codex 精简话题保留正常工作的审批规则，与完整工具连接分开复用',async t=>{
  const normal=exploration((session,params)=>{session.approvalPolicy=params.approvalPolicy})
  const f=await fixture(t,'codex',normal)
  const keys=[]
  const pool={take:(_id,key)=>{keys.push(key)},park:()=>false}
  for(const externalTools of [false,true]) {
    await f.run({threadId:'sandbox',projectChat:false,readOnly:false,unattended:false,approve:()=>true,
      meetingSession:{pool,isTopic:true,externalTools}})
  }
  const sessions=f.calls.filter(m=>m.method==='thread/resume')
  assert.deepEqual(sessions.map(m=>m.params.approvalPolicy),['on-request','on-request'])
  assert.deepEqual(f.calls.filter(m=>m.id===224).map(m=>m.result.decision),['accept','accept'])
  assert.equal(keys.length,2)
  assert.notEqual(keys[0],keys[1])
})

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
const jpeg='/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k='
const webp='UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'
function imageEvents(events) {
  return codex({},(context,send)=>{
    for(const [i,{item,...fields}] of events.entries()) {
      send({method:'item/completed',params:{...context,...fields,
        item:{type:'imageGeneration',id:'image-'+i,status:'completed',...item}}})
    }
  })
}

test('Codex 只读话题按图片内容去重，原生图片预览通过内存返回，不写项目文件',async t=>{
  const f=await fixture(t,'codex',imageEvents([
    {item:{result:png}},{item:{result:'data:image/png;base64,'+png}},
    {item:{result:jpeg}},{item:{result:webp}}
  ]))
  const result=await f.run({meetingSession:{isTopic:true}})
  assert.deepEqual(result.previewImages,[png,jpeg,webp].map(value=>Buffer.from(value,'base64')))
  assert.equal(result.imagePaths,undefined)
  assert.equal(result.text,'已完成')
  assert.deepEqual(await readdir(f.cwd),[])
})

test('Codex 只读预览排除其他回合、失败事件、无效图片及工作区或其他线程路径',async t=>{
  const events=[]
  const f=await fixture(t,'codex',imageEvents(events))
  const own=join(f.home,'generated_images','original')
  const other=join(f.home,'generated_images','other')
  await mkdir(own,{recursive:true})
  await mkdir(other)
  const untrusted=join(f.cwd,'existing.png')
  const foreign=join(other,'foreign.png')
  const savedPath=join(own,'current.png')
  await writeFile(untrusted,png,'base64')
  await writeFile(foreign,png,'base64')
  await writeFile(savedPath,png,'base64')
  events.push({threadId:'other',item:{result:webp}},{turnId:'previous',item:{result:jpeg}},{turnId:undefined,item:{result:png}},
    {item:{status:'failed',result:png}},{item:{status:'declined',result:png}},
    {item:{status:'inProgress',result:png}},{item:{result:'!'+png,savedPath}},
    {item:{result:Buffer.from('not an image').toString('base64'),savedPath:untrusted}},
    {item:{savedPath:untrusted}},{item:{savedPath:foreign}},{item:{savedPath:join(own,'missing.png')}})
  const args={threadId:'original',meetingSession:{isTopic:true}}
  const invalid=await f.run(args)
  assert.deepEqual(invalid.previewImages ?? [],[])
  assert.equal(invalid.text,'已完成')
  events.splice(0,events.length,{item:{savedPath}},{item:{result:png}})
  const valid=await f.run(args)
  assert.deepEqual(valid.previewImages,[Buffer.from(png,'base64')])
  events.pop()
  const onlyPath=await f.run(args)
  assert.deepEqual(onlyPath.previewImages,[Buffer.from(png,'base64')])
  assert.deepEqual(await readdir(f.cwd),['existing.png'])
  assert.equal(await readFile(untrusted,'base64'),png)
})

const work={explorationWorkspace:true,projectChat:false,readOnly:false,unattended:false,terminalSandbox:false}
test('Codex 探索话题只读与独立工作区写入都关闭搜索、本机插件及电脑授权',async t=>{
  const f=await fixture(t,'codex',exploration((session,params)=>{
    if(params.sandbox==='read-only') session.sandbox={type:'readOnly',networkAccess:false}
  }))
  const args={meetingSession:{isTopic:true,exploration:true,externalTools:true},
    approveComputerUse:()=>assert.fail('探索不能请求操作电脑')}
  await f.run(args)
  await f.run({...args,...work,threadId:'sandbox'})
  assert.equal(f.launches.length,2)
  assert.deepEqual(f.launches[0],f.launches[1])
  assert.ok(f.launches[0].includes('web_search="disabled"'))
  assert.ok(f.launches[0].includes('features.plugins=false'))
  for(const {params} of f.calls.filter(m=>['thread/start','thread/resume'].includes(m.method))) {
    assert.equal(params.approvalPolicy,'never')
    assert.deepEqual(params.config.mcp_servers,{external:{enabled:false}})
  }
})

test('Codex 话题无附件也强制校验只读策略、目录和原会话，解锁须确认可写',async t=>{
  const changes=[
    s=>s.sandbox.type='workspaceWrite',s=>s.sandbox.networkAccess=true,
    s=>s.approvalPolicy='on-request',s=>s.cwd=join(s.cwd,'other'),s=>s.thread.id='other'
  ]
  const f=await fixture(t,'codex',exploration(s=>{
    s.sandbox={type:'readOnly',networkAccess:false}
    changes.shift()?.(s)
  }))
  let released=0
  const args={threadId:'sandbox',readOnly:false,unattended:false,terminalSandbox:false,
    meetingSession:{isTopic:true,pool:{releaseThread:()=>released++,take:()=>assert.fail('不可沿用可写进程')}}}
  while(changes.length) await assert.rejects(f.run(args),{code:'permission'})
  assert.equal(released,5)
  await assert.rejects(f.run({threadId:'sandbox',projectChat:false,readOnly:false,meetingSession:{isTopic:true}}),{code:'permission'})
  assert.ok(!f.calls.some(x=>x.method==='turn/start'))
  await f.run(args)
  assert.equal(f.calls.filter(x=>x.method==='turn/start').length,1)
  assert.equal(f.launches.at(-1).includes('features.plugins=false'),true)
})

test('Codex 缓存引用只允许在只读讨论中访问，续接也会核验沙箱',async t=>{
  const f=await fixture(t,'codex',exploration(s=>{s.sandbox={type:'readOnly',networkAccess:false}}))
  const deny=()=>assert.fail('附件不应申请额外权限')
  const args={readAttachments:true,readOnly:false,unattended:false,terminalSandbox:false,approve:deny,
    approveComputerUse:deny,unityBuild:deny,meetingSession:{pool:{take:deny,park:deny}}}
  for(const threadId of [undefined,'sandbox']) await f.run({...args,threadId})
  for(const method of ['thread/start','thread/resume']) {
    const {params}=f.calls.find(x=>x.method===method)
    assert.equal(params.sandbox,'read-only')
    assert.equal(params.approvalPolicy,'never')
    assert.equal(params.dynamicTools,undefined)
    assert.deepEqual(params.config.mcp_servers,{external:{enabled:false}})
  }
  await assert.rejects(f.run({...args,projectChat:false}),/只读模式/)
  const unsafe=await fixture(t,'codex',exploration())
  await assert.rejects(unsafe.run(args),/只读沙箱/)
  assert.ok(!unsafe.calls.some(x=>x.method==='turn/start'))
})

test('Codex 探索新建和续接都核验目录、强制工作区沙箱，关闭员工预授权、插件和工作站工具',async t=>{
  const f=await fixture(t,'codex',exploration())
  const deny=()=>assert.fail('不得使用额外权限')
  for(const threadId of [undefined,'sandbox']) {
    const result=await f.run({...work,threadId,unityBuild:deny,approve:deny,approveComputerUse:deny,
      meetingSession:{pool:{take:deny,park:deny}}})
    assert.equal(result.threadId,'sandbox')
  }
  assert.equal(f.launches.length,2)
  for(const args of f.launches) {
    for(const option of ['features.plugins=false','features.apps=false','features.multi_agent=false','features.memories=false','web_search="disabled"'])
      assert.ok(args.includes(option))
  }
  for(const method of ['thread/start','thread/resume']) {
    const {params}=f.calls.find(x=>x.method===method)
    assert.equal(params.sandbox,'workspace-write')
    assert.equal(params.approvalPolicy,'never')
    assert.equal(params.dynamicTools,undefined)
    assert.deepEqual(params.config.mcp_servers,{external:{enabled:false}})
    assert.deepEqual(params.config.sandbox_workspace_write,{writable_roots:[],network_access:false,
      exclude_tmpdir_env_var:true,exclude_slash_tmp:true})
  }
  assert.equal(f.calls.find(m=>m.id===222).result.success,false)
  assert.equal(f.calls.find(m=>m.id===223).result.action,'decline')
  assert.equal(f.calls.find(m=>m.id===224).result.decision,'decline')
})

test('Codex 探索拒绝未确认权限、额外可写目录、网络、工作目录错配或非工作区沙箱，绝不发起回合',async t=>{
  const changes=[
    s=>delete s.sandbox,
    s=>s.sandbox.type='dangerFullAccess',
    s=>s.sandbox.type='readOnly',
    s=>s.sandbox.writableRoots.push(join(s.cwd,'..','other')),
    s=>s.runtimeWorkspaceRoots.push(join(s.cwd,'..')),
    s=>s.thread.cwd=join(s.cwd,'..','other'),
    s=>s.sandbox.networkAccess=true,
    s=>s.sandbox.excludeTmpdirEnvVar=false,
    s=>s.approvalPolicy='on-request'
  ]
  const f=await fixture(t,'codex',exploration(s=>changes.shift()(s)))
  while(changes.length) await assert.rejects(f.run({...work,threadId:'sandbox'}),{code:'permission'})
  assert.deepEqual(f.threads,[])
  assert.ok(!f.calls.some(m=>m.method==='turn/start'))
  for(const fields of [{engine:'deepseek'},{engine:'kimi-cli'},{projectChat:true},{readOnly:true},{art:true}]) {
    await assert.rejects(f.run({...work,...fields}),{code:'permission'})
  }
})

for (const [name,fork] of Object.entries({
  '复用了来源':{id:'original',turns:[{id:'one'}]},
  '忽略了回合边界':{id:'branch',turns:[{id:'one'},{id:'two'}]},
  '不支持分支':{error:{code:-32601,message:'unsupported'}}
})) test('Codex '+name+'时不会续接或另投原始消息',async t => {
  const f = await fixture(t,'codex',codex(fork))
  await assert.rejects(f.run({branchFrom:{threadId:'original',turnId:'one'},recoverFromTranscript:true}),/未提交|unsupported/)
  assert.deepEqual(f.threads,[])
  assert.ok(!f.calls.some(m=>['thread/start','thread/resume','turn/start'].includes(m.method)))
})

const handoff = {
  projectChat:false,readOnly:false,terminalSandbox:false,unattended:false,
  branchFrom:{threadId:'discussion',turnId:'agreed'},recoverFromTranscript:true,
  prompt:'新增要求',recoveryPrompt:()=>assert.fail('不可回退到文字交接'),
  meetingSession:{isTopic:false,compactTools:true}
}
const workHandoff = {...handoff,threadId:'execution',branchFrom:{threadId:'execution',turnId:'delivered'},
  meetingSession:{isTopic:true,workHandoff:true}}
function testHandoffs(name,run) {
  for(const [label,input] of [['协作',handoff],['单人点名',workHandoff]])
    test('Codex '+label+name,t=>run(t,input))
}
function handoffServer({reject,change=()=>{},turnError}={}) {
  const normal=codex({})
  return (msg,reply,send)=>{
    const {id,method,params}=msg
    if (method==='config/read') return reply({config:{mcp_servers:{plugin:{enabled:true}}}})
    if (method==='thread/fork' && reject) return send({id,error:reject})
    if (['thread/fork','thread/start','thread/resume'].includes(method)) {
      const thread=method==='thread/fork'?{id:'worker',forkedFromId:params.threadId,turns:[{id:params.lastTurnId}]}:
        {id:params.threadId||'fresh'}
      const cwd=params.cwd
      const session={cwd,thread,approvalPolicy:params.approvalPolicy,
        sandbox:{type:params.sandbox==='read-only'?'readOnly':'workspaceWrite',writableRoots:[],networkAccess:false}}
      change(session,method)
      return reply(session)
    }
    if (method==='turn/start' && turnError) return send({id,error:turnError})
    return normal(msg,reply,send)
  }
}

test('Codex 单人点名从已交付的回合转到当前工作区，只向新分支提交增量',async t=>{
  const f=await fixture(t,'codex',handoffServer())
  const pool={take:()=>assert.fail('不能复用原会话连接'),park:()=>false}
  let timing
  const result=await f.run({...workHandoff,meetingSession:{...workHandoff.meetingSession,pool},onTiming:v=>timing=v})
  assert.equal(result.threadId,'worker')
  assert.deepEqual(f.threads,['worker'])
  assert.equal(timing.sessionMode,'fork')
  assert.equal(timing.forkFrom,'execution')
  assert.ok(!f.calls.some(m=>['thread/start','thread/resume'].includes(m.method)))
  const {params}=f.calls.find(m=>m.method==='thread/fork')
  assert.equal(params.threadId,'execution')
  assert.equal(params.lastTurnId,'delivered')
  assert.equal(params.cwd,f.cwd)
  assert.equal(params.sandbox,'workspace-write')
  assert.equal(params.approvalPolicy,'never')
  assert.deepEqual(params.config.sandbox_workspace_write,{writable_roots:[],network_access:false})
  assert.deepEqual(params.config.mcp_servers,{plugin:{enabled:false}})
  assert.deepEqual(f.calls.filter(m=>m.method==='turn/start').map(m=>m.params),
    [{threadId:'worker',input:[{type:'text',text:'新增要求'}]}])
})

test('Codex 普通话题、只读、探索及缺乏完整交接条件的分支失败时不自动重建',async t=>{
  const f=await fixture(t,'codex',handoffServer({reject:{code:-32601,message:'unsupported'}}))
  for(const fields of [
    {projectChat:true},{explorationWorkspace:true},
    {meetingSession:{isTopic:true}},{meetingSession:{isTopic:true,workHandoff:'true'}},
    {meetingSession:{workHandoff:true}},{recoverFromTranscript:false},{recoveryPrompt:undefined}
  ]) await assert.rejects(f.run({...workHandoff,...fields}),/unsupported/)
  const [locked,isolated]=f.calls.filter(m=>m.method==='thread/fork').map(m=>m.params)
  assert.equal(locked.sandbox,'read-only')
  assert.equal(locked.approvalPolicy,'never')
  assert.equal(isolated.sandbox,'workspace-write')
  assert.equal(isolated.approvalPolicy,'never')
  assert.equal(isolated.config.sandbox_workspace_write.exclude_slash_tmp,true)
  assert.equal(isolated.config.sandbox_workspace_write.exclude_tmpdir_env_var,true)
  assert.deepEqual(f.threads,[])
  assert.ok(!f.calls.some(m=>['thread/start','thread/resume','turn/start'].includes(m.method)))
})

test('Codex 协作从指定讨论回合分支，首轮与续接均使用精简工具且不复用原线程',async t=>{
  const f=await fixture(t,'codex',handoffServer())
  const deny=()=>assert.fail('精简模式不能申请电脑操作')
  const timing=[]
  const observe={approveComputerUse:deny,onTiming:x=>timing.push(x)}
  await f.run({threadId:'discussion',meetingSession:{isTopic:true}})
  const result=await f.run({...handoff,...observe,threadId:'discussion'})
  assert.equal(result.threadId,'worker')
  assert.equal(timing[0].sessionMode,'fork')
  assert.equal(timing[0].forkFrom,'discussion')
  await f.run({...handoff,...observe,terminalSandbox:true,unattended:true,threadId:'worker',branchFrom:undefined})
  assert.deepEqual(f.threads,['discussion','worker','worker'])
  const sessions=f.calls.filter(m=>m.method?.startsWith('thread/')&&m.method!=='thread/unsubscribe')
  assert.deepEqual(sessions.map(m=>m.method),['thread/resume','thread/fork','thread/resume'])
  const fork=sessions[1].params
  assert.equal(fork.threadId,'discussion')
  assert.equal(fork.lastTurnId,'agreed')
  assert.equal(fork.cwd,f.cwd)
  assert.equal(fork.sandbox,'workspace-write')
  for(const {params} of sessions){
    assert.equal(params.approvalPolicy,'never')
    assert.deepEqual(params.config.mcp_servers,{plugin:{enabled:false}})
  }
  assert.deepEqual(f.launches[1],f.launches[0])
  assert.deepEqual(f.launches[2],f.launches[0])
  assert.ok(f.launches[1].includes('features.plugins=false'))
  assert.deepEqual(f.calls.filter(m=>m.method==='turn/start').map(m=>m.params.input[0].text),['另一个方向','新增要求','新增要求'])
})

test('Codex 显式使用完整协作工具时仍核对指定分支和沙箱，兼容省略来源字段的 CLI',async t=>{
  const f=await fixture(t,'codex',handoffServer({change:s=>delete s.thread.forkedFromId}))
  await f.run({...handoff,approveComputerUse:()=>false,meetingSession:{isTopic:false,compactTools:false}})
  const {params}=f.calls.find(m=>m.method==='thread/fork')
  assert.equal(params.approvalPolicy.granular.mcp_elicitations,true)
  assert.equal(params.sandbox,'workspace-write')
  assert.equal(params.lastTurnId,'agreed')
  assert.ok(!f.launches[0].includes('features.plugins=false'))
  assert.deepEqual(f.threads,['worker'])
})

for (const [what,options] of Object.entries({
  '源会话丢失':{reject:{code:-32002,message:'no rollout found for thread'}},
  'CLI 不支持分支':{reject:{code:-32601,message:'method not found'}},
  '切点丢失':{reject:{code:-32602,message:'turn not found'}},
  'CLI 忽略切点':{change:(s,m)=>{if(m==='thread/fork')s.thread.turns.push({id:'later'})}}
})) testHandoffs(what+'时仅在新会话提交一次完整背景与附件',async (t,input)=>{
  const f=await fixture(t,'codex',handoffServer(options))
  const dir=join(f.cwd,'.inputs'),image=join(dir,'test.png')
  await mkdir(dir)
  await writeFile(image,Buffer.from(png,'base64'))
  let rebuilt=0,timing
  await f.run({...input,inputImages:[image],recoveryPrompt:()=>{rebuilt++;return '完整的文字交接'},
    meetingSession:{...input.meetingSession,freshImages:()=>[image]},onTiming:v=>timing=v})
  assert.equal(rebuilt,1)
  assert.equal(timing.sessionMode,'rebuild')
  assert.equal(timing.forkFrom,undefined)
  assert.deepEqual(f.threads,['fresh'])
  assert.deepEqual(f.calls.filter(m=>['thread/start','thread/resume','thread/fork','turn/start'].includes(m.method)).map(m=>m.method),
    ['thread/fork','thread/start','turn/start'])
  const {params}=f.calls.find(m=>m.method==='turn/start')
  assert.equal(params.threadId,'fresh')
  assert.deepEqual(params.input,[{type:'text',text:'完整的文字交接'},{type:'localImage',path:image,detail:'high'}])
})

testHandoffs('拒绝错误的来源、回合参数、目录和权限，不触发文字重投',async (t,input)=>{
  const {threadId}=input.branchFrom
  const changes=[
    s=>s.thread.id=threadId,s=>s.thread.forkedFromId='another',
    s=>s.cwd=join(s.cwd,'other'),s=>s.sandbox.type='readOnly',s=>s.sandbox.type='dangerFullAccess',
    s=>s.sandbox.writableRoots.push(join(s.cwd,'..')),s=>s.runtimeWorkspaceRoots=[join(s.cwd,'..')],
    s=>s.sandbox.networkAccess=true,s=>s.approvalPolicy='on-request'
  ]
  const f=await fixture(t,'codex',handoffServer({change:s=>changes.shift()(s)}))
  await assert.rejects(f.run({...input,branchFrom:{threadId}}),/指定原会话回合/)
  while (changes.length) await assert.rejects(f.run(input),{code:'permission'})
  assert.deepEqual(f.threads,[])
  assert.ok(!f.calls.some(m=>['thread/start','thread/resume','turn/start'].includes(m.method)))
})

testHandoffs('无法确认重建会话和完整提示时不提交消息',async (t,input)=>{
  const reject={code:-32601,message:'unsupported'}
  const changes=[s=>s.thread.id=input.branchFrom.threadId,s=>s.sandbox.type='readOnly',()=>{}]
  const f=await fixture(t,'codex',handoffServer({reject,change:s=>changes.shift()(s)}))
  await assert.rejects(f.run(input),{code:'permission'})
  await assert.rejects(f.run(input),{code:'permission'})
  await assert.rejects(f.run({...input,recoveryPrompt:()=>''}),/未能重建/)
  assert.deepEqual(f.threads,[])
  assert.ok(!f.calls.some(m=>['thread/resume','turn/start'].includes(m.method)))
})

for(const [what,options] of Object.entries({
  '授权错误':{reject:{code:-32002,message:'permission denied, thread not found'}},
  '连接中断':{reject:{code:-32000,message:'connection lost'}},
  '已提交的回合出错':{turnError:{code:-32002,message:'thread not found'}}
})) testHandoffs(what+'不会触发文字重投',async (t,input)=>{
  const f=await fixture(t,'codex',handoffServer(options))
  await assert.rejects(f.run(input),/permission denied|connection lost|thread not found/)
  assert.equal(f.calls.filter(m=>m.method==='turn/start').length,options.turnError?1:0)
  assert.ok(!f.calls.some(m=>['thread/start','thread/resume'].includes(m.method)))
})

function acp({version='1.6.3',capabilities={fork:{}},branch='branch',reject,hold,usage}={}) {
  return ({method,params,id},reply,send) => {
    const update = (value,sessionId='branch') => send({method:'session/update',params:{sessionId,update:value}})
    if (method === 'initialize') reply({protocolVersion:1,agentInfo:{version},agentCapabilities:{sessionCapabilities:capabilities}})
    if (method === 'session/fork') {
      if (reject) send({id,error:{code:-32602,message:'private text'}})
      else reply({sessionId:branch})
    }
    if (method === 'session/new') reply({sessionId:'branch'})
    if (method === 'session/resume') reply({})
    if (['session/set_model','session/set_mode'].includes(method)) reply({})
    if (method === 'session/prompt') {
      update({sessionUpdate:'agent_message_chunk',messageId:'other',content:{type:'text',text:'旧回复'}},'original')
      update({sessionUpdate:'agent_thought_chunk',messageId:'hidden',content:{type:'text',text:'草稿'}})
      update({sessionUpdate:'usage_update',used:900,size:1000})
      send({id:0,method:'session/request_permission',params:{sessionId:params.sessionId}})
      send({id:100,method:'fs/read_text_file',params:{sessionId:params.sessionId}})
      for(const [messageId,text] of [['step-2','好\u2028'],['step-3','完成']]) {
        update({sessionUpdate:'agent_message_chunk',messageId,content:{type:'text',text}})
      }
      if (!hold) reply({stopReason:'end_turn',usage:usage || {inputTokens:2067,outputTokens:1276,
        cachedReadTokens:18341,cachedWriteTokens:0,thoughtTokens:1214,totalTokens:21684}})
    }
  }
}

test('Gemini ACP 在消息所在回合后分支，仅输出本会话的助手文本，按单轮记录缓存与推理',async t => {
  const f = await fixture(t,'gemini',acp())
  const result = await f.run({threadId:'original',branchFrom:{threadId:'original',turnId:'step-1'},
    model:'gemini-4-carbon',reasoningEffort:'medium',approve:()=>assert.fail('不应走工位审批')})
  assert.deepEqual(f.threads,['branch'])
  assert.deepEqual(f.deltas,['好\u2028','完成'])
  assert.deepEqual(result,{threadId:'branch',turnId:'step-3',text:'好\u2028完成',modelUsage:{
    model:'gemini-4-carbon-medium',input_tokens:20408,cached_input_tokens:18341,cache_write_input_tokens:0,
    output_tokens:1276,reasoning_output_tokens:1214,total_tokens:21684}})
  assert.ok(f.calls.every(m=>m.jsonrpc==='2.0'))
  assert.deepEqual(f.calls.filter(m=>m.method).map(m=>m.method),
    ['initialize','session/fork','session/set_model','session/set_mode','session/prompt'])
  const fork = f.calls[1].params
  assert.equal(fork.sessionId,'original')
  assert.deepEqual(fork.mcpServers,[])
  assert.deepEqual(fork._meta,{jetbrains:{air:{fork:{version:1,messageId:'step-1'}}}})
  assert.deepEqual(f.calls[2].params,{sessionId:'branch',modelId:'gemini-4-carbon-medium'})
  assert.deepEqual(f.calls[3].params,{sessionId:'branch',modeId:'plan'})
  assert.equal(f.calls[4].params.sessionId,'branch')
  assert.deepEqual(f.calls.find(m=>m.id===0).result,{outcome:{outcome:'cancelled'}})
  assert.equal(f.calls.find(m=>m.id===100).error.code,-32601)
})

test('Gemini 整体分支、新会话、原生续接互不替代，不采纳不一致的用量',async t => {
  const f = await fixture(t,'gemini',acp({version:'1.5.23',usage:{inputTokens:1,totalTokens:300,outputTokens:2}}))
  const result = await f.run({branchFrom:{threadId:'original'}})
  assert.equal(result.modelUsage,undefined)
  assert.ok(!('_meta' in f.calls[1].params))
  assert.equal(f.calls[2].params.modelId,'gemini-4-neon-high')
  await f.run()
  await f.run({threadId:'branch'})
  assert.deepEqual(f.calls.filter(m=>/^session\/(fork|new|resume)$/.test(m.method)).map(m=>m.method),
    ['session/fork','session/new','session/resume'])
})

test('Gemini 仅在续接前明确缺失会话时允许重建，分支和消息提交失败不重放',async t => {
  const normal = acp()
  let failAt = 'session/resume', rebuilt = 0
  const f = await fixture(t,'gemini',(msg,reply,send)=>{
    if (msg.method === failAt) return send({id:msg.id,error:{code:-32002,message:'session not found'}})
    normal(msg,reply,send)
  })
  const options={threadId:'branch',recoverFromTranscript:true,recoveryPrompt:()=>{ rebuilt++; return '完整的对话背景' }}
  const result = await f.run(options)
  assert.equal(result.turnId,'step-3')
  assert.match(f.calls.find(m=>m.method==='session/prompt').params.prompt[0].text,/完整的对话背景/)
  failAt = 'session/fork'
  await assert.rejects(f.run({...options,branchFrom:{threadId:'original'}}),/找不到原 Gemini 会话/)
  failAt = 'session/prompt'
  await assert.rejects(f.run(options),{unconfirmedTurn:true})
  assert.equal(rebuilt,1)
  assert.equal(f.calls.filter(m=>m.method==='session/new').length,1)
  assert.equal(f.calls.filter(m=>m.method==='session/prompt').length,2)
})

for (const [name,options] of Object.entries({
  '原生分支不可用':{capabilities:{}},
  '仅支持完整分支':{version:'1.5.27'},
  '原会话被复用':{branch:'original'},
  '分支点失效':{reject:true}
})) test('Gemini '+name+'时不投递消息',async t => {
  const f = await fixture(t,'gemini',acp(options))
  await assert.rejects(f.run({branchFrom:{threadId:'original',turnId:'step-1'},recoverFromTranscript:true}),
    error=>error.message.includes('分支') && !error.message.includes('private text'))
  assert.deepEqual(f.threads,[])
  assert.ok(!f.calls.some(m=>['session/new','session/resume','session/prompt'].includes(m.method)))
})

test('Gemini 中止时发送 session/cancel，不继续推送内容，关闭进程并清除健康检查',async t => {
  const f = await fixture(t,'gemini',acp({hold:true}))
  const controller = new AbortController()
  const probes = [], chunks = []
  await assert.rejects(f.run({signal:controller.signal,onDelta:text=>{
    chunks.push(text)
    controller.abort(new Error('停止项目对话'))
  },onHealthProbe:fn=>probes.push(fn)}),/停止项目对话/)
  assert.deepEqual(chunks,['好\u2028'])
  assert.equal(f.calls.at(-1).method,'session/cancel')
  assert.equal(probes[0](),false)
  assert.equal(probes.at(-1),null)
})

test('无效分支参数与不支持分支的接入方式在启动前报错',async () => {
  for (const branchFrom of [{},{threadId:' '},{threadId:'source',turnId:''}]) {
    await assert.rejects(runAgent({engine:'codex',prompt:'测试',branchFrom}),/原会话/)
  }
  for (const engine of ['gemini','deepseek']) {
    await assert.rejects(runAgent({engine,prompt:'测试',branchFrom:{threadId:'source'}}),/不支持/)
  }
})

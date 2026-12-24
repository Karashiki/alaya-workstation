import assert from 'node:assert/strict'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {createStore} from '../store.mjs'
import {createStudio} from '../studio.mjs'
import {canBuildUnity} from '../unity-tool.mjs'

async function until(check,label) {
  for(let i=0;i<600;i++) {
    const value=check()
    if(value) return value
    await delay(10)
  }
  assert.fail(label)
}
function put(root,file,text) {
  mkdirSync(dirname(join(root,file)),{recursive:true})
  writeFileSync(join(root,file),text)
}
function fixture(t,{engine='codex',agent,build,unity=true,shared=true}={}) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-unity-studio-')))
  const profile=join(root,'profile'),temp=join(root,'temp')
  mkdirSync(profile)
  mkdirSync(temp)
  const env={HOME:profile,LOCALAPPDATA:profile,USERPROFILE:profile,TMP:temp,TEMP:temp,TMPDIR:temp,
    CODEX_HOME:profile,CODEX_BIN:join(profile,'no-codex'),AGY_BIN:join(profile,'no-agy')}
  const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]))
  Object.assign(process.env,env)
  const store=createStore(join(root,'data'))
  const builds=[],calls=[],plans=[]
  let worker
  const studio=createStudio(store,{availability:()=>({codex:true,gemini:true}),
    unityEditor:{
      async resolveUnityEditor(version) { assert.equal(version,'2022.3.62f3');return 'fixture' },
      async runUnityEditor(options) {
        builds.push(options)
        if(build) return build(options)
        put(options.outputDir,'Test.exe','new')
        put(options.outputDir,'Test_Data/data.bin','test')
        put(options.outputDir,'UnityPlayer.dll','dll')
        return {ok:true,executable:'Test.exe',exitCode:0}
      }
    },
    async runAgent(o) {
      if(o.outputSchema?.properties?.action) {
        plans.push(o)
        const first=plans.length===1
        return {text:JSON.stringify({title:'构建',summary:first?'分配工作':'汇总',action:first?'dispatch':'deliver',
          deliveryType:'conversation',assignments:first?[{workerId:worker.id,kind:'work',instruction:'请打包 Windows 版本',artifactIds:[]}]:[],
          artifactIds:[],reviewerIds:[]})}
      }
      calls.push(o)
      return agent(o,calls.length)
    }
  })
  t.after(async()=>{
    studio.shutdown()
    await until(()=>studio.idle(),'未释放模拟员工')
    store.close()
    for(const [k,v] of Object.entries(previous)) {
      if(v===undefined) delete process.env[k]; else process.env[k]=v
    }
    assert.equal(realpathSync.native(root),root)
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  const act=(action,data)=>studio.action({action,...data})
  const p=act('project.create',{name:'模拟工程',settings:{sharedWorkspace:shared},pm:{name:'主持',engine:'codex'}})
  worker=act('worker.create',{projectId:p.id,name:'开发',role:'制作工程',engine,toolProfile:'development',executionMode:'strict'})
  const workspace=store.sharedWorkspace(p.id)
  if(unity) {
    put(workspace,'Assets/test.cs','original')
    put(workspace,'Packages/manifest.json','{}')
    put(workspace,'ProjectSettings/ProjectVersion.txt','m_EditorVersion: 2022.3.62f3\n')
    put(workspace,'Builder/Old.exe','old')
  }
  const approvals=()=>store.rows('approvals').filter(a=>a.kind==='unity-build')
  const start=()=>act('chat.send',{workerId:worker.id,text:'打包 Windows 版本',mode:'new'})
  const pending=()=>until(()=>approvals().find(a=>a.status==='pending'),'未收到审批 '+JSON.stringify(store.rows('runs').map(r=>r.error)))
  const resolve=(a,approved)=>act('approval.resolve',{approvalId:a.id,approved})
  const done=async id=>{
    await until(()=>studio.idle() && !store.rows('runs').some(r=>r.status==='queued'),'任务未完成')
    return store.get('runs',id)
  }
  return {store,workspace,profile,act,p,worker,calls,plans,builds,approvals,start,pending,resolve,done}
}

test('工位原生调用仅接受空对象，审批绑定当时快照，构建结果进入本轮交付',async t=>{
  let invalid,result,seen
  const f=fixture(t,{async agent(o) {
    invalid=await o.unityBuild({command:'unsafe'})
    result=await o.unityBuild({})
    return {text:'构建已返回'}
  },async build({projectDir,outputDir}) {
    seen=[readFileSync(join(projectDir,'Assets/test.cs'),'utf8'),existsSync(join(projectDir,'Builder'))]
    put(outputDir,'Test.exe','new')
    return {ok:true,executable:'Test.exe',exitCode:0}
  }})
  const run=f.start(),a=await f.pending()
  assert.equal(invalid.ok,false)
  assert.equal(a.runId,run.id)
  assert.equal(f.store.get('runs',run.id).status,'waiting')
  assert.equal(f.builds.length,0)
  assert.match(a.description,/模拟工程.*开发/)
  assert.match(a.description,/3 个文件，SHA-256 [0-9a-f]{64}/)
  assert.match(a.description,/沙箱外/)
  assert.ok(!a.description.includes(f.profile))
  put(f.workspace,'Assets/test.cs','later')
  f.resolve(a,true)
  const finished=await f.done(run.id)
  assert.equal(finished.status,'completed',finished.error)
  assert.deepEqual(seen,['original',false])
  assert.equal(result.ok,true,result.error)
  assert.equal(finished.unityBuild.executable,result.executable)
  assert.ok(a.description.includes(result.sourceHash))
  assert.match(result.executable,/^Builds\/Windows-x64\/[^/]+\/Test\.exe$/)
  assert.equal(readFileSync(join(f.workspace,result.executable),'utf8'),'new')
  assert.equal(readFileSync(join(f.workspace,'Builder/Old.exe'),'utf8'),'old')
  assert.ok(f.store.rows('artifacts').some(x=>x.runId===run.id && x.shared && x.name===result.executable))
  assert.ok(f.store.rows('messages').some(x=>x.runId===run.id && x.content.includes(result.executable)))
  assert.equal(existsSync(f.builds[0].projectDir),false)
  assert.equal((await f.calls[0].unityBuild({})).ok,false)
  assert.equal(f.approvals().length,1)
})

for(const engine of ['gemini','codex']) test('会议 '+engine+' 兼容调用只在工位获批后执行，返回原员工会话',async t=>{
  const f=fixture(t,{engine,agent:(o,i)=>i===1?{text:'<unity-build/>',threadId:'same-thread'}:{text:'收到构建结果'}})
  const m=f.act('meeting.open',{projectId:f.p.id,text:'请打包 Windows 版本'})
  const a=await f.pending()
  assert.equal(f.store.get('runs',a.runId).roomId,m.id)
  assert.equal(a.workerId,f.worker.id)
  assert.equal(f.plans.length,1)
  assert.match(f.plans[0].prompt,/unity_build_windows/)
  assert.equal(f.plans[0].unityBuild,undefined)
  assert.match(f.calls[0].prompt,/unity_build_windows/)
  assert.equal(await f.calls[0].approve('cmd'),false)
  assert.equal(f.builds.length,0)
  f.resolve(a,true)
  const run=await f.done(a.runId)
  assert.equal(run.status,'completed',run.error)
  assert.equal(f.calls.length,2)
  assert.equal(f.calls[1].threadId,'same-thread')
  assert.equal(run.unityBuild.ok,true,run.unityBuild.error)
  assert.ok(f.calls[1].prompt.includes(run.unityBuild.executable))
  assert.equal(f.builds.length,1)
  assert.equal(f.approvals().length,1)
  assert.equal(f.plans.length,2)
  assert.ok(f.store.get('meetings',m.id).entries.some(e=>JSON.stringify(e).includes(run.unityBuild.executable)))
})

for(const action of ['reject','cancel']) test('审批时'+action+' 不启动编辑器、不留下待办或临时项目',async t=>{
  const f=fixture(t,{async agent(o) {
    await o.unityBuild({})
    await o.unityBuild({})
    return {text:'结束'}
  }})
  const run=f.start(),a=await f.pending()
  if(action==='reject') f.resolve(a,false)
  else f.act('run.cancel',{runId:run.id})
  const finished=await f.done(run.id)
  assert.equal(finished.status,action==='reject'?'completed':'cancelled')
  if(action==='reject') assert.equal(finished.unityBuild.ok,false)
  assert.deepEqual(f.approvals().map(x=>x.status),['rejected'])
  assert.throws(()=>f.resolve(a,true))
  assert.equal(f.builds.length,0)
  assert.ok(!readdirSync(f.profile).some(x=>x.startsWith('alaya-unity-')))
  assert.ok(!existsSync(join(f.workspace,'Builds')))
})

test('授权失败保留错误和退出码，不发布旧文件，不重复申请',async t=>{
  const f=fixture(t,{agent:()=>({text:'<unity-build/>'}),build:()=>({ok:false,exitCode:199,error:'授权通信失败（退出码 199）。'})})
  const run=f.start()
  f.resolve(await f.pending(),true)
  const finished=await f.done(run.id)
  assert.equal(finished.unityBuild.ok,false)
  assert.equal(finished.unityBuild.exitCode,199)
  assert.equal(f.calls.length,2)
  assert.equal(f.approvals().length,1)
  assert.ok(f.store.rows('messages').some(x=>x.runId===run.id && x.content.includes('199')))
  assert.ok(!existsSync(join(f.workspace,'Builds')))
})

test('审批期间替换副本，会在启动编辑器前被拒绝',async t=>{
  const f=fixture(t,{async agent(o) {
    const result=await o.unityBuild({})
    return {text:result.error}
  }})
  const run=f.start(),a=await f.pending()
  const stage=readdirSync(f.profile).find(x=>x.startsWith('alaya-unity-'))
  put(join(f.profile,stage),'project/Assets/test.cs','changed')
  f.resolve(a,true)
  const finished=await f.done(run.id)
  assert.equal(finished.unityBuild.ok,false)
  assert.match(finished.unityBuild.error,/变化/)
  assert.equal(f.builds.length,0)
  assert.equal(existsSync(join(f.profile,stage)),false)
  assert.equal(readFileSync(join(f.workspace,'Assets/test.cs'),'utf8'),'original')
})

test('不同员工可同时准备构建，审批后依次使用 Unity 编辑器',async t=>{
  const release=Promise.withResolvers()
  let busy=0,peak=0
  const f=fixture(t,{async agent(o) {
    const result=await o.unityBuild({})
    assert.ok(result.ok,result.error)
    return {text:'构建成功'}
  },async build({outputDir}) {
    peak=Math.max(peak,++busy)
    await release.promise
    put(outputDir,'Test.exe','new')
    busy--
    return {ok:true,executable:'Test.exe',exitCode:0}
  }})
  const w=f.act('worker.create',{projectId:f.p.id,name:'开发二',role:'制作工程',engine:'codex',toolProfile:'development'})
  const first=f.start(),second=f.act('chat.send',{workerId:w.id,text:'构建',mode:'new'})
  try {
    await until(()=>f.approvals().length===2,'两个构建未同时进入审批')
    for(const approval of f.approvals()) f.resolve(approval,true)
    await until(()=>f.builds.length && f.store.rows('events').some(e=>e.text.includes('等待其他构建释放')),'没有等待编辑器')
    assert.equal(f.builds.length,1)
  } finally {release.resolve()}
  for(const run of [first,second]) assert.equal((await f.done(run.id)).status,'completed')
  assert.equal(peak,1)
  assert.equal(f.builds.length,2)
})

test('已批准的构建中途取消，先停止编辑器再回滚当前任务',async t=>{
  let stopped=false
  const f=fixture(t,{async agent(o) {
    put(o.cwd,'Assets/test.cs','修改')
    await o.unityBuild({})
    return {text:'不应送达'}
  },async build({signal,projectDir}) {
    await new Promise(done=>signal.addEventListener('abort',done,{once:true}))
    await delay(20)
    stopped=existsSync(projectDir) && readFileSync(join(projectDir,'Assets/test.cs'),'utf8')==='修改' &&
      readFileSync(join(f.workspace,'Assets/test.cs'),'utf8')==='original'
    return {ok:false,error:'取消'}
  }})
  const run=f.start()
  f.resolve(await f.pending(),true)
  await until(()=>f.builds.length,'构建没有启动')
  f.act('run.cancel',{runId:run.id})
  const finished=await f.done(run.id)
  assert.equal(finished.status,'cancelled')
  assert.equal(stopped,true)
  assert.equal(readFileSync(join(f.workspace,'Assets/test.cs'),'utf8'),'original')
  assert.equal(existsSync(f.builds[0].projectDir),false)
  assert.equal(existsSync(join(f.workspace,'Builds')),false)
})

test('只读、个人工位和非 Unity 任务不能触发构建，普通回答中的引用不触发',async t=>{
  const run={kind:'room-work',shared:true}
  const w={engine:'gemini',toolProfile:'development'}
  assert.equal(canBuildUnity(run,{...w,executionMode:'files'}),false)
  assert.equal(canBuildUnity(run,{...w,toolProfile:'standard'}),false)
  for(const kind of ['art','room-review','chat','plan','room-coordinate']) assert.equal(canBuildUnity({...run,kind},{engine:'codex'}),false)
  assert.equal(canBuildUnity({...run,shared:false},{engine:'codex'}),false)
  const f=fixture(t,{agent:(o,i)=>i===1?{text:'<unity-build/>',unityBuildBlocked:true}:{text:'请勿使用 <unity-build/> 进行测试'}})
  const first=f.start()
  await f.done(first.id)
  assert.ok(f.store.rows('messages').some(x=>x.runId===first.id && x.content.includes('只读')))
  await f.done(f.start().id)
  rmSync(join(f.workspace,'ProjectSettings/ProjectVersion.txt'))
  await f.done(f.start().id)
  assert.equal(f.calls.length,3)
  assert.equal(f.calls[2].unityBuild,undefined)
  assert.equal(f.approvals().length,0)
  assert.equal(f.builds.length,0)
})

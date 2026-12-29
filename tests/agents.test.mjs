import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import timers from 'node:timers/promises'
import { runAgent } from '../agents.mjs'
import { VERSION } from '../version.mjs'
import { createMeetingSessions } from '../meeting-sessions.mjs'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
const startup = ['initialize','initialized',...(process.platform==='win32' ? ['command/exec'] : [])]
const fixture = `
import {createInterface} from 'node:readline'
const lines = createInterface({input:process.stdin})
const send = message => console.log(JSON.stringify(message))
const threadId = 'existing-thread'
const turnId = 'test-turn'
const note = (method, params) => send({method, params:{threadId,turnId,...params}})
for await (const line of lines) {
  const {id,method,params,result} = JSON.parse(line)
  if (method==='initialize') send({id,result:{}})
  if (method==='command/exec') send({id,result:{exitCode:0,stdout:'',stderr:''}})
  if (method==='thread/unsubscribe') send({id,result:{status:'unsubscribed'}})
  if (method==='thread/resume') {
    if (params.threadId!==threadId || params.sandbox!=='workspace-write' || params.approvalPolicy!=='on-request') process.exit(7)
    send({id,result:{thread:{id:threadId}}})
  }
  if (method==='turn/start') {
    if (!params.input[0].text.includes('$imagegen')) process.exit(8)
    send({id,result:{turn:{id:turnId}}})
    note('turn/started',{turn:{id:turnId}})
    send({id:'check',method:'item/commandExecution/requestApproval',params:{command:'sample command',cwd:process.cwd()}})
  }
  if (id==='check') {
    if (result.decision!=='accept') process.exit(9)
    note('item/completed',{item:{id:'a',type:'agentMessage',phase:'commentary',text:'中间进度'}})
    note('item/agentMessage/delta',{itemId:'b',delta:'已'})
    note('item/agentMessage/delta',{itemId:'b',delta:'完成'})
    note('item/completed',{item:{id:'b',type:'agentMessage',phase:'final_answer',text:'已完成'}})
    note('item/completed',{item:{id:'image',type:'imageGeneration',status:'completed',result:'${png}'}})
    note('turn/completed',{turn:{id:turnId,status:'completed'}})
  }
}
`

function mockCli(t, script, launch) {
  const nativeSpawn = childProcess.spawn
  const replacement = t.mock.method(childProcess, 'spawn', (_cmd, args, options) => {
    assert.deepEqual(args, ['app-server', '--listen', 'stdio://', '-c', 'thread_unload_delay_secs=0'])
    assert.equal(options.env.DEEPSEEK_API_KEY, undefined)
    for (const name of Object.keys(options.env)) assert.doesNotMatch(name,/^CODEX_(INTERNAL_ORIGINATOR_OVERRIDE|THREAD_ID|SESSION_ID|TOOL_CALL_ID)$/i)
    const start=(binary=process.execPath)=>nativeSpawn(binary, ['--input-type=module', '-e', script], options)
    return launch ? launch(options, start) : start()
  })
  syncBuiltinESMExports()
  t.after(() => { replacement.mock.restore(); syncBuiltinESMExports() })
}

test('Codex resumes an isolated thread, forwards approval and imports native image bytes', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alaya-protocol-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  mockCli(t, fixture)
  const decisions = [], threads = [], chunks = []
  const result = await runAgent({
    engine: 'codex', cwd: directory, prompt: '测试', threadId: 'existing-thread', art: true,
    signal: AbortSignal.timeout(10_000),
    approve: async question => { decisions.push(question); return true },
    onDelta: async delta => chunks.push(delta),
    onThread: async thread => threads.push(thread)
  })
  assert.deepEqual(threads, ['existing-thread'])
  assert.equal(chunks.join(''), '已完成')
  assert.match(decisions[0], /sample command/)
  assert.equal(result.text, '已完成')
  assert.equal(result.threadId, 'existing-thread')
  assert.equal(result.imagePaths.length, 1)
  assert.equal(result.generatedHashes[0],(await import('node:crypto')).createHash('sha256').update(png,'base64').digest('hex'))
  assert.equal(await readFile(result.imagePaths[0], 'base64'), png)
})

test('Codex 保留历史命令输出和新回复中的 Unicode 行、段分隔符', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'alaya-stdio-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  mockCli(t, String.raw`
    import {createInterface} from 'node:readline'
    import {setTimeout as delay} from 'node:timers/promises'
    const threadId='existing-thread', turnId='new-turn', text='甲\u2028乙\u2029丙'
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method}=JSON.parse(line)
      if (method==='initialize' || method==='thread/unsubscribe') console.log(JSON.stringify({id,result:{}}))
      if (method==='command/exec') console.log(JSON.stringify({id,result:{exitCode:0,stdout:'',stderr:''}}))
      if (method==='thread/resume') {
        const item={type:'commandExecution',aggregatedOutput:text}
        console.log(JSON.stringify({id,result:{thread:{id:threadId,turns:[{items:[item]}]}}}))
      }
      if (method==='turn/start') {
        const item={id:'final',type:'agentMessage',phase:'final_answer',text}
        const frames=[
          {id,result:{turn:{id:turnId}}},
          {method:'item/completed',params:{threadId,turnId,item}},
          {method:'turn/completed',params:{threadId,turnId,turn:{id:turnId,status:'completed'}}}
        ]
        const bytes=Buffer.from(frames.map(frame=>JSON.stringify(frame)).join('\r\n')+'\r\n')
        const split=bytes.indexOf('\u2029')+1
        process.stdout.write(bytes.subarray(0,split))
        await delay(10)
        process.stdout.write(bytes.subarray(split))
      }
    }
  `)
  const result = await runAgent({engine:'codex',cwd,threadId:'existing-thread',prompt:'继续',signal:AbortSignal.timeout(10000)})
  assert.equal(result.threadId, 'existing-thread')
  assert.equal(result.text, '甲\u2028乙\u2029丙')
})

test('unattended comic turns transmit the staged image and review schema and decline interactive approvals', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alaya-art-review-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const staged = path.join(directory, '.inputs')
  const file = path.join(staged, '校门.png')
  await mkdir(staged)
  await writeFile(file, Buffer.from(png, 'base64'))
  const schema = { type:'object', properties:{passed:{type:'boolean'}}, required:['passed'], additionalProperties:false }
  mockCli(t, `
    import assert from 'node:assert/strict'
    import path from 'node:path'
    import {readFileSync} from 'node:fs'
    import {createInterface} from 'node:readline'
    const send = message => console.log(JSON.stringify(message))
    const threadId='review', turnId='turn-review'
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params,result}=JSON.parse(line)
      if(method==='initialize') send({id,result:{}})
      if(method==='command/exec') send({id,result:{exitCode:0,stdout:'',stderr:''}})
      if(method==='thread/unsubscribe') send({id,result:{status:'unsubscribed'}})
      if(method==='thread/start') {
        assert.equal(params.approvalPolicy,'never')
        assert.equal(params.sandbox,'workspace-write')
        send({id,result:{thread:{id:threadId}}})
      }
      if(method==='turn/start') {
        assert.deepEqual(params.outputSchema,${JSON.stringify(schema)})
        assert.deepEqual(params.input[1],{type:'localImage',path:path.join(process.cwd(),'.inputs','校门.png'),detail:'high'})
        assert.equal(readFileSync(params.input[1].path,'base64'),'${png}')
        send({id,result:{turn:{id:turnId}}})
        send({id:'approval',method:'item/commandExecution/requestApproval',params:{command:'sample command'}})
      }
      if(id==='approval') {
        assert.equal(result.decision,'decline')
        send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',id:'final',phase:'final_answer',text:'{"passed":true}'}}})
        send({method:'turn/completed',params:{threadId,turnId,turn:{status:'completed'}}})
      }
    }
  `)
  const opts = {engine:'codex',cwd:directory,prompt:'审查漫画',unattended:true,outputSchema:schema,signal:AbortSignal.timeout(10000),approve:()=>assert.fail('Unexpected approval')}
  const reply = await runAgent({...opts,inputImages:[file]})
  assert.deepEqual(JSON.parse(reply.text),{passed:true})
  const outside = path.join(directory,'unselected.png')
  await writeFile(outside,Buffer.from(png,'base64'))
  await assert.rejects(runAgent({...opts,inputImages:[outside]}), /图片路径超出/)
  await writeFile(file, 'fake png')
  await assert.rejects(runAgent({...opts,inputImages:[file]}), /不是有效/)
})

const provisioningError = 'exec failed: windows sandbox: app runtime provisioning service is unavailable; refusing helper fallback'

async function toolCli(t, preflightError = null) {
  const cwd=await mkdtemp(path.join(tmpdir(),'alaya-codex-tools-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  mockCli(t, `
    import {appendFileSync} from 'node:fs'
    import {createInterface} from 'node:readline'
    const send=message=>console.log(JSON.stringify(message))
    const threadId='tool-thread', turnId='tool-turn', error=${JSON.stringify(preflightError)}
    const notify=(method,params)=>send({method,params:{threadId,turnId,...params}})
    for await(const line of createInterface({input:process.stdin})) {
      const {id,method,params}=JSON.parse(line)
      if(method==='turn/steer') send({id,result:{turnId}})
      appendFileSync('methods.txt',method+'\\n')
      if(method==='initialize'||method==='thread/unsubscribe') send({id,result:{}})
      if(method==='command/exec') send(error?{id,error}:{id,result:{exitCode:0,stdout:'',stderr:''}})
      if(method==='thread/start') send({id,result:{thread:{id:threadId}}})
      if(method==='turn/start') {
        const {items,text}=JSON.parse(params.input[0].text.split('\\n').find(line=>line.startsWith('{')))
        send({id,result:{turn:{id:turnId}}})
        for(const item of items) notify('item/completed',{item})
        notify('item/completed',{item:{type:'agentMessage',id:'final',phase:'final_answer',text}})
        notify('turn/completed',{turn:{id:turnId,status:'completed'}})
      }
    }
  `)
  const events=[]
  const run=(items,text='已完成',meetingSession,art=false,options={})=>runAgent({engine:'codex',cwd,unattended:true,meetingSession,art,
    prompt:JSON.stringify({items,text}),signal:AbortSignal.timeout(10000),onEvent:event=>events.push(event),...options})
  return {cwd,events,run}
}

test('监控中止美术回合时，最后一张已生成但尚未落盘的图片可进入阶段快照',async t=>{
  const {run,cwd}=await toolCli(t)
  const controller=new AbortController()
  const reason=Object.assign(new Error('检测到停滞'),{code:'stalled'})
  await assert.rejects(run([{id:'first',type:'imageGeneration',status:'completed',result:png}],
    '未交付',{roomId:'art-room',topic:'worker',batchArt:true},true,{
      signal:controller.signal,onActivity:event=>{if(event?.type==='artifact') controller.abort(reason)}
    }),{code:'stalled'})
  const file=(await readdir(cwd)).find(name=>/^art-.*\.png$/.test(name))
  assert.ok(file)
  assert.deepEqual(await readFile(path.join(cwd,file)),Buffer.from(png,'base64'))
})

test('美术分批提醒只发送一次，超时接续允许直接复用已落盘图片',async t=>{
  const {run,events,cwd}=await toolCli(t);
  const session={roomId:'art-room',topic:'worker',batchMinutes:30,progress:true};
  const items=Array.from({length:9},(_,i)=>({id:String(i),type:'imageGeneration',status:'completed',result:png}));
  const first=await run(items,'首批完成',session,true);
  assert.equal(first.generatedHashes.length,1);
  assert.equal(events.filter(e=>e.includes('已提醒画师')).length,1);
  const second=await run([],'已复用',session,true);
  assert.equal(second.imagePaths,undefined);
  assert.equal((await readFile(path.join(cwd,'methods.txt'),'utf8')).split('\n').filter(m=>m==='turn/steer').length,1);
});

test('Windows 沙箱预检失败时，在建会话和提交模型请求前停止', {skip:process.platform!=='win32'}, async t=>{
  const {cwd,run}=await toolCli(t,{code:-32603,message:provisioningError})
  await assert.rejects(run([]),{code:'CODEX_RUNTIME_UNAVAILABLE'})
  assert.deepEqual((await readFile(path.join(cwd,'methods.txt'),'utf8')).trim().split('\n'),startup)
})

test('打包的嵌套工具只提醒一次范围，不将成功调用误判为失败',async t=>{
  const {run,events}=await toolCli(t)
  const items=Array.from({length:15},(_,i)=>({id:String(i),type:'mcpToolCall',status:'completed'}))
  await run(items,'完成',{roomId:'m',topic:'worker',phase:'design',prefix:''})
  assert.ok(!events.some(e=>e.includes('打包已调用')))
  await run(items,'完成',{roomId:'m',topic:'worker',phase:'package',prefix:''})
  assert.equal(events.filter(e=>e.includes('打包已调用')).length,1)
  assert.ok(!events.some(e=>e.includes('失败')))
})

test('连续浏览器启动失败只对本任务发一次止损提示，保留交付且不输出诊断原文',async t=>{
  const {cwd,events,run}=await toolCli(t)
  const fail={type:'commandExecution',status:'failed',exitCode:1,aggregatedOutput:'Chrome 启动超时 private-log'}
  const ok={type:'commandExecution',status:'completed',exitCode:0}
  const result=await run([fail,ok,fail,fail,fail],'压缩包已交付',{roomId:'m',topic:'worker',prefix:''})
  assert.equal(result.text,'压缩包已交付')
  assert.equal((await readFile(path.join(cwd,'methods.txt'),'utf8')).split('turn/steer').length,2)
  assert.doesNotMatch(events.join('\n'),/private-log/)
  assert.ok(events.some(e=>e.includes('已通知员工')))
})

test('普通工具失败仅记录脱敏摘要，命令、补丁和模型回答中的诊断文字不触发环境故障',async t=>{
  const {events,run}=await toolCli(t)
  const result=await run([
    {type:'commandExecution',status:'completed',exitCode:2,command:'private-command '+provisioningError,aggregatedOutput:'private-log'},
    {type:'fileChange',status:'failed',changes:[{path:'private-path',diff:provisioningError}]},
    {type:'commandExecution',status:'declined',command:'private-command'},
    {type:'commandExecution',status:'completed',exitCode:0,aggregatedOutput:provisioningError}
  ],provisioningError)
  assert.equal(result.text,provisioningError)
  assert.deepEqual(events.filter(e=>e.includes('失败')),['命令执行失败（退出码 2）','文件修改失败','命令执行失败（未获批准）'])
  assert.doesNotMatch(events.join('\n'),/private-|provisioning/)
})

test('回合完成不掩盖命令或文件修改的运行环境故障，只有后续同类成功才能确认恢复',async t=>{
  const {events,run}=await toolCli(t)
  const command={type:'commandExecution',status:'failed',aggregatedOutput:provisioningError+' private-log'}
  const change={type:'fileChange',status:'failed',error:{message:provisioningError+' private-path'}}
  const commandOk={type:'commandExecution',status:'completed',exitCode:0}
  const changeOk={type:'fileChange',status:'completed'}
  for(const items of [[commandOk,command,changeOk],[change,commandOk]]) {
    await assert.rejects(run(items),error=>error.code==='CODEX_RUNTIME_UNAVAILABLE' && !/private-/.test(error.message))
  }
  assert.equal((await run([command,change,commandOk,changeOk])).text,'已完成')
  assert.ok(events.includes('命令执行已恢复') && events.includes('文件修改已恢复'))
  assert.doesNotMatch(events.join('\n'),/private-|provisioning/)
})

async function simulateWriter(scenario) {
  const { appendFileSync } = await import('node:fs')
  const { createInterface } = await import('node:readline')
  const send = message => console.log(JSON.stringify(message))
  const busy = 'thread old-thread already has an active writer'
  let resumes = 0
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params} = JSON.parse(line)
    const done = result => send({id,result})
    const fail = (code,message) => send({id,error:{code,message}})
    const log = 'requests.jsonl'
    appendFileSync(log,JSON.stringify({method,params})+'\n')
    if (method==='initialize') done({})
    if (method==='command/exec') done({exitCode:0,stdout:'',stderr:''})
    if (method==='thread/resume') {
      resumes++
      if (scenario==='during-turn' || (scenario==='released' && resumes===4)) done({thread:{id:'old-thread'}})
      else if (scenario==='denied') fail(-32000,'Permission denied')
      else if (scenario==='no-resume') fail(-32601,'thread/resume method not found')
      else if (['missing','start-failed','no-id','wider'].includes(scenario)) fail(-32000,'Unknown thread')
      else fail(-32000,busy)
    }
    if (method==='thread/fork') {
      if (scenario==='fork') done({thread:{id:'forked-thread'}})
      else if (scenario==='lost-before-fork') fail(-32000,'No rollout found for thread')
      else fail(-32601,'Method not found: thread/fork')
    }
    if (method==='thread/start') {
      if (scenario==='start-failed') fail(-32000,'Could not create thread')
      else if (scenario==='no-id') done({thread:{}})
      else if (scenario==='wider') done({thread:{id:'fresh-thread'},sandbox:{type:'workspaceWrite'}})
      else done({thread:{id:'fresh-thread'}})
    }
    if (method==='turn/start') {
      const threadId=params.threadId, turnId='turn-id'
      done({turn:{id:turnId}})
      const notify = (method,fields) => send({method,params:{threadId,turnId,...fields}})
      notify('turn/started',{turn:{id:turnId}})
      if (scenario==='during-turn') notify('turn/completed',{turn:{id:turnId,status:'failed',error:{message:busy}}})
      else {
        notify('item/completed',{item:{id:'final',type:'agentMessage',phase:'final_answer',text:'会议总结'}})
        notify('turn/completed',{turn:{id:turnId,status:'completed'}})
      }
    }
    if (method==='thread/unsubscribe') done({status:'unsubscribed'})
  }
}

test('Codex writer contention is recovered before turn/start without replaying a started turn',async t=>{
  for (const [scenario,expectedId,expectedError] of [
    ['released','old-thread'], ['fork','forked-thread'], ['transcript','fresh-thread'],
    ['lost-before-fork','fresh-thread'], ['missing','fresh-thread'],
    ['no-transcript',null,/Method not found/], ['during-turn',null,/active writer/i],
    ['denied',null,/Permission denied/], ['no-resume',null,/method not found/], ['cancel',null,/cancelled while waiting/]
  ]) {
    await t.test(scenario,async t=>{
      const dir=await mkdtemp(path.join(tmpdir(),'alaya-writer-'))
      t.after(()=>rm(dir,{recursive:true,force:true}))
      const controller=new AbortController()
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])
      const waits=[]
      const nativeDelay=timers.setTimeout
      // Keep the CLI protocol real and skip the wall-clock cost of persistent locks.
      const timer=t.mock.method(timers,'setTimeout',(ms,value,options)=>{
        assert.equal(options.signal,signal)
        waits.push(ms)
        if (scenario==='cancel') {
          const pending=nativeDelay(ms,value,options)
          controller.abort(new Error('cancelled while waiting'))
          return pending
        }
        return Promise.resolve(value)
      })
      t.after(()=>{timer.mock.restore();syncBuiltinESMExports()})
      mockCli(t,`await (${simulateWriter.toString()})(${JSON.stringify(scenario)})`)
      const remembered=[]
      const prompt='原稿已出图，审稿人已对第六格给出通过结论。请提交该稿给负责人验收。'
      const recovered='此前的完整要求和版本清单\n'+prompt
      let restores=0,timing
      const turn=runAgent({engine:'codex',cwd:dir,threadId:'old-thread',prompt,unattended:true,
        onTiming:value=>{timing=value},
        recoverFromTranscript:scenario!=='no-transcript',
        recoveryPrompt:scenario==='transcript'?undefined:async()=>{restores++;return recovered},
        signal,onThread:id=>remembered.push(id)})
      if (expectedId) {
        const result=await turn
        assert.equal(result.text,'会议总结')
        assert.equal(result.threadId,expectedId)
        assert.equal(remembered.at(-1),expectedId)
        assert.equal(timing.sessionMode,expectedId==='old-thread'?'resume':expectedId==='forked-thread'?'fork':'rebuild')
        assert.equal(timing.forkFrom,scenario==='fork'?'old-thread':undefined)
        if(scenario==='fork') assert.equal(timing.writerConflicts,5)
      } else await assert.rejects(turn,expectedError)
      const log=(await readFile(path.join(dir,'requests.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line))
      const requests=method=>log.filter(r=>r.method===method)
      const turns=requests('turn/start')
      const submitted=Boolean(expectedId)||scenario==='during-turn'
      assert.equal(turns.length,Number(submitted))
      const rebuilt=scenario==='missing' || scenario==='lost-before-fork'
      assert.equal(restores,Number(rebuilt))
      for (const {params} of turns) assert.equal(params.input[0].text,rebuilt?recovered:prompt)
      const canonical=await realpath(dir)
      for(const {method,params} of log.filter(r=>['thread/resume','thread/fork','thread/start'].includes(r.method))) {
        if (method!=='thread/start') assert.equal(params.threadId,'old-thread')
        assert.equal(params.sandbox,'workspace-write')
        assert.equal(params.approvalPolicy,'never')
        assert.equal(params.cwd,canonical)
      }
      const forked=['fork','transcript','no-transcript','lost-before-fork'].includes(scenario)
      assert.deepEqual(waits, forked ? [400,800,1600,3200] :
        scenario==='released' ? [400,800,1600] : scenario==='cancel' ? [400] : [])
      assert.equal(requests('thread/resume').length,scenario==='cancel' ? 1 : waits.length+1)
      assert.equal(requests('thread/fork').length,Number(forked))
      assert.equal(requests('thread/start').length,Number(expectedId==='fresh-thread'))
      const unsubscribed=requests('thread/unsubscribe').map(r=>r.params.threadId)
      assert.deepEqual(unsubscribed,submitted ? [expectedId || 'old-thread'] : [])
      assert.deepEqual(remembered,unsubscribed)
    })
  }
})

test('主持恢复失败时不提交缺少上下文的短提示，不覆盖原线程',async t=>{
  const setupErrors={'start-failed':/Could not create thread/,'no-id':/会话 ID/,wider:/沙箱权限/}
  const expected={...setupErrors,invalid:/未能重建/,failed:/restore failed/,cancelled:/cancelled recovery/}
  for (const scenario of Object.keys(expected)) {
    await t.test(scenario,async t=>{
      const cwd=await mkdtemp(path.join(tmpdir(),'alaya-recover-'))
      t.after(()=>rm(cwd,{recursive:true,force:true}))
      mockCli(t,`await (${simulateWriter.toString()})(${JSON.stringify(scenario in setupErrors?scenario:'missing')})`)
      const controller=new AbortController()
      let restores=0,reported=0
      const run=runAgent({engine:'codex',cwd,threadId:'old-thread',prompt:'短提示',recoverFromTranscript:true,
        readOnly:true,unattended:true,onThread:()=>{reported++},
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]),
        recoveryPrompt:()=>{
          restores++
          if(scenario==='failed') throw new Error('restore failed')
          if(scenario==='cancelled') controller.abort(new Error('cancelled recovery'))
          return scenario==='invalid'?'  ':'恢复完整上下文'
        }})
      await assert.rejects(run,expected[scenario])
      assert.equal(restores,scenario in setupErrors?0:1)
      assert.equal(reported,0)
      const calls=(await readFile(path.join(cwd,'requests.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line).method)
      assert.ok(calls.includes('thread/start'))
      assert.ok(!calls.includes('turn/start'))
      assert.equal(calls.includes('thread/unsubscribe'),!['start-failed','no-id'].includes(scenario))
    })
  }
})

async function simulateMeeting(scenario) {
  const { appendFileSync } = await import('node:fs')
  const { createInterface } = await import('node:readline')
  const send = message => console.log(JSON.stringify(message))
  const threadId = 'meeting-thread'
  let n = 0
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params} = JSON.parse(line)
    appendFileSync('requests.jsonl',JSON.stringify({pid:process.pid,method,params})+'\n')
    const reply = result => send({id,result})
    if (method==='initialize' || method==='thread/unsubscribe') reply({})
    if (method==='command/exec') reply({exitCode:0,stdout:'',stderr:''})
    if (method==='thread/start' || method==='thread/resume') {
      const types={'workspace-write':'workspaceWrite','read-only':'readOnly','danger-full-access':'dangerFullAccess'}
      const type=scenario==='wider'?'dangerFullAccess':types[params.sandbox]
      reply({thread:{id:threadId},...(['sandbox','wider'].includes(scenario)?{sandbox:{type}}:{})})
    }
    if (method==='thread/loaded/list') reply({data:scenario==='unloaded'?[]:[threadId]})
    if (method!=='turn/start') continue
    const turnId = 'turn-'+(++n)
    const notify = (method,fields) => send({method,params:{threadId,turnId,...fields}})
    if (n===2) {
      if (scenario==='disconnect') process.exit(13) // server has already received the turn
      if (scenario==='direct') {
        for (const [i,target] of ['turn-1',undefined,turnId].entries()) {
          send({id:'approval-'+i,method:'item/commandExecution/requestApproval',
            params:{threadId,turnId:target,command:'request-'+i}})
        }
      }
      // Deliver old events while the ID of the second turn is still unknown.
      notify('item/agentMessage/delta',{turnId:'turn-1',itemId:'stale',delta:'旧消息'})
      notify('item/agentMessage/delta',{turnId:undefined,itemId:'orphan',delta:'无归属'})
      notify('item/completed',{turnId:'turn-1',item:{id:'stale',type:'agentMessage',phase:'final_answer',text:'旧答复'}})
      notify('turn/completed',{turnId:undefined,turn:{id:'turn-1',status:'failed'}})
    }
    notify('item/agentMessage/delta',{itemId:'answer',delta:turnId})
    reply({turn:{id:turnId}})
    if (scenario==='cancel' && n===2) continue
    if (params.input[0].text.endsWith('压缩')) notify('thread/compacted',{})
    notify('item/completed',{item:{id:'answer',type:'agentMessage',phase:'final_answer',text:turnId}})
    notify('turn/completed',{turnId:undefined,turn:{id:turnId,status:'completed'}})
  }
}

async function temporaryCli(t,scenario) {
  const cwd=await mkdtemp(path.join(tmpdir(),'alaya-codex-env-'))
  const variables=env=>[env.TEMP,env.TMP,env.TMPDIR]
  const parent=variables(process.env),starts=[],pools=[]
  t.after(async()=>{
    for(const pool of pools) pool.shutdown()
    const signal=AbortSignal.timeout(10000)
    while(pools.some(pool=>pool.draining)) await timers.setTimeout(10,undefined,{signal})
    await rm(cwd,{recursive:true,force:true})
  })
  const script=`
    import {readFileSync,writeFileSync} from 'node:fs'
    import {tmpdir} from 'node:os'
    import {join} from 'node:path'
    const {TEMP,TMP,TMPDIR}=process.env
    writeFileSync(process.pid+'.json',JSON.stringify([TEMP,TMP,TMPDIR,tmpdir()]))
    const marker=join(TEMP,'owner.txt')
    writeFileSync(marker,String(process.pid),{flag:'wx'})
    await (${simulateMeeting.toString()})(${JSON.stringify(scenario)})
    // This runs after stdin EOF, during teardown of the actual process.
    writeFileSync(process.pid+'.end',readFileSync(marker))
  `
  mockCli(t,script,({env},start)=>{
    assert.deepEqual(variables(process.env),parent)
    const dir=env.TEMP
    assert.ok(dir && path.isAbsolute(dir) && existsSync(dir))
    assert.deepEqual(variables(env),[dir,dir,dir])
    assert.notEqual(path.resolve(dir),path.resolve(tmpdir()))
    assert.notEqual(path.resolve(dir),path.resolve(cwd))
    const entry={dir}
    starts.push(entry)
    if(scenario==='throw') throw new Error('mock spawn failure')
    const child=start(scenario==='missing'?path.join(cwd,'missing-cli.exe'):undefined)
    entry.pid=child.pid
    entry.disconnect=()=>child.kill()
    // Registered before the production listener, so even synchronous cleanup
    // on close is allowed, but cleanup on turn completion or exit is not.
    entry.closed=new Promise(resolve=>child.once('close',()=>resolve(existsSync(dir))))
    return child
  })
  function client() {
    const pool=createMeetingSessions()
    pools.push(pool)
    let threadId
    const run=async(options={})=>{
      const result=await runAgent({engine:'codex',workerId:'worker',unattended:true,cwd,threadId,
        meetingSession:{pool,roomId:'room',topic:'host'},prompt:'临时目录测试',
        signal:AbortSignal.timeout(15000),...options})
      threadId=result.threadId
      return result.text
    }
    return {run,release:()=>pool.releaseThread(threadId)}
  }
  async function checkActive({dir,pid}) {
    const observed=JSON.parse(await readFile(path.join(cwd,pid+'.json'),'utf8'))
    assert.deepEqual(observed.map(v=>path.resolve(v)),Array(4).fill(path.resolve(dir)))
    assert.equal(await readFile(path.join(dir,'owner.txt'),'utf8'),String(pid))
    assert.deepEqual(variables(process.env),parent)
  }
  async function checkRemoved({dir,pid,closed}) {
    if(pid) {
      assert.equal(await closed,true,'进程 close 前临时目录不应消失')
      if(!['disconnect','idle'].includes(scenario)) assert.equal(await readFile(path.join(cwd,pid+'.end'),'utf8'),String(pid))
    }
    const signal=AbortSignal.timeout(5000)
    while(existsSync(dir)) await timers.setTimeout(10,undefined,{signal})
    assert.deepEqual(variables(process.env),parent)
  }
  return {starts,client,checkActive,checkRemoved}
}

test('Codex 临时目录按进程隔离，暖复用保留文件，关闭一条连接不影响另一条',async t=>{
  const {starts,client,checkActive,checkRemoved}=await temporaryCli(t,'reuse')
  const a=client(),b=client()
  assert.deepEqual(await Promise.all([a.run(),b.run()]),['turn-1','turn-1'])
  assert.equal(starts.length,2)
  assert.notEqual(await realpath(starts[0].dir),await realpath(starts[1].dir))
  for(const entry of starts) await checkActive(entry)
  assert.equal(await a.run(),'turn-2')
  assert.equal(starts.length,2)
  await a.release()
  // Concurrent launches need not arrive in call order.
  const first=await Promise.race(starts.map(async s=>{await s.closed;return s}))
  await checkRemoved(first)
  const remaining=starts.find(s=>s!==first)
  await checkActive(remaining)
  assert.equal(await b.run(),'turn-2')
  assert.equal(starts.length,2)
  await b.release()
  await checkRemoved(remaining)
})

test('Codex 临时目录在空闲暖连接意外退出时清理，不等待下一轮或连接池关闭',async t=>{
  const {starts,client,checkActive,checkRemoved}=await temporaryCli(t,'idle')
  const {run}=client()
  await run()
  const [idle]=starts
  await checkActive(idle)
  assert.ok(idle.disconnect())
  await checkRemoved(idle)
})

for(const scenario of ['throw','missing','disconnect','cancel']) {
  test('Codex 临时目录在启动失败、异常退出或取消后清理 '+scenario,async t=>{
    const {starts,client,checkActive,checkRemoved}=await temporaryCli(t,scenario)
    const {run}=client()
    if(scenario==='throw'||scenario==='missing') {
      await assert.rejects(run(),scenario==='throw'?/mock spawn failure/:/启动失败|ENOENT/)
    } else {
      await run()
      await checkActive(starts[0])
      const controller=new AbortController()
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])
      await assert.rejects(run({signal,onSteer:fn=>{
        if(fn && scenario==='cancel') controller.abort(new Error('cancelled in turn'))
      }}),scenario==='cancel'?/cancelled in turn/:/CLI 已退出/)
    }
    assert.equal(starts.length,1)
    await checkRemoved(starts[0])
  })
}

async function meetingCli(t,scenario,simulator=simulateMeeting) {
  const cwd=await mkdtemp(path.join(tmpdir(),'alaya-session-'))
  const pool=createMeetingSessions()
  const drain=async()=>{
    const timeout=AbortSignal.timeout(10000)
    while(pool.draining) await timers.setTimeout(10,undefined,{signal:timeout})
  }
  t.after(async()=>{
    pool.shutdown()
    await drain()
    await rm(cwd,{recursive:true,force:true})
  })
  mockCli(t,`await (${simulator.toString()})(${JSON.stringify(scenario)},${JSON.stringify(png)})`)
  const results=[]
  let threadId
  const run=async (task,{prefix='岗位资料 A\n',...options}={})=>{
    const result=await runAgent({engine:'codex',workerId:'employee',unattended:true,cwd,
      meetingSession:{pool,roomId:'room',topic:'host',prefix},threadId,prompt:prefix+task,
      signal:AbortSignal.timeout(15000),...options})
    results.push(result)
    threadId=result.threadId
    return result.text
  }
  const log=async()=>{
    await drain()
    return (await readFile(path.join(cwd,'requests.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line))
  }
  return {pool,run,log,results}
}

async function simulateUnity(scenario,png) {
  const {appendFileSync}=await import('node:fs')
  const {createInterface}=await import('node:readline')
  const send=message=>console.log(JSON.stringify(message))
  const threadId='unity-thread'
  let n=0, turnId, art, pending
  const request=(id,overrides={})=>{
    pending++
    send({id,method:'item/tool/call',params:{threadId,turnId,tool:'unity_build_windows',callId:id,arguments:{},...overrides}})
  }
  const notify=(method,fields)=>send({method,params:{threadId,turnId,...fields}})
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params,result}=JSON.parse(line)
    appendFileSync('requests.jsonl',JSON.stringify({pid:process.pid,id,method,params,result})+'\n')
    const reply=result=>send({id,result})
    const reject=message=>send({id,error:{code:-32602,message}})
    if (method==='initialize') {
      if (scenario==='legacy-init' && params.capabilities.experimentalApi) reject('unsupported experimentalApi')
      else reply({})
    }
    if (method==='command/exec') reply({exitCode:0,stdout:'',stderr:''})
    if (method==='thread/loaded/list') reply({data:[threadId]})
    if (method==='thread/unsubscribe') reply({})
    if (scenario==='early' && method==='turn/steer') {
      reply({turnId})
      notify('turn/completed',{turn:{id:turnId,status:'completed'}})
    }
    if (method==='thread/start' || method==='thread/resume') {
      if (scenario==='legacy' && params.dynamicTools) reject('unknown field dynamicTools')
      else if (scenario==='bad-option') reject('unsupported sandbox')
      else reply({thread:{id:threadId},sandbox:{type:scenario==='narrow'?'readOnly':undefined}})
    }
    if (method==='turn/start') {
      pending=0
      art=params.input[0].text.startsWith('$imagegen')
      turnId='turn-'+(++n)
      if (n>1) request('stale',{turnId:'turn-1'})
      // A valid request may arrive immediately before the RPC reply.
      request('build')
      if (scenario==='invalid') {
        request('concurrent')
        request('other-thread',{threadId:'other'})
        request('missing-turn',{turnId:undefined})
        request('missing-call',{callId:''})
        request('other-tool',{tool:'shell'})
        request('namespace',{namespace:'other'})
        request('command',{arguments:{command:'secret'}})
        request('path',{arguments:{path:'secret'}})
        request('array',{arguments:[]})
        request('null',{arguments:null})
        request('absent',{arguments:undefined})
      }
      pending++
      send({id:'approval',method:'item/commandExecution/requestApproval',params:{threadId,turnId,command:'approval check'}})
      reply({turn:{id:turnId}})
    }
    if (!method) {
      if (scenario==='invalid' && id==='build') request('replay',{callId:'build'})
      if (id==='concurrent') notify('item/agentMessage/delta',{itemId:'answer',delta:'release'})
      if (--pending) continue
      if (art) notify('item/completed',{item:{id:'art',type:'imageGeneration',result:png}})
      notify('item/completed',{item:{id:'answer',type:'agentMessage',text:'finished'}})
      notify('turn/completed',{turn:{id:turnId,status:'completed'}})
    }
  }
}

test('Codex Unity 工具仅随新线程注册，暖连接和续接均绑定当轮工位及审批策略',async t=>{
  const {run,pool,log,results}=await meetingCli(t,'active',simulateUnity)
  const calls=[]
  const tool=tag=>async args=>{ calls.push([tag,args]); return {ok:true,summary:tag,internal:'secret'} }
  await run('首次',{unityBuild:tool('first')})
  await run('复用',{unityBuild:tool('second')})
  await run('撤销工具')
  await run('续接',{workerId:'other',unityBuild:tool('other'),unattended:false,approve:async()=>true})
  pool.shutdown()
  const events=await log()
  assert.ok(results.every(e=>!('unityBuildBlocked' in e)))
  assert.deepEqual(calls,[['first',{}],['second',{}],['other',{}]])
  assert.deepEqual(events.filter(e=>e.method==='initialize').map(e=>e.params.capabilities.experimentalApi),[true,false,true])
  assert.deepEqual(events.find(e=>e.method==='initialize').params.clientInfo,{name:'alaya',title:'Alaya',version:VERSION})
  const threads=events.filter(e=>['thread/start','thread/resume'].includes(e.method))
  assert.deepEqual(threads.map(e=>e.method),['thread/start','thread/resume','thread/resume'])
  assert.deepEqual(threads.map(e=>e.params.approvalPolicy),['never','never','on-request'])
  assert.ok(threads.every(e=>e.params.sandbox==='workspace-write' && e.params.approvalsReviewer==='user'))
  assert.ok(threads.slice(1).every(e=>!('dynamicTools' in e.params)))
  const tools=threads[0].params.dynamicTools
  assert.equal(tools.length,1)
  assert.equal(tools[0].type,'function')
  assert.equal(tools[0].name,'unity_build_windows')
  assert.equal(tools[0].inputSchema.type,'object')
  assert.deepEqual(tools[0].inputSchema.properties,{})
  assert.equal(tools[0].inputSchema.additionalProperties,false)
  assert.deepEqual(events.filter(e=>e.id==='approval').map(e=>e.result.decision),['decline','decline','decline','accept'])
  assert.deepEqual(events.filter(e=>e.id==='stale').map(e=>e.result.success),[false])
  const builds=events.filter(e=>e.id==='build').map(e=>e.result)
  assert.deepEqual(builds.map(b=>b.success),[true,true,false,true])
  assert.deepEqual(builds.filter(b=>b.success).map(b=>JSON.parse(b.contentItems[0].text).summary),['first','second','other'])
  assert.doesNotMatch(JSON.stringify(builds),/secret/)
})

test('Codex Unity 拒绝并行、重放、错误绑定及非空工具参数',async t=>{
  const {run,pool,log}=await meetingCli(t,'invalid',simulateUnity)
  const release=Promise.withResolvers()
  let calls=0
  const unityBuild=async()=>{ calls++; await release.promise; return {ok:true} }
  await run('仅允许一次',{unityBuild,onDelta:delta=>{if(delta==='release') release.resolve()}})
  pool.shutdown()
  const replies=(await log()).filter(e=>!e.method && e.id!=='approval')
  assert.equal(calls,1)
  assert.equal(replies.length,13)
  assert.deepEqual(replies.filter(e=>e.result.success).map(e=>e.id),['build'])
  assert.ok(replies.every(e=>e.result.contentItems[0].type==='inputText'))
  assert.doesNotMatch(JSON.stringify(replies),/secret/)
})

test('Codex 只读和美术任务不注册 Unity，CLI 收窄到只读时也拒绝执行',async t=>{
  const {run,pool,log,results}=await meetingCli(t,'narrow',simulateUnity)
  let calls=0
  const unityBuild=async()=>{calls++;return {ok:true}}
  await run('只读',{unityBuild,readOnly:true})
  await run('美术',{unityBuild,art:true,threadId:undefined})
  await run('收窄',{unityBuild,threadId:undefined})
  await run('复用只读连接',{unityBuild})
  await run('无构建工具')
  pool.shutdown()
  const events=await log()
  assert.equal(calls,0)
  assert.deepEqual(events.filter(e=>e.method==='thread/start').map(e=>Boolean(e.params.dynamicTools)),[false,false,true])
  assert.deepEqual(events.filter(e=>e.id==='build').map(e=>e.result.success),[false,false,false,false,false])
  assert.deepEqual(results.map(e=>e.unityBuildBlocked),[true,true,true,true,undefined])
})

for(const scenario of ['legacy','legacy-init','bad-option']) {
  test('Codex 只对明确的旧工具参数错误回退且不重放回合 '+scenario,async t=>{
    const {run,pool,log}=await meetingCli(t,scenario,simulateUnity)
    let calls=0
    const unityBuild=async()=>{calls++;return {ok:true}}
    if (scenario==='bad-option') await assert.rejects(run('失败',{unityBuild}),/unsupported sandbox/)
    else {
      await run('降级',{unityBuild})
      await run('继续',{unityBuild})
    }
    pool.shutdown()
    const events=await log()
    assert.equal(calls,0)
    const starts=events.filter(e=>e.method==='thread/start')
    assert.deepEqual(starts.map(e=>Boolean(e.params.dynamicTools)),scenario==='legacy'?[true,false]:[scenario==='bad-option'])
    assert.equal(events.filter(e=>e.method==='turn/start').length,scenario==='bad-option'?0:2)
  })
}

test('Codex Unity 脱敏失败，取消后不回填迟到结果',async t=>{
  const {run,log}=await meetingCli(t,'failure',simulateUnity)
  await run('异常',{unityBuild:async()=>{throw new Error('secret')}})
  await run('失败',{unityBuild:async()=>({ok:false,error:'审批未通过',raw:'secret'})})
  const controller=new AbortController()
  const late=Promise.withResolvers()
  await assert.rejects(run('中断',{signal:AbortSignal.any([AbortSignal.timeout(10000),controller.signal]),unityBuild:async()=>{
    controller.abort(new Error('cancelled'))
    return late.promise
  }}),/cancelled/)
  late.resolve({ok:true,summary:'secret'})
  const events=await log()
  const builds=events.filter(e=>e.id==='build').map(e=>e.result)
  assert.deepEqual(builds.map(e=>e.success),[false,false])
  assert.match(builds[1].contentItems[0].text,/审批未通过/)
  assert.doesNotMatch(JSON.stringify(events),/secret/)
  assert.equal(events.filter(e=>e.method==='turn/interrupt').length,1)
})

test('Codex 在构建期间提前结束回合时禁止重试或回填',async t=>{
  const {run,log}=await meetingCli(t,'early',simulateUnity)
  let steer
  const pending=Promise.withResolvers()
  await assert.rejects(run('中途结束',{
    onSteer:fn=>{steer=fn},
    unityBuild:async()=>{
      await steer('模拟构建请求尚未返回时 CLI 就结束了回合')
      return pending.promise
    }
  }),{unconfirmedTurn:true})
  pending.resolve({ok:true})
  const events=await log()
  assert.equal(events.filter(e=>e.method==='turn/start').length,1)
  assert.equal(events.at(-1).method,'thread/unsubscribe')
  assert.ok(events.every(e=>e.id!=='build'))
})

test('Codex direct tasks reuse the right subscription only and trim duplicated history on an unchanged connection',async t=>{
  const {pool,run,log}=await meetingCli(t,'direct')
  const timings=[],approvals=[]
  const history='历史材料\n'
  const opts={unattended:false,meetingSession:{pool,roomId:'task:one',topic:'task',direct:true,prefix:'岗位资料 A\n',history},
    onTiming:data=>timings.push(data)}
  await run('首轮',opts)
  await run(history+'新任务，保留本轮边界',{...opts,approve:async desc=>{approvals.push(desc);return true}})
  assert.equal(approvals.length,1)
  assert.match(approvals[0],/request-2/)
  await run(history+'切换员工',{...opts,workerId:'another'})
  await run(history+'改变话题',{...opts,workerId:'another',meetingSession:{...opts.meetingSession,roomId:'task:two'}})
  pool.shutdown()
  const requests=await log()
  const turns=requests.filter(e=>e.method==='turn/start')
  assert.equal(new Set(turns.map(e=>e.pid)).size,3)
  assert.deepEqual(timings.map(d=>d.warm),[false,true,false,false])
  assert.ok(timings.every(d=>d.readyMs>=0 && d.firstTextMs>=0 && d.turnMs>=d.firstTextMs && d.promptChars>0))
  assert.equal(JSON.stringify(timings).includes('历史材料'),false)
  assert.doesNotMatch(turns[1].params.input[0].text,/历史材料|岗位资料 A/)
  assert.match(turns[1].params.input[0].text,/新任务，保留本轮边界/)
  for(const {params} of turns.slice(2)) assert.ok(params.input[0].text.startsWith('岗位资料 A\n历史材料\n'))
  assert.ok(requests.filter(e=>['thread/start','thread/resume'].includes(e.method)).every(e=>e.params.approvalPolicy==='on-request'))
})

test('Codex meeting reuses one subscription, isolates late events and refreshes changed or compacted context',async t=>{
  const {pool,run,log}=await meetingCli(t,'reuse')
  const first=[],second=[]
  assert.equal(await run('分工',{onDelta:d=>first.push(d)}),'turn-1')
  pool.releaseRoom('unrelated')
  assert.equal(await run('交接',{onDelta:d=>second.push(d)}),'turn-2')
  assert.deepEqual(first,['turn-1'])
  assert.deepEqual(second,['turn-2'])
  const changed={prefix:'岗位资料 B\n'}
  await run('压缩',changed)
  await run('复核',changed)
  await run('交付',changed)
  pool.shutdown()
  const events=await log()
  assert.equal(new Set(events.map(e=>e.pid)).size,1)
  assert.deepEqual(events.map(e=>e.method),[...startup,'thread/start','turn/start',
    ...Array(4).fill(['thread/loaded/list','turn/start']).flat(),'thread/unsubscribe'])
  const turns=events.filter(e=>e.method==='turn/start')
  assert.ok(turns.every(e=>e.params.threadId==='meeting-thread'))
  const prompts=turns.map(e=>e.params.input[0].text)
  assert.equal(prompts[0],'岗位资料 A\n分工')
  assert.doesNotMatch(prompts[1],/岗位资料 A/)
  assert.match(prompts[1],/交接$/)
  assert.equal(prompts[2],changed.prefix+'压缩')
  assert.equal(prompts[3],changed.prefix+'复核')
  assert.doesNotMatch(prompts[4],/岗位资料 B/)
  assert.match(prompts[4],/交付$/)
})

for(const scenario of ['unloaded','changed-permissions']) {
  test('Codex meeting restores the full prompt on a new connection before submission: '+scenario,async t=>{
    const {pool,run,log}=await meetingCli(t,scenario)
    await run('首轮')
    const readOnly=scenario==='changed-permissions'
    await run('次轮',{readOnly})
    pool.releaseRoom('room')
    const events=await log()
    assert.deepEqual(events.map(e=>e.method),[...startup,'thread/start','turn/start',
      ...(readOnly ? [] : ['thread/loaded/list']),'thread/unsubscribe',
      ...startup,'thread/resume','turn/start','thread/unsubscribe'])
    const resume=events.find(e=>e.method==='thread/resume')
    assert.equal(resume.params.threadId,'meeting-thread')
    assert.equal(resume.params.sandbox,readOnly?'read-only':'workspace-write')
    assert.equal(events.at(-2).params.input[0].text,'岗位资料 A\n次轮')
  })
}

test('Codex 会议切换沙箱时关闭旧连接，复用时保持原权限，只读协调始终受限',async t=>{
  const {pool,run,log}=await meetingCli(t,'sandbox')
  const labels=[]
  const off={terminalSandbox:false,onEvent:text=>labels.push(text)}
  await run('默认')
  await run('关闭',off)
  await run('继续',off)
  await run('只读',{...off,readOnly:true})
  await run('恢复',{terminalSandbox:true})
  pool.shutdown()
  const events=await log()
  const threads=events.filter(e=>['thread/start','thread/resume'].includes(e.method))
  assert.deepEqual(threads.map(e=>e.params.sandbox),['workspace-write','danger-full-access','read-only','workspace-write'])
  assert.ok(threads.every(e=>e.params.approvalPolicy==='never' && e.params.approvalsReviewer==='user'))
  const turns=events.filter(e=>e.method==='turn/start')
  assert.equal(turns.length,5)
  assert.equal(turns[1].pid,turns[2].pid)
  assert.equal(events.filter(e=>e.method==='thread/loaded/list').length,1)
  if(process.platform==='win32') {
    assert.deepEqual(events.filter(e=>e.method==='command/exec').map(e=>e.params.sandboxPolicy.type),
      ['workspaceWrite','dangerFullAccess','readOnly','workspaceWrite'])
  }
  assert.equal(labels.filter(s=>s.includes('终端沙箱已关闭')).length,2)
  assert.ok(labels.some(s=>s.includes('只读沙箱')))
})

test('Codex 会议收到放宽的沙箱回执时不提交模型请求并释放连接',async t=>{
  const {run,log}=await meetingCli(t,'wider')
  await assert.rejects(run('旧会话权限过大'),{code:'permission'})
  assert.deepEqual((await log()).map(e=>e.method),[...startup,'thread/start','thread/unsubscribe'])
})

for(const scenario of ['cancel','disconnect']) {
  test('Codex meeting never replays a submitted turn after '+scenario,async t=>{
    const {run,log}=await meetingCli(t,scenario)
    await run('首轮')
    const controller=new AbortController()
    const signal=AbortSignal.any([AbortSignal.timeout(15000),controller.signal])
    const cancel=scenario==='cancel'
    await assert.rejects(run('只执行一次',{signal,onSteer:fn=>{
      if(fn && cancel) controller.abort(new Error('cancelled in turn'))
    }}),cancel?/cancelled in turn/:/CLI 已退出/)
    const events=await log()
    assert.deepEqual(events.map(e=>e.method),[...startup,'thread/start','turn/start',
      'thread/loaded/list','turn/start',...(cancel?['turn/interrupt','thread/unsubscribe']:[])])
    if(cancel) assert.deepEqual(events.at(-2).params,{threadId:'meeting-thread',turnId:'turn-2'})
  })
}

test('Codex adds user input to the identified active turn and clears its handler at completion', async t => {
  const cwd=await mkdtemp(path.join(tmpdir(),'alaya-steer-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  mockCli(t, `
    import {createInterface} from 'node:readline'
    import assert from 'node:assert/strict'
    const send=m=>console.log(JSON.stringify(m))
    const threadId='current',turnId='running'
    for await(const line of createInterface({input:process.stdin})) {
      const {id,method,params}=JSON.parse(line)
      if(method==='initialize'||method==='thread/unsubscribe')send({id,result:{}})
      if(method==='command/exec')send({id,result:{exitCode:0,stdout:'',stderr:''}})
      if(method==='thread/start')send({id,result:{thread:{id:threadId}}})
      if(method==='turn/start')send({id,result:{turn:{id:turnId}}})
      if(method==='turn/steer'){
        assert.deepEqual(params,{threadId,expectedTurnId:turnId,input:[{type:'text',text:'追加需求'}]})
        send({id,result:{turnId}})
        send({method:'turn/completed',params:{threadId,turnId,turn:{status:'completed'}}})
      }
    }`)
  let receipt,handler
  await runAgent({engine:'codex',cwd,prompt:'原任务',signal:AbortSignal.timeout(10000),
    onSteer:fn=>{handler=fn;if(fn)receipt=fn('追加需求')}})
  assert.equal(await receipt,true)
  assert.equal(handler,null)
})

test('DeepSeek uses the server key, selected model, and supplied conversation prompt', async t => {
  const model = process.env.DEEPSEEK_MODEL
  const key = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_MODEL = 'test-model'
  process.env.DEEPSEEK_API_KEY = 'test-api-key'
  t.after(() => {
    if (model === undefined) delete process.env.DEEPSEEK_MODEL
    else process.env.DEEPSEEK_MODEL = model
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = key
  })
  const request = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    assert.equal(init.headers.authorization, 'Bearer test-api-key')
    assert.deepEqual(JSON.parse(init.body), { model: 'test-model', messages: [{ role: 'user', content: '上下文和任务' }] })
    return Response.json({ choices: [{ message: { content: '结果' }, finish_reason: 'stop' }] })
  })
  assert.deepEqual(await runAgent({ engine: 'deepseek', prompt: '上下文和任务' }), { text: '结果' })

  const chunks = []
  request.mock.mockImplementation(async (_url, init) => {
    assert.equal(JSON.parse(init.body).stream, true)
    const events = [{ delta: { reasoning_content: '内部推理' } }, { delta: { content: '结' } },
      { delta: { content: '果' } }, { delta: {}, finish_reason: 'stop' }]
    const payload = events.map(choice => 'data: ' + JSON.stringify({ choices: [choice] }) + '\r\n\r\n').join('') + 'data: [DONE]\r\n\r\n'
    return new Response(payload, { headers: { 'content-type': 'text/event-stream' } })
  })
  const streamingResult = await runAgent({ engine: 'deepseek', prompt: '上下文和任务', onDelta: delta => chunks.push(delta) })
  assert.deepEqual(streamingResult, { text: '结果' })
  assert.deepEqual(chunks, ['结', '果'])
})

const deepSeekCall = (args = {}, baseUrl = 'https://api.deepseek.com') => runAgent({
  engine: 'deepseek', prompt: '测试', deepseekConfig: { baseUrl, apiKey: 'fixture', timeoutSeconds: 5 }, ...args
})

test('DeepSeek takes nonstreaming usage from the reply, not the requested model or message text', async t => {
  const usage = { prompt_tokens: 25, completion_tokens: 7, total_tokens: 32, prompt_cache_hit_tokens: 12,
    completion_tokens_details: { reasoning_tokens: 3 }, debug: 'do not copy' }
  const output = { model: 'deepseek-flash', choices: [{ message: { content: '完成' }, finish_reason: 'stop' }], usage }
  const request = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(JSON.parse(init.body).stream_options, undefined)
    return Response.json(output)
  })
  assert.deepEqual(await deepSeekCall(), { text: '完成', modelUsage: {
    model: 'deepseek-flash', input_tokens: 25, output_tokens: 7, total_tokens: 32,
    cached_input_tokens: 12, reasoning_output_tokens: 3
  } })
  output.model = undefined
  output.usage = { ...usage, prompt_cache_hit_tokens: 26, completion_tokens_details: { reasoning_tokens: -1 } }
  assert.deepEqual((await deepSeekCall()).modelUsage, { input_tokens: 25, output_tokens: 7, total_tokens: 32 })
  for (const bad of [{ total_tokens: 31 }, { total_tokens: undefined }, { prompt_tokens: '25' },
    { prompt_tokens: -1, completion_tokens: 33 }, { completion_tokens: 7.5, total_tokens: 32.5 }]) {
    output.usage = { ...usage, ...bad }
    assert.deepEqual(await deepSeekCall(), { text: '完成' })
  }
  assert.equal(request.mock.callCount(), 7)
})

test('DeepSeek streams a single usage total including a choice-less trailer without changing custom gateways', async t => {
  const calls = []
  const sse = events => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
  const usage = { prompt_tokens: 29, completion_tokens: 3, total_tokens: 32,
    prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } }
  const chunk = { choices: [{ delta: { content: '完成' } }], model: 'deepseek-flash', usage: null }
  const finish = { choices: [{ delta: {}, finish_reason: 'stop' }] }
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls.push(JSON.parse(init.body))
    return calls.length === 1
      ? sse([chunk, finish, { choices: [], usage }, { choices: [], usage }])
      : sse([chunk, { ...finish, usage }])
  })
  const chunks = []
  for (const baseUrl of ['https://api.deepseek.com/v1', 'https://api.deepseek.com.example/gateway']) {
    const result = await deepSeekCall({ onDelta: value => chunks.push(value) }, baseUrl)
    assert.deepEqual(result, { text: '完成', modelUsage: {
      input_tokens: 29, output_tokens: 3, total_tokens: 32, model: 'deepseek-flash',
      cached_input_tokens: 0, reasoning_output_tokens: 0
    } })
  }
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].stream_options, { include_usage: true })
  assert.equal(calls[1].stream_options, undefined)
  assert.equal(calls[1].stream, true)
  assert.deepEqual(chunks, ['完成', '完成'])
})

async function simulateComputerUse(scenario) {
  const {appendFileSync}=await import('node:fs')
  const {createInterface}=await import('node:readline')
  const send=message=>console.log(JSON.stringify(message))
  const threadId='desktop-thread'
  const pending=new Set()
  let turnId,n=0
  const notify=(method,fields)=>send({method,params:{threadId,turnId,...fields}})
  const complete=()=>{
    notify('item/completed',{item:{id:'answer',type:'agentMessage',text:turnId}})
    notify('turn/completed',{turn:{id:turnId,status:'completed'}})
  }
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params,result}=JSON.parse(line)
    appendFileSync('requests.jsonl',JSON.stringify({pid:process.pid,turnId,id,method,params,result})+'\n')
    const reply=result=>send({id,result})
    if (method==='initialize' || method==='thread/unsubscribe') reply({})
    if (method==='command/exec') reply({exitCode:0,stdout:'',stderr:''})
    if (method==='thread/start' || method==='thread/resume') reply({thread:{id:threadId}})
    if (method==='thread/loaded/list') reply({data:[threadId]})
    if (method==='turn/start') {
      turnId='turn-'+(++n)
      const meta={codex_approval_kind:'mcp_tool_call',connector_id:'computer-use',connector_name:'Computer Use',
        tool_params:{app:'notepad.exe'},tool_params_display:[{name:'app',value:'notepad',display_name:'App'}],riskLevel:'low'}
      const ask=(id,overrides={})=>{
        pending.add(id)
        send({id,method:'mcpServer/elicitation/request',params:{threadId,turnId,serverName:n===1?'node_repl':'cua_repl',
          mode:'form',message:'Allow Codex to use notepad?',requestedSchema:{type:'object',properties:{}},_meta:meta,...overrides}})
      }
      if (n===2) {
        ask('stale',{turnId:'turn-1'})
        ask('other-thread',{threadId:'other'})
        ask('no-turn',{turnId:null})
        ask('other-connector',{_meta:{...meta,connector_id:'other'}})
        ask('input',{requestedSchema:{type:'object',properties:{reason:{type:'string'}},required:['reason']}})
        ask('url',{mode:'url',url:'https://example.invalid/',elicitationId:'example'})
        pending.add('command')
        send({id:'command',method:'item/commandExecution/requestApproval',params:{threadId,turnId,command:'sample command'}})
      }
      // The server can send request 0 before returning the turn ID.
      ask(0)
      reply({turn:{id:turnId}})
    }
    if (scenario==='withdraw' && method==='turn/steer') {
      send({method:'serverRequest/resolved',params:{threadId,requestId:0}})
      reply({turnId})
      complete()
    }
    if (!method && pending.delete(id) && !pending.size) complete()
  }
}

test('Codex Computer Use 仅审批当前轮的应用访问，复用连接时仍隔离旧申请和普通命令',async t=>{
  const {run,pool,log}=await meetingCli(t,'meeting',simulateComputerUse)
  const calls=[],other=[]
  const options=tag=>({
    approveComputerUse:async (app,signal)=>{calls.push({tag,app,active:signal.aborted===false});return true},
    approve:async question=>{other.push(question);return true}
  })
  assert.equal(await run('首次',options(1)),'turn-1')
  assert.equal(await run('复用',options(2)),'turn-2')
  pool.shutdown()
  const events=await log()
  const threads=events.filter(e=>['thread/start','thread/resume'].includes(e.method))
  assert.equal(threads.length,1)
  assert.deepEqual(threads[0].params.approvalPolicy,{granular:{
    sandbox_approval:false,rules:false,skill_approval:false,request_permissions:false,mcp_elicitations:true
  }})
  assert.deepEqual(calls,[1,2].map(tag=>({tag,app:{app:'notepad.exe',name:'notepad'},active:true})))
  assert.deepEqual(other,[])
  const replies=events.filter(e=>!e.method)
  assert.deepEqual(replies.filter(e=>e.id===0).map(e=>[e.turnId,e.result.action,e.result.content]),
    [['turn-1','accept',{}],['turn-2','accept',{}]])
  for (const id of ['stale','other-thread','no-turn','other-connector','input','url']) {
    const result=replies.find(e=>e.id===id).result
    assert.equal(result.action,'decline',id)
    assert.equal(result.content,null,id)
  }
  assert.deepEqual(replies.find(e=>e.id==='command').result,{decision:'decline'})
})

test('Codex Computer Use 保留工位按需审批和明确拒绝，移除回调后恢复无人值守策略',async t=>{
  const {run,pool,log}=await meetingCli(t,'policy',simulateComputerUse)
  const calls=[]
  await run('工位',{unattended:false,approve:async()=>true,approveComputerUse:async app=>{calls.push(app);return false}})
  await run('会议',{approveComputerUse:async()=>true})
  await run('不提供桌面审批')
  pool.shutdown()
  const events=await log()
  const granular=events.find(e=>e.params?.approvalPolicy?.granular)
  assert.equal(events.find(e=>e.pid===granular.pid && e.method==='initialize').params.capabilities.experimentalApi,true)
  assert.deepEqual(calls,[{app:'notepad.exe',name:'notepad'}])
  const policies=events.filter(e=>['thread/start','thread/resume'].includes(e.method)).map(e=>e.params.approvalPolicy)
  assert.equal(policies[0],'on-request')
  assert.equal(policies.at(-1),'never')
  assert.deepEqual(events.filter(e=>e.id===0 && !e.method).map(e=>e.result.action),['decline','accept','decline'])
})

test('Codex Computer Use 收到 serverRequest/resolved 时撤销待审批请求，不回填迟到同意',async t=>{
  const {run,pool,log}=await meetingCli(t,'withdraw',simulateComputerUse)
  let steer,aborted
  await run('撤销',{onSteer:fn=>{steer=fn},approveComputerUse:async (app,signal)=>{
    await steer('模拟服务器撤销请求')
    aborted=signal.aborted
    return true
  }})
  pool.shutdown()
  const events=await log()
  assert.equal(aborted,true)
  assert.ok(!events.some(e=>!e.method && e.id===0 && e.result?.action==='accept'))
})

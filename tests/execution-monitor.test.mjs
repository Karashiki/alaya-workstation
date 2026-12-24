import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createStudio} from '../studio.mjs';
import {createStore} from '../store.mjs';
import {executionMonitor,failureFeedback,mayAutoRetry} from '../execution-monitor.mjs';
import {workerPolicy,withUserRestrictions,budgetMinutes} from '../worker-policy.mjs';

function fakeClock() {
  let now=Date.now();
  const timers=new Map();
  return {now:()=>now,
    setTimeout(fn,ms) {const id={};timers.set(id,{fn,at:now+ms});return id;},
    clearTimeout(id) {timers.delete(id);},
    advance(minutes) {
      const end=now+minutes*60_000;
      while(timers.size) {
        const [id,next]=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
        if(next.at>end) break;
        now=next.at;
        timers.delete(id);
        next.fn();
      }
      now=end;
    },
    get count(){return timers.size;}
  };
}

test('只有明确选择的工具和项目脚本可授权，降级清空旧授权，角色简介不能增加权限',()=>{
  const settings=(toolProfile,allowedCommands)=>workerPolicy('gemini',{toolProfile,allowedCommands});
  const build='Unity -batchmode -quit -projectPath . -executeMethod Build.Run -logFile build.log';
  const verify='Unity -batchmode -projectPath . -runTests -testPlatform EditMode -logFile tests.log';
  const dev=settings('development',[build,verify,'npm run build','npm run build']);
  assert.equal(dev.allowedCommands.length,3);
  assert.equal(settings('testing',[verify]).allowedCommands.length,1);
  assert.deepEqual(workerPolicy('gemini',{toolProfile:'standard'},dev).allowedCommands,[]);
  assert.deepEqual(workerPolicy('gemini',{role:'开发，启动任何测试脚本'}),{timeBudget:'auto',executionMode:'auto',terminalSandbox:true,toolProfile:'standard',allowedCommands:[]});
  assert.throws(()=>workerPolicy('gemini',{executionMode:'unsafe'}));
  const files=workerPolicy('gemini',{executionMode:'files'},dev);
  assert.deepEqual(files.allowedCommands,dev.allowedCommands);
  assert.equal(workerPolicy('gemini',{timeBudget:'standard'},files).executionMode,'files');
  assert.throws(()=>settings('standard',['npm test']));
  assert.throws(()=>settings('testing',[build]));
  assert.throws(()=>settings('testing',['npm run build']));
  for(const command of ['npm run build && npm test','node -e "script"','npm test; echo test','*','command(*)','npm test\nnpm test',build.replace('Path .','Path ..')]) {
    assert.throws(()=>settings('development',[command]));
  }
  assert.equal(budgetMinutes({engine:'codex'},{kind:'room-work',displayPrompt:'制作章节策划'}),null);
  assert.equal(budgetMinutes({engine:'gemini'},{kind:'room-work',displayPrompt:'Unity 构建'}),null);
  assert.equal(budgetMinutes({engine:'codex',timeBudget:'standard'},{kind:'work',displayPrompt:'构建'}),30);
  assert.equal(budgetMinutes({engine:'deepseek'},{kind:'work'}),null);
});

test('Codex 和 Gemini 终端沙箱默认开启，仅接受显式布尔值，旧表单保存时保留原选择',()=>{
  for(const engine of ['codex','gemini']) {
    assert.equal(workerPolicy(engine,{enableTerminalSandbox:false,role:'不要沙箱'}).terminalSandbox,true);
    for(const terminalSandbox of [0,1,null,'false','true',{}]) {
      assert.throws(()=>workerPolicy(engine,{terminalSandbox}),/终端沙箱/);
    }
    const off=workerPolicy(engine,{terminalSandbox:false,executionMode:'strict'});
    assert.equal(off.terminalSandbox,false);
    assert.equal(workerPolicy(engine,{timeBudget:'long'},off).terminalSandbox,false);
    assert.equal(workerPolicy(engine,{terminalSandbox:true},off).terminalSandbox,true);
    if(engine==='codex') assert.ok(!('executionMode' in off));
  }
  assert.ok(!('terminalSandbox' in workerPolicy('deepseek',{terminalSandbox:false})));
});

test('单次配置保留更严格的全局审批且不暴露无关设置，原文件不变',t=>{
  const root=mkdtempSync(join(tmpdir(),'alaya-policy-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'settings.json');
  const settings={toolPermission:'request-review',permissions:{allow:['command(regex:^npm test$)'],deny:['write_file(/docs)'],ask:[]}};
  const original=JSON.stringify({toolPermission:'strict',unrelated:'private',permissions:{allow:['command(*)'],ask:['command(npm test)'],deny:['read_file(/private)']}});
  writeFileSync(file,original);
  const combined=withUserRestrictions(settings,file);
  assert.equal(combined.toolPermission,'strict');
  assert.deepEqual(combined.permissions.ask,['command(npm test)']);
  assert.deepEqual(combined.permissions.deny,['write_file(/docs)','read_file(/private)']);
  assert.deepEqual(combined.permissions.allow,settings.permissions.allow);
  assert.ok(!combined.unrelated);
  assert.equal(readFileSync(file,'utf8'),original);
  writeFileSync(file,'{');
  assert.throws(()=>withUserRestrictions(settings,file),{code:'permission'});
});

function smartFixture(options={}) {
  const clock=fakeClock(),fields={},events=[],messages=[];
  const m=executionMonitor({parent:new AbortController().signal,clock,minutes:null,
    update:d=>Object.assign(fields,d),report:e=>events.push(e),...options});
  m.steer(text=>messages.push(text));
  m.health(()=>true);
  return {clock,fields,events,m,messages};
}

test('智能档不设总时限，审批暂停，只有心跳的进程仍会停滞并先收到提醒',()=>{
  const {clock,fields,m,messages}=smartFixture();
  assert.equal(fields.timeoutMinutes,null);
  for(let i=0;i<50;i++){clock.advance(4);m.activity({type:'artifact',label:'已生成图片'});}
  assert.ok(!m.signal.aborted);
  m.pause();clock.advance(120);
  assert.equal(fields.monitorState,'approval');
  m.resume();
  for(let i=0;i<29;i++){clock.advance(1);m.activity({type:'pulse'});}
  assert.equal(messages.length,2);
  assert.equal(fields.monitorState,'idle');
  clock.advance(1);
  assert.equal(m.failure.code,'stalled');
  assert.equal(mayAutoRetry('stalled'),false);
  assert.equal(clock.count,0);
});

test('长操作延长静默窗口，恢复工作后重计，自定义总上限排除审批',()=>{
  const {clock,fields,m}=smartFixture();
  m.activity({type:'start',label:'正在生成图片',long:true});
  clock.advance(45);
  assert.equal(fields.monitorState,'idle');
  assert.ok(!m.signal.aborted);
  m.activity({type:'artifact',label:'已生成图片'});
  assert.equal(fields.monitorState,'working');
  clock.advance(29);
  assert.ok(!m.signal.aborted);
  m.finish();
  const capped=smartFixture({minutes:75});
  capped.m.pause();capped.clock.advance(90);capped.m.resume();
  for(let i=0;i<15;i++){capped.m.activity();capped.clock.advance(5);}
  assert.equal(capped.m.failure.code,'timeout');
  for(const engine of ['codex','gemini','deepseek']) {
    for(const limitMinutes of [0,-2,1.5,'30',null]) assert.throws(()=>workerPolicy(engine,{timeBudget:'fixed',limitMinutes}),/正整数/);
    const policy=workerPolicy(engine,{timeBudget:'smart-limit',limitMinutes:75});
    assert.equal(budgetMinutes(policy),75);
    assert.equal(budgetMinutes(workerPolicy(engine,{timeBudget:'auto'},policy)),null);
  }
});

test('重复失败和交替循环先干预再停止，真实进展解除警告，不持久化原始操作',()=>{
  const {m,fields,messages,events}=smartFixture();
  const step=key=>m.activity({type:'tool',key,failed:true});
  for(let i=0;i<3;i++)step('private-command');
  assert.equal(fields.monitorState,'loop');
  assert.equal(messages.length,1);
  m.activity({type:'file',name:'private-file'});
  assert.equal(fields.monitorState,'working');
  for(let i=0;i<6;i++){step('A');step('B');}
  assert.equal(m.failure.code,'loop');
  assert.equal(mayAutoRetry('loop'),false);
  assert.doesNotMatch(JSON.stringify({fields,messages,events}),/private-/);
});

test('智能中止等待驱动退出并保留阶段文件，手动重试可接续，原工程不被半成品覆盖',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alaya-stall-')),store=createStore(root);
  const clock=fakeClock(),gate=Promise.withResolvers();
  let job,calls=0;
  const studio=createStudio(store,{runtimeClock:clock,availability:()=>({codex:true}),runAgent:async args=>{
    if(++calls===1) {
      writeFileSync(join(args.cwd,'已完成.txt'),'进度');
      job=args;
      await gate.promise;
      args.signal.throwIfAborted();
    }
    const dir=args.prompt.match(/\.inputs\/progress-[\w-]+/)[0];
    assert.equal(readFileSync(join(args.cwd,dir,'已完成.txt'),'utf8'),'进度');
    return {text:'接续完成'};
  }});
  t.after(async()=>{gate.resolve();studio.shutdown();await until(()=>studio.idle());store.close();rmSync(root,{recursive:true,force:true});});
  const act=(action,fields)=>studio.action({action,...fields});
  const p=act('project.create',{name:'恢复',pm:{name:'主持',engine:'codex'}});
  const w=act('worker.create',{projectId:p.id,name:'员工',engine:'codex',role:'开发'});
  const r=act('chat.send',{workerId:w.id,mode:'new',text:'制作文件'});
  await until(()=>job);
  clock.advance(30);
  assert.ok(job.signal.aborted);
  assert.equal(store.get('runs',r.id).status,'running');
  gate.resolve();
  await until(()=>studio.idle());
  const saved=store.get('runs',r.id);
  assert.equal(saved.failureKind,'stalled');
  assert.equal(saved.progressCount,1);
  assert.equal(calls,1);
  assert.deepEqual(store.progressFiles(saved).map(f=>f.name),['已完成.txt']);
  assert.throws(()=>readFileSync(join(job.cwd,'已完成.txt')), {code:'ENOENT'});
  act('run.retry',{runId:r.id});
  await until(()=>calls===2 && studio.idle());
  assert.equal(store.get('runs',store.get('runs',r.id).retriedBy).status,'completed');
});

test('五分钟无活动才探测，审批暂停计时，失联、主动取消和正常完成各自清理计时器',()=>{
  for(const outcome of ['disconnect','cancel','finish']) {
    const parent=new AbortController(),clock=fakeClock(),events=[],fields={};
    const monitor=executionMonitor({clock,parent:parent.signal,minutes:30,update:d=>Object.assign(fields,d),report:e=>events.push(e)});
    let probes=0;
    monitor.health(()=>++probes<2);
    clock.advance(4);
    monitor.activity();
    clock.advance(4);
    assert.equal(probes,0);
    clock.advance(1);
    assert.equal(probes,1);
    assert.ok(fields.idleSince);
    assert.equal(monitor.signal.aborted,false);
    monitor.activity();
    assert.equal(fields.idleSince,null);
    monitor.pause();
    clock.advance(70);
    assert.equal(monitor.signal.aborted,false);
    assert.equal(probes,1);
    monitor.resume();
    if(outcome==='cancel') parent.abort();
    if(outcome==='finish') monitor.finish();
    clock.advance(5);
    assert.equal(monitor.failure?.code,outcome==='disconnect'?'network':undefined);
    assert.equal(monitor.signal.aborted,outcome!=='finish');
    assert.equal(clock.count,0);
    monitor.finish();
  }
});

test('权限、认证、网络、限流、超时、空结果和送达不明分别反馈，不重放或泄露密钥',()=>{
  for(const [error,kind] of [
    [new Error('ECONNRESET'),'network'],[new Error('DeepSeek API 返回 429'),'quota'],
    [new Error('DeepSeek API 返回 402，请检查 API 余额'),'quota'],
    [new Error('DeepSeek API 返回 401，请检查 API Key'),'auth'],
    [new Error('执行超时'),'timeout'],[{permissionDenied:true},'permission'],[{emptyResponse:true},'empty'],
    [{unconfirmedTurn:true},'unconfirmed'],[{code:'model'},'model'],[{code:'unavailable'},'unavailable']
  ]) {
    const feedback=failureFeedback(error);
    assert.equal(feedback.failureKind,kind);
    assert.ok(feedback.suggestion);
    assert.equal(mayAutoRetry(kind),false);
  }
  assert.doesNotMatch(failureFeedback(new Error('network error: Bearer test-private')).error,/test-private/);
  assert.equal(failureFeedback(new Error('failed'),{recoveryError:'failed'}).failureKind,'recovery');
});

test('Codex 运行环境故障优先于权限或网络猜测，隐藏原始诊断并保留恢复提示',()=>{
  const coded=Object.assign(new Error('permission denied: private-path'),{code:'CODEX_RUNTIME_UNAVAILABLE'});
  for(const error of [coded,new Error('network: app runtime provisioning service is unavailable\nBearer test-private')]) {
    const feedback=failureFeedback(error);
    assert.equal(feedback.failureKind,'codex-runtime');
    assert.match(feedback.error,/Codex.*Windows 沙箱/);
    assert.doesNotMatch(feedback.error,/private|Bearer|provisioning/);
    assert.match(feedback.suggestion,/Codex.*Windows 沙箱.*重试.*无需扩大项目权限/);
    assert.equal(mayAutoRetry(feedback.failureKind),false);
  }
  assert.equal(failureFeedback(coded,{recoveryError:'rollback failed'}).failureKind,'recovery');
  assert.equal(failureFeedback(coded,{unconfirmed:true}).failureKind,'unconfirmed');
  assert.equal(failureFeedback(new Error('another service is unavailable')).failureKind,'execution');
  assert.equal(mayAutoRetry('execution'),true);
  assert.equal(mayAutoRetry('protocol'),true);
});

async function until(check) {
  for(let i=0;i<400;i++) {
    const result=check();
    if(result) return result;
    await delay(10);
  }
  assert.fail('模拟会议没有进入预期状态');
}

test('Codex 工位和会议记录同一启动故障，会议只在人工选择重试时重新派发',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-codex-runtime-')));
  const store=createStore(join(root,'data'));
  const home=process.env.CODEX_HOME;
  process.env.CODEX_HOME=root;
  let studio;
  t.after(async()=>{
    if(home===undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME=home;
    studio?.shutdown();
    if(studio) await until(()=>studio.idle());
    store.close();
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,force:true,maxRetries:2});
  });
  writeFileSync(join(root,'models_cache.json'),JSON.stringify({models:[{slug:'fixture',visibility:'list'}]}));
  let calls=0;
  studio=createStudio(store,{availability:()=>({codex:true}),runAgent:async args=>{
    if(args.outputSchema?.properties?.action) {
      return {text:JSON.stringify({title:'检查资料',summary:'请编辑核对',action:'dispatch',deliveryType:'conversation',
        reviewerIds:[],artifactIds:[],assignments:[{kind:'work',instruction:'核对文稿',workerId,artifactIds:[]}]})};
    }
    calls++;
    throw Object.assign(new Error('private-path'),{code:'CODEX_RUNTIME_UNAVAILABLE'});
  }});
  const act=(action,data)=>studio.action({action,...data});
  const {id:projectId}=act('project.create',{name:'模拟环境',pm:{name:'主持人',engine:'codex'}});
  const {id:workerId}=act('worker.create',{projectId,name:'编辑',role:'核对资料',engine:'codex'});
  act('chat.send',{workerId,mode:'new',text:'核对文稿'});
  await until(()=>calls===1 && studio.idle());
  const {id}=act('meeting.open',{projectId,text:'安排编辑核对文稿'});
  const room=()=>store.get('meetings',id);
  await until(()=>room().status==='failed' && studio.idle());
  const failed=store.rows('runs').filter(run=>run.workerId===workerId);
  assert.equal(failed.length,2);
  for(const run of failed) {
    assert.equal(run.status,'failed');
    assert.equal(run.failureKind,'codex-runtime');
    assert.ok(!run.retriedBy);
    assert.ok(store.rows('messages').some(m=>m.runId===run.id && m.role==='system' && m.content===run.error));
  }
  const step=failed.find(run=>run.roomId===id);
  assert.ok(room().entries.some(entry=>entry.runId===step.id && entry.text===step.error));
  assert.equal(calls,2);
  act('run.retry',{runId:step.id});
  await until(()=>room().status==='failed' && studio.idle());
  assert.equal(calls,3);
  assert.ok(store.get('runs',step.id).retriedBy);
});

test('虚拟时钟会议中长思考不会误停，普通任务达到上限后独立回滚，构建继续执行',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alaya-clock-')),store=createStore(root);
  const clock=fakeClock(),jobs=[];
  const studio=createStudio(store,{runtimeClock:clock,availability:()=>({gemini:true}),runAgent:async args=>{
    if(args.outputSchema?.properties?.action) {
      return {text:JSON.stringify({title:'联合开发',summary:'分工已确认',action:'dispatch',deliveryType:'conversation',
        reviewerIds:[],artifactIds:[],assignments:[planner,developer].map(w=>({kind:'work',instruction:w.role,workerId:w.id,artifactIds:[]}))})};
    }
    const gate=Promise.withResolvers();
    args.onHealthProbe(()=>true);
    const file=join(args.cwd,'稿件.md');
    writeFileSync(file,'执行中');
    jobs.push({...args,file,finish:gate.resolve});
    await gate.promise;
    // Deliberately simulate a late successful reply after a timeout.
    writeFileSync(file,'迟到的写入');
    return {text:'完成'};
  }});
  t.after(async()=>{
    studio.shutdown();
    for(const job of jobs) job.finish();
    await until(()=>studio.idle());
    store.close();
    rmSync(root,{recursive:true,force:true,maxRetries:2});
  });
  const act=(action,data)=>studio.action({action,...data});
  const {id:projectId}=act('project.create',{name:'时限演练',pm:{name:'主持人',engine:'gemini'}});
  const hire=role=>act('worker.create',{projectId,role,name:role,engine:'gemini',timeBudget:role==='策划'?'standard':'long'});
  const planner=hire('策划'),developer=hire('Unity 构建');
  writeFileSync(join(planner.workspace,'Workspace','稿件.md'),'开工前');
  const {id}=act('meeting.open',{projectId,text:'策划与构建并行'});
  await until(()=>jobs.length===2);
  const dev=jobs.find(j=>j.workerId===developer.id),plan=jobs.find(j=>j.workerId===planner.id);
  const run=w=>store.rows('runs').find(r=>r.workerId===w.id);
  assert.equal(run(planner).timeoutMinutes,30);
  assert.equal(run(developer).timeoutMinutes,60);
  assert.equal(plan.managedTimeout,true);
  clock.advance(12);
  assert.ok(run(planner).idleSince);
  assert.equal(plan.signal.aborted,false);
  plan.onActivity();
  assert.equal(run(planner).idleSince,null);
  clock.advance(17);
  dev.onDelta('构建中');
  clock.advance(1);
  assert.equal(plan.signal.aborted,true);
  assert.equal(dev.signal.aborted,false);
  assert.equal(readFileSync(plan.file,'utf8'),'执行中');
  plan.finish();
  await until(()=>run(planner).status==='failed');
  assert.equal(run(planner).failureKind,'timeout');
  assert.match(run(planner).error,/30 分钟/);
  assert.equal(readFileSync(plan.file,'utf8'),'开工前');
  assert.equal(store.get('meetings',id).status,'working');
  clock.advance(20);
  assert.equal(dev.signal.aborted,false);
  dev.finish();
  await until(()=>studio.idle());
  assert.equal(run(developer).status,'completed');
  assert.equal(jobs.length,2);
  assert.equal(clock.count,0);
  assert.ok(!store.rows('artifacts').some(a=>a.runId===run(planner).id));
});

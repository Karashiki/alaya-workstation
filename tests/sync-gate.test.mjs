import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createStore} from '../store.mjs';
import {createStudio} from '../studio.mjs';
import {lead} from './team.mjs';

async function until(check) {
  for(let n=0;n<400;n++) {
    if(check()) return;
    await delay(10);
  }
  assert.fail('等待工作站状态变更超时');
}

function fixture(t,runAgent) {
  const dir=mkdtempSync(join(tmpdir(),'alaya-sync-gate-'));
  const gates=new Map();
  let store,studio;
  function open() {
    store=createStore(dir);
    studio=createStudio(store,{runAgent,availability:()=>({codex:true}),syncGate:id=>gates.get(id)});
  }
  async function close() {
    studio.shutdown();
    await until(studio.idle);
    store.close();
  }
  open();
  t.after(async()=>{await close();rmSync(dir,{recursive:true,force:true});});
  const act=(action,data)=>studio.action({action,...data});
  const project=act('project.create',{name:'要交接的项目',pm:lead});
  const gate=mode=>gates.set(project.id,mode);
  const wake=()=>{gate(false);studio.wakeProject(project.id);};
  const chat=(workerId=project.pmId)=>act('chat.send',{workerId,text:'确认状态',mode:'chat'});
  return {project,act,chat,gate,wake,activity:()=>studio.syncActivity(project.id),
    get studio(){return studio;},get store(){return store;},async restart(){await close();open();}};
}

test('等待交接时只允许处理正在执行的审批，阻止间接修改，接管后可先管理再恢复派工',async t=>{
  let calls=0,approved;
  const app=fixture(t,async({approve})=>{
    if(++calls===1) approved=await approve('测试本次命令');
    return {text:'已确认'};
  });
  const {act,project,studio,store}=app;
  const other=act('project.create',{name:'其他项目',pm:lead});
  const workerId=project.pmId,projectId=project.id;
  const memory=act('memory.save',{workerId,title:'测试',content:'不可删除'});
  const proposal=act('policy.propose',{projectId,title:'规范',content:'保持一致'});
  const art=act('art.propose',{workerId,prompt:'稍后绘制'});
  const first=app.chat(),queued=app.chat();
  await until(()=>app.activity().waiting===1);
  const prompt=store.rows('approvals').find(a=>a.id!==art.id);
  app.gate(true);
  assert.deepEqual(app.activity(),{running:1,waiting:1,queued:1,unsafe:false});
  for(const input of [
    {action:'worker.configure',workerId,projectId:other.id},
    {action:'project.configure',projectId,name:'禁止修改'},
    {action:'approval.resolve',approvalId:art.id,approved:true},
    {action:'run.cancel',runId:queued.id},
    {action:'memory.delete',id:memory.id},
    {action:'policy.resolve',id:proposal.id,approved:true},
    {action:'chat.send',workerId,text:'阻止新聊天'}
  ]) assert.throws(()=>studio.action(input),{status:409,message:/交接/});
  await assert.rejects(studio.classify({action:'chat.send',workerId,text:'消息'}),{status:409});
  act('approval.resolve',{approvalId:prompt.id,approved:true});
  await until(()=>!app.activity().running);
  assert.equal(approved,true);
  assert.equal(store.get('runs',first.id).status,'completed');
  assert.equal(store.get('runs',queued.id).status,'queued');
  app.gate('hold');
  act('project.configure',{projectId,name:'接管后管理'});
  app.chat();
  studio.wakeProject(projectId);
  await delay(15);
  assert.equal(app.activity().queued,2);
  assert.equal(calls,1);
  app.wake();
  await until(()=>calls===3 && studio.idle());
});

test('立即交接等执行端退出并回滚，保留排队和其他项目的工作',async t=>{
  const done=Promise.withResolvers(),otherDone=Promise.withResolvers();
  t.after(()=>{done.resolve();otherDone.resolve();});
  let path,signal,otherSignal;
  const app=fixture(t,async args=>{
    if(args.workerId!==app.project.pmId) {
      otherSignal=args.signal;
      await otherDone.promise;
    } else {
      signal=args.signal;
      path=join(args.cwd,'record.txt');
      writeFileSync(path,'未完成的修改');
      await done.promise;
      writeFileSync(path,'停止前最后一次写入');
    }
    return {text:'结束'};
  });
  const {project,studio,store}=app;
  const other=app.act('project.create',{name:'其他项目',pm:lead});
  writeFileSync(join(store.workerDir(project.id,project.pmId),'Workspace','record.txt'),'原始内容');
  const first=app.chat(),queued=app.chat(),unrelated=app.chat(other.pmId);
  await until(()=>signal && otherSignal);
  app.gate(true);
  studio.stopProject(project.id);
  assert.ok(signal.aborted);
  assert.equal(otherSignal.aborted,false);
  assert.equal(app.activity().running,1);
  done.resolve();
  await until(()=>app.activity().running===0);
  assert.equal(readFileSync(path,'utf8'),'原始内容');
  assert.deepEqual(app.activity(),{running:0,queued:1,waiting:0,unsafe:false});
  assert.equal(store.get('runs',first.id).status,'interrupted');
  assert.equal(store.get('runs',queued.id).status,'queued');
  assert.equal(studio.syncActivity(other.id).running,1);
  otherDone.resolve();
  await until(studio.idle);
  assert.equal(store.get('runs',unrelated.id).status,'completed');
});

for(const kind of ['回滚失败','无法确认执行结果']) {
  test(kind+'时阻止本次交接，恢复管理后历史错误不影响下一次交接',async t=>{
    const app=fixture(t,async({signal})=>{
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      if(kind==='无法确认执行结果') throw Object.assign(new Error(kind),{unconfirmedTurn:true});
      return {text:'结束'};
    });
    if(kind==='回滚失败') app.store.rollbackRun=()=>{throw new Error('模拟失败');};
    app.chat();
    await until(()=>app.activity().running);
    app.gate(true);
    app.studio.stopProject(app.project.id);
    await until(app.studio.idle);
    assert.equal(app.activity().unsafe,true);
    app.wake();
    assert.equal(app.activity().unsafe,false);
  });
}

test('会议收尾后延后 PM 协调，重启仍冻结，主动中断的会议不自动重试',async t=>{
  const done=Promise.withResolvers();
  t.after(()=>done.resolve());
  let worker,hosts=0,working=false;
  const app=fixture(t,async({outputSchema,signal})=>{
    if(outputSchema?.properties?.action) {
      if(++hosts===1) return {text:JSON.stringify({action:'dispatch',title:'协作',summary:'整理资料',
        assignments:[{workerId:worker.id,kind:'work',instruction:'整理',artifactIds:[]}],
        artifactIds:[],reviewerIds:[],deliveryType:'conversation'})};
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      signal.throwIfAborted();
    }
    working=true;
    await done.promise;
    return {text:'已整理'};
  });
  const projectId=app.project.id;
  worker=app.act('worker.create',{projectId,name:'助理',role:'整理资料',engine:'codex'});
  const room=app.act('meeting.open',{projectId,text:'整理资料'});
  await until(()=>working);
  app.gate(true);
  done.resolve();
  await until(app.studio.idle);
  assert.equal(app.store.get('meetings',room.id).pendingCoordination,true);
  await app.restart();
  await delay(20);
  assert.equal(hosts,1);
  app.wake();
  await until(()=>hosts===2);
  app.gate(true);
  app.studio.stopProject(projectId);
  await until(app.studio.idle);
  assert.equal(app.store.rows('runs').at(-1).status,'interrupted');
  assert.equal(app.store.get('meetings',room.id).status,'failed');
  app.gate(false);
  await app.restart();
  await delay(20);
  assert.equal(hosts,2);
});

test('审批中立即交接会拒绝未处理的命令且分类任务也计入运行数量',async t=>{
  let approved,signal;
  const app=fixture(t,async args=>{
    if(args.readOnly) {
      signal=args.signal;
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      signal.throwIfAborted();
    }
    approved=await args.approve('需要确认');
    return {text:'已结束'};
  });
  const {studio,project,act}=app;
  const w=act('worker.create',{projectId:project.id,name:'助理',role:'整理资料',engine:'codex'});
  act('chat.send',{workerId:w.id,mode:'new',text:'整理任务'});
  await until(()=>app.activity().waiting);
  app.gate(true);
  studio.stopProject(project.id);
  await until(studio.idle);
  assert.equal(approved,false);
  assert.equal(app.store.rows('approvals')[0].status,'rejected');
  app.wake();
  const msg={action:'chat.send',workerId:w.id,text:'那一块'};
  const decision=studio.classify(msg);
  await until(()=>signal);
  assert.equal(app.activity().running,1);
  app.gate(true);
  studio.stopProject(project.id);
  assert.ok(signal.aborted);
  const plan=await decision;
  assert.throws(()=>studio.action(msg,plan),{status:409});
  assert.equal(app.activity().running,0);
});

test('交接只执行申请时的排队名单，冻结外部操作，保留名单外排队项',async t=>{
  let calls=0;
  const app=fixture(t,async({approve})=>{
    if(++calls===1) await approve('确认第一项');
    return {text:'已完成'};
  });
  const id=app.project.id;
  const first=app.chat(),second=app.chat(),later=app.chat();
  app.gate(new Set([first.id,second.id]));
  assert.ok(app.studio.hasDrainQueue(id));
  assert.throws(()=>app.chat(),{status:409});
  assert.throws(()=>app.act('run.cancel',{runId:second.id}),{status:409});
  await until(()=>app.activity().waiting===1);
  assert.deepEqual(app.activity(),{running:1,waiting:1,queued:2,unsafe:false});
  app.act('approval.resolve',{approvalId:app.store.rows('approvals')[0].id,approved:true});
  await until(()=>calls===2 && app.studio.idle());
  assert.equal(app.store.get('runs',second.id).status,'completed');
  assert.equal(app.store.get('runs',later.id).status,'queued');
  assert.equal(app.studio.hasDrainQueue(id),false);
  assert.deepEqual(app.activity(),{running:0,waiting:0,queued:1,unsafe:false});
  await app.restart();
  await delay(20);
  assert.equal(calls,2);
  app.wake();
  await until(()=>calls===3 && app.studio.idle());
});

test('交接排队中的会议分工先执行其已有调整，完成后阻止 PM 开启下一轮',async t=>{
  let worker,queued,hosts=0;
  const prompts=[],finish=Promise.withResolvers();
  t.after(()=>finish.resolve());
  const app=fixture(t,async({outputSchema,prompt})=>{
    const schema=outputSchema?.properties;
    if(schema?.action) {
      hosts++;
      return {text:JSON.stringify({action:'dispatch',title:'准备',summary:'整理两份文件',
        assignments:['整理第一份','整理第二份'].map(instruction=>({workerId:worker.id,kind:'work',instruction,artifactIds:[]})),
        artifactIds:[],reviewerIds:[],deliveryType:'conversation'})};
    }
    if(schema?.changes) return {text:JSON.stringify({summary:'更新第二项',changes:[
      {runId:queued.id,action:'update',instruction:'整理第二份并补充结论',artifactIds:[]}
    ]})};
    prompts.push(prompt);
    await finish.promise;
    return {text:'整理完成'};
  });
  const projectId=app.project.id;
  worker=app.act('worker.create',{projectId,name:'助理',role:'整理',engine:'codex'});
  const room=app.act('meeting.open',{projectId,text:'整理两份文件'});
  await until(()=>prompts.length===1);
  queued=app.store.queuedRuns().find(r=>r.workerId===worker.id);
  const check=app.act('meeting.say',{meetingId:room.id,text:'请给第二份补充结论'});
  app.gate(new Set([queued.id]));
  assert.equal(app.studio.hasDrainQueue(projectId),true);
  await until(()=>app.store.get('runs',check.adjustmentId).status==='completed');
  finish.resolve();
  await until(()=>prompts.length===2 && app.studio.idle());
  assert.match(prompts[1],/整理第二份并补充结论/);
  assert.equal(hosts,1);
  assert.equal(app.store.get('meetings',room.id).pendingCoordination,true);
  assert.equal(app.studio.hasDrainQueue(projectId),false);
});

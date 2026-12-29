import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createStore} from '../store.mjs';
import {createStudio} from '../studio.mjs';
import {createDesktopAccess,desktopRequest} from '../computer-use.mjs';

const notepad={app:'notepad.exe',name:'记事本'};

test('项目对话复用任务编号时，手动电脑授权只延续到本轮结束',async()=>{
  let decisions=0;
  const store={get:table=>table==='workers'?{engine:'codex',projectId:'p'}:{status:'running'}};
  const access=createDesktopAccess({store,event:()=>{},askApproval:async()=>{decisions++;return true;}});
  for(const id of ['first','second']) {
    const ask=access.forRun({id,projectId:'p',workerId:'w',taskId:'t',topicRun:true},new AbortController().signal);
    assert.equal(await ask(notepad),true);
    assert.equal(await ask(notepad),true);
    access.release(id);
  }
  assert.equal(decisions,2);
});

test('电脑授权只匹配受支持的应用请求，不按提示词或显示名称判断',()=>{
  const meta={connector_id:'computer-use',codex_approval_kind:'mcp_tool_call',tool_params:{app:notepad.app}};
  const request={serverName:'node_repl',mode:'form',requestedSchema:{type:'object',properties:{}},
    message:'Allow Codex to use notepad?',_meta:meta};
  assert.equal(desktopRequest(request).app,notepad.app);
  for(const patch of [{serverName:'unknown'},{_meta:null},{_meta:{...meta,tool_params:{app:notepad.app,code:'x'}}},
    {_meta:{...meta,tool_params:{app:'a\nb'}}},{_meta:{...meta,connector_id:'other'}},
    {requestedSchema:{type:'object',properties:{},required:['scope']}}]) {
    assert.equal(desktopRequest({...request,...patch}),null);
  }
});

test('正在操作的员工独占桌面，取消等待不会占用下一次授权',async()=>{
  const events=[];
  const store={get:table=>table==='workers'?{engine:'codex',computerUseAutoApprove:true}:{status:'running'}};
  const access=createDesktopAccess({store,event:id=>events.push(id)});
  const enter=(id,signal=new AbortController().signal)=>access.forRun({id,workerId:id},signal)(notepad);
  assert.equal(await enter('one'),true);
  const controller=new AbortController();
  const second=enter('two',controller.signal);
  const third=enter('three');
  controller.abort();
  assert.equal(await second,false);
  assert.deepEqual(events,['one','two','two','three','three']);
  access.release('one');
  assert.equal(await third,true);
  access.release('three');
});

async function until(check,label) {
  for(let i=0;i<500;i++) {
    const value=check();
    if(value) return value;
    await delay(10);
  }
  assert.fail(label);
}

function fixture(t,request=args=>args.approveComputerUse(notepad)) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-computer-use-')));
  const env={HOME:root,USERPROFILE:root,CODEX_HOME:root,CODEX_BIN:join(root,'no-codex'),AGY_BIN:join(root,'no-agy')};
  const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  let store,studio;
  t.after(async()=>{
    try {
      studio?.shutdown();
      if(studio) await until(()=>studio.idle(),'模拟员工未退出');
    } finally {
      store?.close();
      for(const [key,value] of Object.entries(saved)) {
        if(value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
      assert.equal(realpathSync.native(root),root);
      rmSync(root,{recursive:true,force:true,maxRetries:3});
    }
  });
  writeFileSync(join(root,'models_cache.json'),JSON.stringify({models:[{slug:'fixture',visibility:'list'}]}));
  store=createStore(join(root,'data'));
  const results=[],plans=[];
  let failure;
  studio=createStudio(store,{availability:()=>({codex:true}),async runAgent(args) {
    if(args.outputSchema?.properties?.action) {
      plans.push(args);
      return {text:JSON.stringify({title:'安排测试',summary:'请确认任务',action:'ask',
        deliveryType:'conversation',assignments:[],artifactIds:[],reviewerIds:[]})};
    }
    try {
      assert.equal(await args.approve('普通命令'),false);
      assert.equal(typeof args.approveComputerUse,'function');
      results.push(await request(args));
      return {text:'已处理电脑操作申请'};
    } catch(error) {
      failure=error;
      throw error;
    }
  }});
  const act=(action,fields)=>studio.action({action,...fields});
  const project=act('project.create',{name:'电脑操作测试',pm:{name:'主持',engine:'codex'}});
  const hire=name=>act('worker.create',{projectId:project.id,name,role:'测试',engine:'codex'});
  const worker=hire('测试甲');
  const open=(memberIds=[worker.id])=>act('meeting.open',{projectId:project.id,memberIds,text:'请核对记事本窗口'});
  const follow=room=>act('meeting.say',{meetingId:room.id,text:'请继续检查记事本'});
  const approvals=()=>store.rows('approvals');
  const wait=(check,label)=>until(()=>{
    if(failure) throw failure;
    const failed=store.rows('runs').find(r=>r.status==='failed');
    if(failed) assert.fail(failed.error);
    return check();
  },label);
  const pending=()=>wait(()=>approvals().find(a=>a.status==='pending'),'未收到电脑操作审批');
  const resolve=(a,approved)=>act('approval.resolve',{approvalId:a.id,approved});
  const done=()=>wait(()=>{
    assert.ok(!approvals().some(a=>a.status==='pending'),'出现了额外审批');
    return studio.idle() && !store.rows('runs').some(r=>r.status==='queued');
  },'任务未结束');
  return {store,act,project,worker,hire,open,follow,approvals,pending,resolve,done,results,plans};
}

test('同轮并发申请只需一次审批，授权在同员工同任务的后续轮次有效，换人或新任务须重新审批',async t=>{
  const f=fixture(t,async args=>Promise.all([args.approveComputerUse(notepad,args.signal),args.approveComputerUse(notepad)]));
  const room=f.open();
  const a=await f.pending();
  assert.equal(a.kind,'computer-use');
  assert.equal(a.workerId,f.worker.id);
  assert.equal(a.projectId,f.project.id);
  const run=f.store.get('runs',a.runId);
  assert.equal(run.kind,'room-work');
  assert.equal(run.taskId,room.taskId);
  assert.equal(run.status,'waiting');
  assert.equal(f.approvals().length,1);
  f.resolve(a,true);
  await f.done();
  assert.throws(()=>f.resolve(a,true));
  f.follow(room);
  await f.done();
  assert.equal(f.approvals().length,1);
  assert.deepEqual(f.results,[[true,true],[true,true]]);

  const other=f.hire('测试乙');
  f.act('task.members',{meetingId:room.id,revision:f.store.get('meetings',room.id).revision,memberIds:[other.id]});
  f.follow(room);
  const second=await f.pending();
  assert.equal(second.workerId,other.id);
  assert.equal(f.store.get('runs',second.runId).taskId,room.taskId);
  f.resolve(second,true);
  await f.done();
  const next=f.open();
  assert.notEqual(next.taskId,room.taskId);
  const third=await f.pending();
  assert.equal(third.workerId,f.worker.id);
  assert.equal(f.store.get('runs',third.runId).taskId,next.taskId);
  f.resolve(third,false);
  await f.done();
  assert.deepEqual(f.results.slice(2),[[true,true],[false,false]]);
});

test('拒绝后同轮不再询问，用户追加新要求后可以再次申请',async t=>{
  const f=fixture(t,async args=>[await args.approveComputerUse(notepad),await args.approveComputerUse(notepad)]);
  const room=f.open();
  f.resolve(await f.pending(),false);
  await f.done();
  assert.deepEqual(f.results,[[false,false]]);
  f.follow(room);
  f.resolve(await f.pending(),true);
  await f.done();
  assert.deepEqual(f.results[1],[true,true]);
  assert.deepEqual(f.approvals().map(a=>a.status),['rejected','approved']);
});

test('已完成的回合不能迟到申请，任务验收后重新开启也须重新审批',async t=>{
  let previous;
  const f=fixture(t,args=>{
    previous=args.approveComputerUse;
    return previous(notepad);
  });
  const room=f.open();
  f.resolve(await f.pending(),true);
  await f.done();
  assert.equal(await previous(notepad),false);
  const current=()=>({meetingId:room.id,revision:f.store.get('meetings',room.id).revision});
  f.act('meeting.accept',current());
  f.act('task.reopen',current());
  f.follow(room);
  f.resolve(await f.pending(),false);
  await f.done();
  assert.deepEqual(f.results,[true,false]);
});

test('自动批准只影响电脑操作，关闭后同一任务不能沿用自动授权',async t=>{
  const f=fixture(t);
  const configure=computerUseAutoApprove=>f.act('worker.configure',{workerId:f.worker.id,computerUseAutoApprove});
  assert.equal(configure(true).computerUseAutoApprove,true);
  const room=f.open();
  await f.done();
  assert.deepEqual(f.results,[true]);
  assert.equal(configure(false).computerUseAutoApprove,false);
  f.follow(room);
  const a=await f.pending();
  assert.equal(a.kind,'computer-use');
  f.resolve(a,false);
  await f.done();
  assert.deepEqual(f.results,[true,false]);
});

for(const cancel of ['请求','任务']) test('取消'+cancel+'会拒绝待处理的电脑操作，迟到批准无效',async t=>{
  const controller=new AbortController();
  const f=fixture(t,args=>args.approveComputerUse(notepad,controller.signal));
  f.open();
  const a=await f.pending();
  if(cancel==='请求') controller.abort();
  else f.act('run.cancel',{runId:a.runId});
  await f.done();
  assert.deepEqual(f.results,[false]);
  assert.equal(f.store.get('runs',a.runId).status,cancel==='请求'?'completed':'cancelled');
  assert.equal(f.store.get('approvals',a.id).status,'rejected');
  assert.throws(()=>f.resolve(a,true));
});

test('多人会议的只读协调即使开启自动批准也不提供电脑操作授权',async t=>{
  const f=fixture(t);
  f.act('worker.configure',{workerId:f.project.pmId,computerUseAutoApprove:true});
  f.open([f.worker.id,f.hire('测试乙').id]);
  await f.done();
  assert.equal(f.plans.length,1);
  assert.equal(f.plans[0].readOnly,true);
  assert.equal(f.plans[0].approveComputerUse,undefined);
  assert.equal(await f.plans[0].approve('普通命令'),false);
  assert.deepEqual(f.approvals(),[]);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createStore} from '../store.mjs';
import {createStudio} from '../studio.mjs';
import {namedTransfer} from '../meeting-transfer.mjs';

const request='小米好像有点儿问题，策划工作先交给WX来做吧。';
const reply=value=>({text:JSON.stringify(value)});
async function until(check) {
  for(let i=0;i<600;i++) {
    const result=check();
    if(result) return result;
    await delay(10);
  }
  assert.fail('等待会议状态超时');
}

test('只处理明确且唯一的点名交接，保留疑问、否定、多人同名和多分工的歧义',()=>{
  const old={id:'old',name:'小米'}, next={id:'new',name:'WX'};
  const jobs=[{id:'one',workerId:'old'}], roster=[old,next];
  for(const text of [request,'请把小米的任务转交给 WX','让 wx 接手小米的工作','WX 接替小米']) {
    assert.deepEqual(namedTransfer(text,jobs,roster),{runId:'one',workerId:'new'});
  }
  for(const text of ['如果小米失败了就交给WX','不要让WX接手小米的工作','WX 接替小米吗？','WX 接替小米，另外把登录页删了','“WX接替小米”']) {
    assert.equal(namedTransfer(text,jobs,roster),undefined);
  }
  assert.equal(namedTransfer(request,[...jobs,{...jobs[0],id:'two'}],roster),undefined);
  assert.equal(namedTransfer(request,jobs,[...roster,{id:'another',name:'wx'}]),undefined);
});

async function fixture(t,{denied=false,managed=false,review=false}={}) {
  const root=mkdtempSync(join(tmpdir(),'alaya-transfer-')),store=createStore(root);
  const runs=()=>store.rows('runs');
  const old=[],peers=[],successors=[];
  const contents='章节策划'.repeat(3200)+'文档结尾';
  let plans=0,checks=0;
  const studio=createStudio(store,{maxConcurrent:3,assessmentTimeoutMs:35,availability:()=>({codex:true,gemini:true}),runAgent:async args=>{
    const schema=args.outputSchema?.properties;
    if(schema?.changes) {
      checks++;
      await delay(4000,undefined,{signal:args.signal});
      assert.fail('只读判断应超时');
    }
    if(schema?.action) {
      const first=++plans===1;
      const assignments=[
        {workerId:gemini.id,kind:review?'review':'work',instruction:'阅读策划文档、拆解需求',artifactIds:[file.id]},
        {workerId:peer.id,kind:'work',instruction:'程序验证',artifactIds:[]}
      ];
      return reply({title:'共同制作',summary:first?'开始执行':'提交验收',deliveryType:'conversation',
        action:first?'dispatch':'deliver',assignments:first?assignments:[],reviewerIds:first && review?[gemini.id]:[],artifactIds:[]});
    }
    const gate=Promise.withResolvers();
    const call={...args,finish:gate.resolve};
    if(args.workerId===gemini.id) {
      old.push(call);
      args.onThread('original-gemini-thread');
      writeFileSync(join(args.cwd,'temp.txt'),'未完成');
      if(denied) throw Object.assign(new Error('需要确认工具操作'),{emptyResponse:true,permissionDenied:true});
    } else if(args.workerId===peer.id) peers.push(call);
    else successors.push(call);
    await gate.promise;
    return schema?.verdict?reply({verdict:'pass',note:'已审核'}):{text:'工作完成'};
  }});
  t.after(async()=>{
    studio.shutdown();
    for(const call of [...old,...peers,...successors]) call.finish();
    await until(()=>studio.idle());
    store.close();
    rmSync(root,{recursive:true,force:true});
  });
  const act=(action,fields)=>studio.action({action,...fields});
  const p=act('project.create',{name:'新员工接替',pm:{name:'主持人',engine:'codex'}});
  const hire=(name,engine='codex')=>act('worker.create',{projectId:p.id,name,role:name,engine});
  const gemini=hire('小米','gemini'),peer=hire('开发');
  const file=act('project.attach',{projectId:p.id,name:'策划文档.md',contentBase64:Buffer.from(contents).toString('base64')});
  const first={text:'设计和开发',artifactIds:[file.id]};
  const meetingId=managed?act('chat.send',{...first,workerId:p.pmId,mode:'new'}).roomId:act('meeting.open',{...first,projectId:p.id}).id;
  const room=()=>store.get('meetings',meetingId);
  const action=(name,extra={})=>act('meeting.'+name,{meetingId,revision:room().revision,...extra});
  const ask=text=>managed?act('chat.send',{workerId:p.pmId,mode:'auto',text}):action('say',{text});
  await until(()=>old.length && peers.length);
  const run=runs().find(r=>r.workerId===gemini.id);
  const wx=hire('WX');
  const transfer=extra=>action('transfer',{workerId:wx.id,runId:run.id,...extra});
  return {room,runs,run,wx,file,old,peers,successors,ask,act,action,transfer,store,contents,get checks(){return checks;}};
}

for(const managed of [false,true]) test((managed?'PM 工位':'会议室')+'点名接替不调用判断模型，等待旧工位退出并保留无关工作',async t=>{
  const a=await fixture(t,{managed});
  assert.ok(a.old[0].prompt.includes(a.contents));
  assert.ok(!a.peers[0].prompt.includes(a.contents));
  a.ask(request);
  await until(()=>a.old[0].signal.aborted);
  assert.equal(a.checks,0);
  assert.equal(a.successors.length,0);
  assert.equal(a.peers[0].signal.aborted,false);
  assert.throws(()=>a.transfer(),/更新|替换/);
  a.old[0].finish();
  const next=await until(()=>a.successors[0]);
  assert.equal(next.workerId,a.wx.id);
  assert.equal(next.threadId,undefined);
  assert.match(next.prompt,/阅读策划文档、拆解需求/);
  assert.equal(readFileSync(join(next.cwd,'.inputs',a.file.id,a.file.name),'utf8'),a.contents);
  assert.equal(a.room().workerIds.includes(a.wx.id),true);
  assert.equal(a.room().entries.some(e=>e.pending),false);
  next.finish();
  a.peers[0].finish();
  await until(()=>a.room().status==='review');
  assert.equal(a.peers.length,1);
  assert.equal(a.old.length,1);
  assert.equal(a.successors.length,1);
  assert.match(a.runs().findLast(r=>r.roomRole==='coordinator').prompt,/transfers/);
});

test('Gemini 工具确认被拒时不重放，所有任务已结束仍可把失败分工转交',async t=>{
  const a=await fixture(t,{denied:true});
  a.peers[0].finish();
  await until(()=>a.room().status==='failed');
  assert.equal(a.old.length,1);
  const rev=a.room().revision;
  const other=a.act('project.create',{name:'其他项目',pm:{name:'他人',engine:'codex'}});
  assert.throws(()=>a.transfer({workerId:other.pmId}),/当前项目/);
  assert.throws(()=>a.transfer({workerId:a.run.workerId}),/另一位/);
  assert.equal(a.room().revision,rev);
  a.transfer();
  assert.throws(()=>a.transfer({revision:rev}),/更新/);
  (await until(()=>a.successors[0])).finish();
  await until(()=>a.room().status==='review');
  assert.equal(a.peers.length,1);
  assert.equal(a.old.length,1);
});

test('原消息判断超时后才添加新人，可重新处理原文，已交稿件留档且不重复发送',async t=>{
  const a=await fixture(t);
  a.store.patch('workers',a.wx.id,{name:'其他人'});
  a.ask(request);
  await until(()=>!a.room().adjustmentId);
  assert.equal(a.checks,1);
  assert.ok(a.room().entries.some(e=>e.pending));
  assert.match(a.room().entries.at(-1).text,/超过.*重新处理/);
  a.old[0].finish();
  await until(()=>a.store.get('runs',a.run.id).status==='completed');
  a.store.patch('workers',a.wx.id,{name:'WX'});
  a.action('reassess');
  assert.equal(a.room().entries.filter(e=>e.text===request).length,1);
  assert.equal(a.room().entries.some(e=>e.pending),false);
  assert.equal(a.checks,1);
  assert.ok(a.room().entries.some(e=>e.runId===a.run.id && e.superseded));
  assert.throws(()=>a.action('reassess'),/已经处理/);
  (await until(()=>a.successors[0])).finish();
  a.peers[0].finish();
  await until(()=>a.room().status==='review');
});

test('转交审核时原岗位不再是指定审核人，必须取得接替人的真实结论',async t=>{
  const a=await fixture(t,{review:true});
  a.transfer();
  assert.deepEqual(a.room().reviewerIds,[a.wx.id]);
  assert.deepEqual(a.room().reviews,{});
  a.old[0].finish();
  const next=await until(()=>a.successors[0]);
  assert.ok(next.outputSchema.properties.verdict);
  next.finish();
  a.peers[0].finish();
  await until(()=>a.room().status==='review');
  assert.equal(a.room().reviews[a.wx.id].verdict,'pass');
});

test('不同工位接替也必须等回滚成功，恢复失败禁止新工位开工',async t=>{
  const a=await fixture(t);
  t.mock.method(a.store,'rollbackRun',()=>{throw new Error('模拟回滚失败');});
  a.transfer();
  await until(()=>a.old[0].signal.aborted);
  a.old[0].finish();
  a.peers[0].finish();
  await until(()=>a.room().status==='clarify');
  assert.equal(a.successors.length,0);
  assert.equal(a.room().needsCheck,true);
  assert.equal(a.peers[0].signal.aborted,false);
});

import {team,lead} from './team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from '../store.mjs';
import { createStudio } from '../studio.mjs';

async function workstation(t,runAgent) {
  const directory=await mkdtemp(join(tmpdir(),'alaya-employees-'));
  const store=createStore(directory);
  const studio=createStudio(store,{runAgent,availability:()=>({codex:true,deepseek:true})});
  t.after(async()=>{
    studio.shutdown();
    while(!studio.idle()) await delay(5);
    store.close();
    await rm(directory,{recursive:true,force:true});
  });
  team(studio,'员工管理测试');
  return {store,studio,act:(action,fields)=>studio.action({action,...fields})};
}
async function until(check) {
  for(let i=0;i<200;i++) {
    const value=check();
    if(value) return value;
    await delay(10);
  }
  assert.fail('员工状态未在预期时间内出现');
}
const conflict=err=>err.status===409;

test('busy employees accept queued messages without concurrent execution',async t=>{
  const entered=Promise.withResolvers(),proceed=Promise.withResolvers();
  t.after(()=>proceed.resolve());
  const {store,act}=await workstation(t,async({approve,signal,prompt})=>{
    if(prompt.endsWith('第一份工作')) {
      entered.resolve();
      await Promise.race([proceed.promise,new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))]);
      await approve('写入交付文件');
    }
    return {text:'完成'};
  });
  const [,w]=store.rows('workers');
  const workerId=w.id;
  const run=act('chat.send',{workerId,text:'第一份工作'});
  function locked(status) {
    assert.equal(store.get('runs',run.id).status,status);
    assert.equal(act('chat.send',{workerId,mode:'new',text:'排队输入'}).status,'queued');
    assert.throws(()=>act('art.propose',{workerId,prompt:'并行手动申请'}),conflict);
    assert.throws(()=>act('worker.dismiss',{workerId}),conflict);
  }
  locked('queued');
  await entered.promise;
  locked('running');
  // A meeting or ticket may still queue work to hand off to the same employee.
  const task=act('task.create',{projectId:w.projectId,title:'工单',brief:'工单',items:[{workerId,brief:'后续工单'}]});
  act('task.dispatch',{taskId:task.id});
  proceed.resolve();
  const approval=await until(()=>store.rows('approvals').find(a=>a.status==='pending'));
  locked('waiting');
  act('approval.resolve',{approvalId:approval.id,approved:true});
  await until(()=>store.get('tasks',task.id).status==='review');
  act('chat.send',{workerId,text:'新的工作',mode:'new'});
  assert.equal(store.rows('messages').filter(m=>m.content==='排队输入').length,3);
});

test('dismissal keeps files, credit and approvals while excluding the employee from all new jobs',async t=>{
  const {store,studio,act}=await workstation(t,async({cwd,art})=>{
    if(art) {
      const image=join(cwd,'插图.png');
      await writeFile(image,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64'));
      return {text:'绘制完成',imagePaths:[image]};
    }
    await writeFile(join(cwd,'原稿.txt'),'初稿内容');
    return {text:'已交稿'};
  });
  const [,w]=store.rows('workers'),workerId=w.id,projectId=w.projectId;
  const task=act('task.create',{projectId,title:'写稿',brief:'写稿',items:[{workerId,brief:'写稿'}]});
  act('task.dispatch',{taskId:task.id});
  await until(()=>store.get('tasks',task.id).status==='review');
  const file=store.rows('artifacts').find(a=>a.name==='原稿.txt');
  const approval=act('art.propose',{workerId,prompt:'插图'});
  assert.match(studio.state().workers.find(w=>w.id===workerId).dismissBlockedReason,/审批/);
  assert.throws(()=>act('worker.dismiss',{workerId}),conflict);
  act('approval.resolve',{approvalId:approval.id,approved:false});
  const fired=act('worker.dismiss',{workerId});
  assert.ok(fired.dismissedAt);
  assert.equal(act('worker.dismiss',{workerId}).dismissedAt,fired.dismissedAt);
  assert.equal(store.get('artifacts',file.id).workerId,workerId);
  assert.equal(await readFile(store.file(file.id),'utf8'),'初稿内容');
  act('task.complete',{taskId:task.id});
  for(const [action,fields] of [
    ['chat.send',{workerId,text:'再来一份'}],['art.propose',{workerId,prompt:'画图'}],
    ['task.create',{projectId,title:'单',brief:'内容',items:[{workerId,brief:'任务'}]}],
    ['art.create',{projectId,workerId,prompt:'画图'}],['artifact.adopt',{artifactId:file.id,workerId}],
    ['project.import',{projectId,workerId,name:'新稿.txt',contentBase64:'YQ=='}]
  ]) assert.throws(()=>act(action,fields),conflict);
  const [pm]=store.rows('workers');
  assert.throws(()=>act('worker.dismiss',{workerId:pm.id}),conflict);
  const hired=act('worker.create',{projectId,name:'新员工',role:'美术',engine:'codex'});
  const art=act('art.create',{projectId,prompt:'画图'});
  assert.equal(art.workerId,hired.id);
  await until(()=>store.get('runs',art.id).status==='completed');
});

test('a new meeting host uses the saved conversation and their own thread after dismissal',async t=>{
  const calls=[];
  const {store,act}=await workstation(t,async args=>{
    calls.push(args);
    return {threadId:'session-'+args.workerId,text:JSON.stringify({
      action:'ask',deliveryType:'conversation',title:'讨论',summary:'还需说明哪个方面？',assignments:[],reviewerIds:[],artifactIds:[]
    })};
  });
  const [host,nextHost]=store.rows('workers');
  const meeting=act('meeting.open',{projectId:host.projectId,text:'一起讨论原需求'});
  await until(()=>store.get('meetings',meeting.id).status==='clarify');
  act('worker.dismiss',{workerId:host.id,successorId:nextHost.id});
  act('meeting.say',{meetingId:meeting.id,text:'继续讨论排版'});
  await until(()=>store.get('meetings',meeting.id).status==='clarify');
  assert.equal(calls.length,2);
  assert.equal(calls[1].workerId,nextHost.id);
  assert.ok(!calls[1].threadId);
  assert.match(calls[1].prompt,/一起讨论原需求/);
  assert.match(calls[1].prompt,/继续讨论排版/);
  const roster=JSON.parse(calls[1].prompt.split('可用员工：')[1].split('\n')[0]);
  assert.ok(!roster.some(w=>w.id===host.id));
});

test('an in-flight meeting adjusts its roster and retains the assigned reviewer until delivery',async t=>{
  const decide=Promise.withResolvers(),finishWork=Promise.withResolvers();
  t.after(()=>{decide.resolve();finishWork.resolve();});
  let host,reviewer,leaver,round=0,refreshedRoster;
  const {store,studio,act}=await workstation(t,async args=>{
    if(args.outputSchema?.properties.verdict) return {text:JSON.stringify({verdict:'pass',note:'审阅通过'})};
    if(!args.outputSchema?.properties.action) {
      await finishWork.promise;
      return {text:'已提出建议'};
    }
    round++;
    const result={action:'dispatch',title:'协作审阅',summary:'安排工作',deliveryType:'conversation',
      assignments:[],artifactIds:[],reviewerIds:[reviewer.id]};
    if(round===1) {
      await decide.promise;
      result.assignments=[{workerId:leaver.id,kind:'work',instruction:'给出建议',artifactIds:[]}];
    } else if(round===2) {
      refreshedRoster=JSON.parse(args.prompt.split('本次重试的最新可用员工：')[1]);
      result.assignments=[{workerId:host.id,kind:'work',instruction:'接手建议',artifactIds:[]}];
    } else if(round===3) {
      result.assignments=[{workerId:reviewer.id,kind:'review',instruction:'审阅建议',artifactIds:[]}];
    } else result.action='deliver';
    return {text:JSON.stringify(result)};
  });
  [host,reviewer,leaver]=store.rows('workers');
  const meeting=act('meeting.open',{projectId:host.projectId,text:'提出建议并审阅'});
  await until(()=>round===1);
  act('worker.dismiss',{workerId:leaver.id});
  decide.resolve();
  await until(()=>store.get('meetings',meeting.id).status==='working');
  assert.ok(!refreshedRoster.some(w=>w.id===leaver.id));
  assert.match(studio.state().workers.find(w=>w.id===reviewer.id).dismissBlockedReason,/指定审阅人/);
  assert.throws(()=>act('worker.dismiss',{workerId:reviewer.id}),conflict);
  finishWork.resolve();
  await until(()=>store.get('meetings',meeting.id).status==='review');
  act('worker.dismiss',{workerId:reviewer.id});
  assert.equal(store.get('meetings',meeting.id).reviews[reviewer.id].verdict,'pass');
});

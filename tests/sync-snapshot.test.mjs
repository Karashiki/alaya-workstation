import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../store.mjs';
import { createStudio } from '../studio.mjs';
import { exportProject, importProject, localFingerprint } from '../sync-snapshot.mjs';

function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-snap-')));
  const a=createStore(join(root,'a','.studio')), b=createStore(join(root,'b','.studio'));
  t.after(()=>{ a.close(); b.close(); rmSync(root,{recursive:true,force:true}); });
  const project=a.createProject('绘本',join(root,'自定义'));
  const id=project.id, game=a.sharedWorkspace(id);
  const worker=a.createWorkspace(a.add('workers',{projectId:id,name:'作者',engine:'codex',
    employeeNo:a.nextEmployeeNo(),threadId:'local-thread-private',terminalSandbox:false,computerUseAutoApprove:true}));
  a.patch('projects',id,{pmId:worker.id});
  const run=(status='completed')=>a.add('runs',{kind:'work',projectId:id,workerId:worker.id,shared:true,status,engine:'codex'});
  return {root,a,b,id,game,worker,run,dir:join(root,'package')};
}
const text=file=>readFileSync(file,'utf8');

test('交接只导出已生效的个人记忆，回到原机后保留本机审核记录与原稿',async t=>{
  const {a,b,id,worker,run,dir,root}=fixture(t);
  const source=run();
  const fields={projectId:id,workerId:worker.id,runId:source.id,source:'auto',kind:'lesson',title:'经验'};
  const active=a.add('memories',{...fields,status:'approved',content:'核对分辨率',original:{title:'原文',content:'private-draft'}});
  const legacy=a.add('memories',{...fields,content:'旧版经验'});
  const before=await localFingerprint(a,id);
  const pending=a.add('memories',{...fields,status:'pending',content:'private-pending'});
  const rejected=a.add('memories',{...fields,status:'rejected',content:'private-rejected'});
  const {digest}=await exportProject(a,id,dir);
  assert.equal(digest,before);
  const index=join(dir,'state','snapshot.json'), payload=text(index);
  assert.doesNotMatch(payload,/private-|原文/);
  assert.deepEqual(JSON.parse(payload).records.memories.map(m=>m.id),[active.id,legacy.id]);
  assert.equal(a.get('memories',active.id).original.content,'private-draft');
  await importProject(b,id,dir,digest);
  assert.equal(b.rows('memories').length,2);
  assert.equal(b.get('memories',active.id).original,undefined);
  b.patch('memories',active.id,{content:'复核目标分辨率'});
  const back=join(root,'back'), next=await exportProject(b,id,back);
  await importProject(a,id,back,next.digest);
  assert.equal(await localFingerprint(a,id),next.digest);
  assert.equal(a.get('memories',active.id).content,'复核目标分辨率');
  assert.equal(a.get('memories',active.id).original.content,'private-draft');
  assert.equal(a.get('memories',pending.id).content,'private-pending');
  assert.equal(a.get('memories',rejected.id).content,'private-rejected');
  for(const invalid of [{status:'pending'},{status:'rejected'},{original:{content:'private-data'}}]) {
    const data=JSON.parse(payload);
    Object.assign(data.records.memories[0],invalid);
    writeFileSync(index,JSON.stringify(data));
    await assert.rejects(importProject(b,id,dir),/个人记忆/);
  }
});

test('另一台电脑将历史移入探索后，原机只撤回被移动回合的个人记忆建议',async t=>{
  const {a,b,id,worker,run,dir,root}=fixture(t);
  const first=run(),last=run();
  const origin=a.add('meetings',{projectId:id,mode:'topic',runIds:[first.id,last.id],
    entries:[{text:'visible',nativeTurn:{threadId:'local-thread',turnId:'local-turn'}}],
    threads:{chat:{threadId:'local-thread',turnId:'local-turn'}}});
  a.patch('projects',id,{mainTopicId:origin.id});
  for (const r of [first,last]) {
    a.patch('runs',r.id,{topicRun:true,roomId:origin.id});
    a.add('memories',{projectId:id,workerId:worker.id,roomId:origin.id,runId:r.id,source:'auto',kind:'lesson',
      title:'个人建议',content:r.id,status:'pending'});
  }
  const source=await exportProject(a,id,dir);
  await importProject(b,id,dir,source.digest);
  const imported=b.get('meetings',origin.id);
  assert.deepEqual(imported.threads,{});
  assert.deepEqual(imported.entries,[{text:'visible'}]);
  assert.equal(b.get('projects',id).mainTopicId,origin.id);
  assert.equal(b.rows('memories').length,0);
  b.patch('meetings',origin.id,{runIds:[first.id]});
  b.add('meetings',{projectId:id,mode:'topic',sourceTopicId:origin.id,exploration:true,runIds:[first.id,last.id],threads:{}});
  const back=join(root,'after-split'), next=await exportProject(b,id,back);
  await importProject(a,id,back,next.digest);
  assert.equal(await localFingerprint(a,id),next.digest);
  const all=a.rows('memories');
  assert.equal(all.find(m=>m.runId===first.id).status,'pending');
  const withdrawn=all.find(m=>m.runId===last.id);
  assert.equal(withdrawn.status,'rejected');
  assert.equal(withdrawn.reviewedBy,'split');
});

test('交接保留话题只读锁，接收端放宽过的本机权限不会覆盖排队回合的只读要求',async t=>{
  const {a,b,id,worker,run,dir,root}=fixture(t);
  const prior=run(),queued=run('queued');
  const room=a.add('meetings',{projectId:id,mode:'topic',readOnly:true,externalTools:true,runIds:[prior.id,queued.id],
    threads:{['topic:'+worker.id]:{threadId:'machine-only'}}});
  const common={roomId:room.id,topicRun:true,kind:'room-work'};
  a.patch('runs',prior.id,{...common,projectChat:false,externalTools:true});
  a.patch('runs',queued.id,{...common,projectChat:true,shared:false,readWorkspace:'shared',terminalSandbox:true});
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.3');
  const index=join(dir,'state','snapshot.json'),original=text(index);
  assert.doesNotMatch(original,/machine-only|terminalSandbox|externalTools/);
  await importProject(b,id,dir,digest);
  assert.equal(b.get('meetings',room.id).readOnly,true);
  assert.ok(!b.get('meetings',room.id).externalTools);
  assert.deepEqual(b.get('meetings',room.id).threads,{});
  assert.equal(b.get('runs',queued.id).readWorkspace,'shared');
  const back=join(root,'back'),next=await exportProject(b,id,back);
  await importProject(a,id,back,next.digest);
  assert.equal(a.get('workers',worker.id).terminalSandbox,false);
  assert.equal(a.get('runs',prior.id).terminalSandbox,false);
  assert.equal(a.get('runs',queued.id).terminalSandbox,true);
  assert.equal(a.get('runs',queued.id).projectChat,true);
  assert.equal(await localFingerprint(a,id),next.digest);
  for(const change of [{projectChat:false},{shared:true},{readWorkspace:'unknown'},{readWorkspace:'exploration'},{sandboxId:room.id}]) {
    const data=JSON.parse(original);
    Object.assign(data.records.runs.find(r=>r.id===queued.id),change);
    writeFileSync(index,JSON.stringify(data));
    await assert.rejects(importProject(b,id,dir),/只读|本机探索/);
  }
  const bad=JSON.parse(original);
  bad.records.meetings[0].readOnly='false';
  writeFileSync(index,JSON.stringify(bad));
  await assert.rejects(importProject(b,id,dir),/只读锁/);
});

test('对话预览图以独立附件随项目交接，接收后不写入工程',async t=>{
  const {a,b,id,dir,worker}=fixture(t);
  const run=a.add('runs',{workerId:worker.id,projectId:id,status:'completed',kind:'import',engine:'local',taskId:null});
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=','base64');
  const image=a.attachFile(run,'预览.png',bytes);
  a.patch('artifacts',image.id,{preview:true,attachment:true});
  const room=a.add('meetings',{projectId:id,mode:'topic',readOnly:true,threads:{},runIds:[],
    entries:[{role:'worker',text:'预览',workerId:worker.id,artifactIds:[image.id]}]});
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.4');
  await importProject(b,id,dir,digest);
  assert.deepEqual(b.get('meetings',room.id).entries[0].artifactIds,[image.id]);
  assert.ok(b.get('artifacts',image.id).preview);
  assert.deepEqual(readFileSync(b.file(image.id)),bytes);
  assert.ok(!existsSync(join(b.sharedWorkspace(id),image.name)));
  assert.ok(!existsSync(join(b.runDir({projectId:id,workerId:worker.id}),image.name)));
});

test('多人点名的分工和交接背景随协作迁移，换机后仍能按 ID 核对同名员工',async t=>{
  const {a,b,id,dir}=fixture(t);
  const source=a.add('meetings',{projectId:id,mode:'topic',threads:{},runIds:[]});
  const people=['美术','程序','测试'].map(role=>a.createWorkspace(a.add('workers',{
    projectId:id,name:'同事',role,engine:'codex',employeeNo:a.nextEmployeeNo()
  })));
  const mentions=people.map(w=>({workerId:w.id,label:w.name+'（'+w.employeeNo+'）'}));
  const room=a.add('meetings',{projectId:id,mode:'collaboration',sourceTopicId:source.id,revision:1,threads:{},
    memberIds:people.map(w=>w.id),mentions,sourceContext:'按已确认的第一版方案执行',runIds:[]});
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.5');
  await importProject(b,id,dir,digest);
  const copy=b.get('meetings',room.id);
  assert.deepEqual(copy.mentions,mentions);
  assert.equal(copy.sourceContext,room.sourceContext);
});

test('多人意见交接后保留每人的只读权限、排队状态和探索历史，拒绝错配的点名或运行记录',async t=>{
  const {a,b,id,dir,root,worker,run}=fixture(t);
  const peer=a.createWorkspace(a.add('workers',{projectId:id,name:'程序',engine:'codex',employeeNo:a.nextEmployeeNo()}));
  const first=run(),later=run('queued');
  const q={role:'user',id:'question-1',text:'说说看法',discussion:true,runIds:[first.id,later.id],memberIds:[worker.id,peer.id]};
  const answer={role:'worker',id:'answer-1',text:'美术意见',workerId:worker.id,runId:first.id,discussionId:q.id};
  const task=a.add('tasks',{projectId:id,workflow:'topic',status:'running'});
  const room=a.add('meetings',{projectId:id,mode:'topic',taskId:task.id,readOnly:true,threads:{},entries:[q,answer],
    cut:0,activeRunIds:[later.id],runIds:q.runIds});
  const common={roomId:room.id,taskId:task.id,topicRun:true,directMember:true,kind:'room-work',projectChat:true,
    shared:false,readWorkspace:'personal',discussionId:q.id};
  a.patch('runs',first.id,common);
  a.patch('runs',later.id,{...common,workerId:peer.id});
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.6');
  await importProject(b,id,dir,digest);
  const copy=b.get('meetings',room.id);
  assert.deepEqual(copy.activeRunIds,[later.id]);
  assert.deepEqual(copy.entries,[q,answer]);
  assert.equal(b.get('runs',later.id).terminalSandbox,true);
  const index=join(dir,'state','snapshot.json'),original=text(index);
  for(const change of [
    r=>{r.runs.find(v=>v.id===later.id).projectChat=false;},
    r=>{r.meetings[0].activeRunIds=[];},
    r=>{r.meetings[0].entries[0].memberIds.reverse();},
    r=>{r.meetings[0].entries[0].runIds=[first.id,first.id];}
  ]) {
    const payload=JSON.parse(original);
    change(payload.records);
    writeFileSync(index,JSON.stringify(payload));
    await assert.rejects(importProject(b,id,dir),/只读|多人讨论/);
  }
  a.patch('runs',later.id,{status:'completed'});
  a.patch('meetings',room.id,{entries:[],activeRunIds:[],runIds:[]});
  const child=a.add('meetings',{projectId:id,mode:'topic',exploration:true,sourceTopicId:room.id,threads:{},
    entries:[q,answer,{...answer,id:'answer-2',workerId:peer.id,runId:later.id}],activeRunIds:[],runIds:q.runIds});
  const splitDir=join(root,'split'),split=await exportProject(a,id,splitDir);
  await importProject(b,id,splitDir,split.digest);
  assert.deepEqual(b.get('meetings',child.id).entries[0],q);
});

test('跨机交接移除原生分支、未见的本机消息及外部工具许可，保留确认文字和协作沙箱',async t=>{
  const {a,b,id,worker,run,dir,root}=fixture(t);
  const topic=a.add('meetings',{projectId:id,mode:'topic',threads:{},runIds:[]});
  const queued=run('queued');
  const room=a.add('meetings',{projectId:id,mode:'collaboration',threads:{},runIds:[queued.id],sourceTopicId:topic.id,
    topicHandoff:true,externalTools:true,sourceContext:'已确认的公开方案',
    topicForks:[{workerId:worker.id,threadId:'private-parent',turnId:'private-turn',delta:'private-delta'}]});
  a.patch('runs',queued.id,{roomId:room.id,kind:'room-work',prompt:'已确认的公开方案',terminalSandbox:true});
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.7');
  const index=join(dir,'state','snapshot.json'),raw=text(index);
  assert.doesNotMatch(raw,/private-parent|private-turn|private-delta|topicForks|externalTools/);
  await importProject(b,id,dir,digest);
  const copy=b.get('meetings',room.id);
  assert.equal(copy.sourceContext,'已确认的公开方案');
  assert.ok(copy.topicHandoff && !copy.topicForks && !copy.externalTools);
  const back=join(root,'back'),next=await exportProject(b,id,back);
  await importProject(a,id,back,next.digest);
  assert.equal(a.get('workers',worker.id).terminalSandbox,false);
  assert.equal(a.get('runs',queued.id).terminalSandbox,true);
  const bad=JSON.parse(raw);
  bad.records.meetings.find(m=>m.id===room.id).topicForks=room.topicForks;
  writeFileSync(index,JSON.stringify(bad));
  await assert.rejects(importProject(b,id,dir),/本机信息/);
});

function outcomeFixture(t) {
  const f=fixture(t),{a,id,worker,run}=f;
  const outcomeIds=['accepted','superseded'];
  const received=run();
  const topic=a.add('meetings',{projectId:id,mode:'topic',threads:{},runIds:[received.id],
    entries:[{role:'worker',id:'reply',workerId:worker.id,runId:received.id,text:'知道了',outcomeIds:[...outcomeIds,'earlier']}]});
  a.patch('runs',received.id,{topicRun:true,kind:'room-work',roomId:topic.id,outcomeIds,
    inheritedOutcomeIds:['earlier']});
  const source=a.add('meetings',{projectId:id,mode:'collaboration',status:'clarify',reopened:true,
    topicHandoff:true,sourceTopicId:topic.id,runIds:[],threads:{worker:'local-room-thread'},entries:[
      {role:'worker',id:'draft',workerId:worker.id,text:'已完成',nativeTurn:{threadId:'local-room-thread',turnId:'local-turn'}},
      {role:'coordinator',id:'report',workerId:worker.id,text:'本轮交付已就绪'}
    ]});
  const result={id:'accepted',roomId:source.id,title:'第一版',summary:'已验收项目',shared:'目标为横屏',
    createdAt:new Date().toISOString(),anchorId:'moved-by-split',workers:[
      {workerId:worker.id,summary:'实现菜单',files:['ui/menu.json'],entryId:'draft'}]};
  a.patch('meetings',topic.id,{outcomes:[result]});
  const continuation=a.add('meetings',{projectId:id,mode:'collaboration',topicHandoff:true,sourceTopicId:topic.id,
    threads:{},runIds:[],continueRoomId:source.id,continueWorkers:[{workerId:worker.id,context:'保留现有菜单布局'}],
    topicForks:[{workerId:worker.id,threadId:'local-room-thread',turnId:'local-turn',delta:'local-delta'}]});
  return {...f,topic,result,source,continuation,received,outcomeIds};
}

test('跨端保留已验收的协作回流与继续修改的每人背景，协作原生回合只留本机',async t=>{
  const {a,b,id,dir,source,topic,received,result,continuation,outcomeIds}=outcomeFixture(t);
  const local=structuredClone(result);
  local.workers[0].files.push('.env.local','.git/config');
  a.patch('meetings',topic.id,{outcomes:[local]});
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.8');
  const raw=text(join(dir,'state','snapshot.json'));
  assert.doesNotMatch(raw,/local-room-thread|local-turn|nativeTurn|local-delta|\.env\.local|\.git\/config/);
  assert.equal(a.get('meetings',source.id).entries[0].nativeTurn.turnId,'local-turn');
  await importProject(b,id,dir,digest);
  assert.deepEqual(b.get('meetings',topic.id).outcomes,[result]);
  assert.deepEqual(b.get('meetings',topic.id).entries[0].outcomeIds,[...outcomeIds,'earlier']);
  assert.deepEqual(b.get('runs',received.id).outcomeIds,outcomeIds);
  assert.deepEqual(b.get('runs',received.id).inheritedOutcomeIds,['earlier']);
  assert.equal(b.get('meetings',source.id).entries[0].nativeTurn,undefined);
  const copy=b.get('meetings',continuation.id);
  assert.equal(copy.continueRoomId,source.id);
  assert.deepEqual(copy.continueWorkers,continuation.continueWorkers);
  assert.equal(copy.topicForks,undefined);
  assert.equal(await localFingerprint(b,id),digest);
});

test('撤销回流后不恢复旧结论，历史接收记录和继续修改分别要求支持回流的版本',async t=>{
  const {a,b,id,root,topic,received,continuation,outcomeIds,result}=outcomeFixture(t);
  const minimum=async name=>(await exportProject(a,id,join(root,name))).metadata.minimumStudioVersion;
  a.patch('meetings',topic.id,{outcomes:[]});
  assert.equal(await minimum('revoked'),'2.0.0-preview.8');
  await importProject(b,id,join(root,'revoked'));
  assert.deepEqual(b.get('meetings',topic.id).outcomes,[]);
  assert.deepEqual(b.get('runs',received.id).outcomeIds,outcomeIds);
  a.patch('meetings',topic.id,{entries:[]});
  a.patch('runs',received.id,{outcomeIds:[],inheritedOutcomeIds:[]});
  assert.equal(await minimum('continuation'),'2.0.0-preview.8');
  a.patch('meetings',continuation.id,{continueRoomId:undefined,continueWorkers:undefined});
  a.patch('runs',received.id,{outcomeIds});
  assert.equal(await minimum('run-receipt'),'2.0.0-preview.8');
  a.patch('runs',received.id,{outcomeIds:[],inheritedOutcomeIds:outcomeIds});
  assert.equal(await minimum('inherited-receipt'),'2.0.0-preview.8');
  a.patch('runs',received.id,{inheritedOutcomeIds:[]});
  a.patch('meetings',topic.id,{entries:topic.entries});
  assert.equal(await minimum('entry-receipt'),'2.0.0-preview.8');
  a.patch('meetings',topic.id,{entries:[]});
  assert.equal(await minimum('empty'),'2.0.0-preview.7');
  a.patch('meetings',topic.id,{outcomes:[{...result,anchorId:''}]});
  assert.equal(await minimum('outcomes-only'),'2.0.0-preview.8');
});

test('拒绝跨话题、错误员工消息或混入本机原生回合的协作回流与继续修改记录',async t=>{
  const {a,b,id,dir,source,topic,continuation}=outcomeFixture(t);
  const other=a.add('meetings',{projectId:id,mode:'topic',threads:{},entries:[],runIds:[]});
  const peer=a.createWorkspace(a.add('workers',{projectId:id,name:'其他员工',engine:'codex',employeeNo:a.nextEmployeeNo()}));
  await exportProject(a,id,dir);
  const index=join(dir,'state','snapshot.json'),raw=text(index);
  for(const change of [
    ({topic})=>topic.outcomes.push({...topic.outcomes[0],id:'other-version'}),
    ({source})=>source.sourceTopicId=other.id,
    ({source})=>source.entries[0].nativeTurn={threadId:'forged',turnId:'foreign'},
    ({outcome})=>outcome.shared='a'.repeat(1601),
    ({outcome})=>outcome.workers[0].entryId='report',
    ({outcome})=>outcome.workers[0].workerId=peer.id,
    ({outcome})=>outcome.workers[0].files=['../outside.txt'],
    ({outcome})=>outcome.workers[0].files=Array(33).fill('card.json'),
    ({topic})=>topic.entries[0].outcomeIds=['same','same'],
    ({records})=>records.runs[0].outcomeIds='wrong',
    ({records})=>records.runs[0].inheritedOutcomeIds=['same','same'],
    ({next})=>next.sourceTopicId=other.id,
    ({next})=>next.continueRoomId=next.id,
    ({next})=>next.continueWorkers[0].context='b'.repeat(6001),
    ({next})=>next.continueWorkers.push(next.continueWorkers[0])
  ]) {
    const payload=JSON.parse(raw),{records}=payload;
    const meeting=m=>records.meetings.find(v=>v.id===m.id);
    change({records,source:meeting(source),topic:meeting(topic),outcome:meeting(topic).outcomes[0],next:meeting(continuation)});
    writeFileSync(index,JSON.stringify(payload));
    await assert.rejects(importProject(b,id,dir),/协作回流|继续修改|本机信息/);
  }
  assert.equal(b.get('projects',id),null);
});

function workFixture(t) {
  const f=fixture(t),{a,id,worker,run}=f;
  const first=run(),next=run(),queued=run('queued');
  const task=a.add('tasks',{projectId:id,workflow:'topic',status:'running'});
  const workId=randomUUID(),workEntryId=randomUUID(),newId=randomUUID();
  const reply={role:'worker',id:randomUUID(),workerId:worker.id,runId:first.id,workId,
    text:'菜单已改成横屏',artifactIds:[],nativeTurn:{threadId:'private-work',turnId:'private-turn'}};
  const question={role:'user',id:randomUUID(),workerId:worker.id,runId:queued.id,workId:newId,text:'接着实现刚才的方案'};
  const topic=a.add('meetings',{projectId:id,mode:'topic',taskId:task.id,threads:{},entries:[question],
    runIds:[queued.id],activeRunIds:[queued.id],outcomes:[]});
  // The previous work was split off, and the original acceptance withdrawn.
  const child=a.add('meetings',{projectId:id,mode:'topic',exploration:true,sourceTopicId:topic.id,
    threads:{},entries:[reply,{...reply,id:randomUUID(),runId:next.id,text:'更新图标'}],runIds:[first.id,next.id]});
  const source=a.add('meetings',{projectId:id,mode:'collaboration',topicHandoff:true,sourceTopicId:topic.id,
    threads:{},entries:[{role:'worker',id:workEntryId,workerId:worker.id,text:'菜单初版'}]});
  const common={topicRun:true,kind:'room-work',scope:'topic',roomRole:'worker',projectChat:false,
    roomId:topic.id,taskId:task.id,terminalSandbox:false,workId,workTitle:'调整菜单'};
  a.patch('runs',first.id,{...common,workEntryId,codexThreadId:'private-work',outcomeIds:[workId]});
  a.patch('runs',next.id,{...common,workEntryId:reply.id});
  a.patch('runs',queued.id,{...common,workId:newId,workTitle:'新方案',workDiscussion:true,
    branchFrom:{threadId:'private-discussion',turnId:'private-turn'}});
  return {...f,topic,child,source,first,next,queued,workId,reply,question};
}

test('交接保留撤销状态，移除本机快照凭证，拒绝导入伪造凭证',async t=>{
  const {a,b,id,dir,first}=workFixture(t);
  a.patch('runs',first.id,{undoable:true,undone:true,undoProof:'local-proof',workTarget:'菜单',
    undoRebases:[{proof:'local-edits'}]});
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.10');
  const index=join(dir,'state','snapshot.json'),raw=text(index);
  assert.doesNotMatch(raw,/local-proof|local-edits|undoProof|undoRebases/);
  for(const fields of [{undoProof:'a'.repeat(64)},{undoRebases:[{proof:'x'}]}]) {
    const data=JSON.parse(raw);
    Object.assign(data.records.runs.find(r=>r.id===first.id),fields);
    writeFileSync(index,JSON.stringify(data));
    await assert.rejects(importProject(b,id,dir),/本机信息/);
  }
  writeFileSync(index,raw);
  await importProject(b,id,dir,digest);
  assert.equal(b.get('runs',first.id).undone,true);
  assert.equal(b.get('runs',first.id).undoProof,undefined);
});

test('单人工作跨端保留拆分和已撤销的历史引用，本机切点不迁移，接收端强制工作区沙箱',async t=>{
  const {a,b,id,dir,root,worker,topic,child,first,next,queued,workId,reply,question}=workFixture(t);
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.9');
  assert.doesNotMatch(text(join(dir,'state','snapshot.json')),/private-|nativeTurn|branchFrom|codexThreadId|terminalSandbox/);
  await importProject(b,id,dir,digest);
  assert.deepEqual(b.get('meetings',topic.id).entries,[question]);
  const saved=b.get('meetings',child.id).entries[0];
  assert.equal(saved.workId,workId);
  assert.equal(saved.text,reply.text);
  assert.equal(b.get('runs',next.id).workEntryId,reply.id);
  assert.equal(b.get('runs',queued.id).workDiscussion,true);
  assert.equal(b.get('runs',queued.id).workTitle,'新方案');
  const back=join(root,'back'),returned=await exportProject(b,id,back);
  assert.equal(returned.digest,digest);
  await importProject(a,id,back,returned.digest);
  assert.equal(a.get('workers',worker.id).terminalSandbox,false);
  for(const r of [first,next,queued]) assert.equal(a.get('runs',r.id).terminalSandbox,true);
});

test('交接拒绝伪造的工作来源、越界执行和不匹配的工作消息',async t=>{
  const {a,b,id,dir,topic,child,source,first,next,queued,reply}=workFixture(t);
  const peer=a.createWorkspace(a.add('workers',{projectId:id,name:'设计师',engine:'codex',employeeNo:a.nextEmployeeNo()}));
  await exportProject(a,id,dir);
  const index=join(dir,'state','snapshot.json'),raw=text(index);
  for(const change of [
    ({queued})=>delete queued.workId,
    ({queued})=>queued.workId='bad-id',
    ({queued})=>queued.workDiscussion='true',
    ({queued})=>queued.workTitle='a'.repeat(151),
    ({queued})=>queued.scope='only',
    ({queued})=>queued.projectChat=true,
    ({queued})=>queued.exploration=true,
    ({queued})=>queued.topicRun=false,
    ({queued})=>queued.roomRole='coordinator',
    ({queued})=>queued.workEntryId=reply.id,
    ({queued})=>queued.branchFrom={threadId:'forged'},
    ({first})=>first.workEntryId=randomUUID(),
    ({next})=>next.workEntryId='bad-id',
    ({child})=>child.entries[0].workId=randomUUID(),
    ({topic})=>topic.entries[0].workerId=peer.id,
    ({source})=>source.entries[0].workerId=peer.id,
    ({source})=>source.sourceTopicId=child.id
  ]) {
    const payload=JSON.parse(raw),{records}=payload;
    const room=m=>records.meetings.find(v=>v.id===m.id),run=r=>records.runs.find(v=>v.id===r.id);
    change({source:room(source),topic:room(topic),child:room(child),first:run(first),next:run(next),queued:run(queued)});
    writeFileSync(index,JSON.stringify(payload));
    await assert.rejects(importProject(b,id,dir),/话题工作|本机信息/);
  }
  assert.equal(b.get('projects',id),null);
});

test('多人自动分工可分别沿用工作或从头开始，跨端继续保留各自背景和回流关联',async t=>{
  const {a,b,id,worker,root,dir,topic,result,continuation}=outcomeFixture(t);
  const peer=a.createWorkspace(a.add('workers',{projectId:id,name:'美术',engine:'codex',employeeNo:a.nextEmployeeNo()}));
  const workId=randomUUID();
  const continueWorkers=[{workerId:worker.id,context:'本人交付：菜单',workId},{workerId:peer.id,context:'',fresh:true}];
  a.patch('meetings',continuation.id,{autoWork:true,continueRoomId:undefined,continueWorkers});
  const {metadata,digest}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'2.0.0-preview.9');
  await importProject(b,id,dir,digest);
  const copy=b.get('meetings',continuation.id);
  assert.equal(copy.autoWork,true);
  assert.equal(copy.continueRoomId,undefined);
  assert.equal(copy.topicForks,undefined);
  assert.deepEqual(copy.continueWorkers,continueWorkers);
  const index=join(dir,'state','snapshot.json'),raw=text(index);
  for(const change of [
    r=>delete r.autoWork,r=>delete r.topicHandoff,r=>r.autoWork='true',
    r=>r.continueRoomId=r.id,r=>r.continueWorkers[0].workId='bad',
    r=>r.continueWorkers[1].fresh=1,r=>r.continueWorkers[0].context='a'.repeat(6001)
  ]) {
    const payload=JSON.parse(raw);
    change(payload.records.meetings.find(m=>m.id===continuation.id));
    writeFileSync(index,JSON.stringify(payload));
    await assert.rejects(importProject(b,id,dir),/自动分工|继续修改/);
  }
  a.patch('meetings',continuation.id,{continueWorkers:undefined});
  assert.equal((await exportProject(a,id,join(root,'auto-only'))).metadata.minimumStudioVersion,'2.0.0-preview.9');
  a.patch('meetings',continuation.id,{autoWork:undefined});
  result.workers[0].workId=workId;
  a.patch('meetings',topic.id,{outcomes:[result]});
  const returned=join(root,'accepted'),saved=await exportProject(a,id,returned);
  assert.equal(saved.metadata.minimumStudioVersion,'2.0.0-preview.9');
  await importProject(b,id,returned,saved.digest);
  assert.equal(b.get('meetings',topic.id).outcomes[0].workers[0].workId,workId);
  result.workers[0].workId='invalid';
  a.patch('meetings',topic.id,{outcomes:[result]});
  await assert.rejects(exportProject(a,id,join(root,'invalid')),/协作回流/);
});

test('交接最低版本按需提升，旧话题及仅有探索工作区的记录仍用原版本',async t=>{
  const {a,b,id,worker,root}=fixture(t);
  const room=a.add('meetings',{projectId:id,mode:'topic',threads:{},runIds:[]});
  const minimum=async name=>(await exportProject(a,id,join(root,name))).metadata.minimumStudioVersion;
  assert.equal(await minimum('legacy'),'2.0.0-preview.1');
  a.patch('meetings',room.id,{readOnly:true});
  assert.equal(await minimum('locked'),'2.0.0-preview.3');
  a.patch('meetings',room.id,{readOnly:false,exploration:true,sandbox:{status:'merged'}});
  assert.equal(await minimum('unlocked'),'2.0.0-preview.2');
  const old=a.add('runs',{projectId:id,workerId:worker.id,roomId:room.id,topicRun:true,kind:'room-work',status:'completed',
    engine:'codex',projectChat:true,shared:false,exploration:true,sandboxId:room.id,readWorkspace:'exploration'});
  a.patch('meetings',room.id,{runIds:[old.id]});
  assert.equal(await minimum('history'),'2.0.0-preview.3');
  await importProject(b,id,join(root,'history'));
  assert.equal(b.get('meetings',room.id).readOnly,false);
  assert.equal(b.get('runs',old.id).readWorkspace,'exploration');
  assert.equal(b.get('runs',old.id).terminalSandbox,true);
});

test('新接入方式要求目标工作站支持新版驱动，工程权限和连接密钥保留在原设备',async t=>{
  const {a,b,id,worker,dir,game}=fixture(t);
  a.patch('workers',worker.id,{engine:'qwen-cli',model:'qwen4-max',cliWorkspace:true});
  a.add('deepseek',{id:worker.id,engine:'qwen-api',secret:'device-only'});
  const q=a.add('runs',{kind:'work',projectId:id,workerId:worker.id,status:'queued',engine:'qwen-cli',cliWorkspace:true});
  mkdirSync(join(game,'.qwen'));
  writeFileSync(join(game,'.qwen','settings.json'),'device-only');
  const {digest,metadata}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'0.2.2');
  assert.equal(digest,await localFingerprint(a,id));
  const manifest=text(join(dir,'state','snapshot.json'));
  assert.doesNotMatch(manifest,/device-only|cliWorkspace|\.qwen/);
  assert.equal(JSON.parse(manifest).minimumStudioVersion,'0.2.2');
  await importProject(b,id,dir,digest);
  assert.equal(b.get('workers',worker.id).engine,'qwen-cli');
  assert.equal(b.get('workers',worker.id).cliWorkspace,undefined);
  assert.equal(b.get('runs',q.id).cliWorkspace,undefined);
  assert.equal(b.get('deepseek',worker.id),null);
});

test('导出、摘要扫描与接管预处理期间可以响应其他项目操作',async t=>{
  const {a,b,id,game,dir}=fixture(t);
  const other=b.createProject('其他项目');
  writeFileSync(join(game,'asset.bin'),Buffer.alloc(1024*1024,7));
  async function responsive(action) {
    let serviced=false;
    const pending=action();
    const turn=new Promise(resolve=>setImmediate(()=>{
      serviced=b.get('projects',other.id)?.name==='其他项目';
      resolve();
    }));
    const result=await pending;
    assert.ok(serviced,'后台文件处理期间主事件循环未能响应');
    await turn;
    return result;
  }
  const {digest}=await responsive(()=>exportProject(a,id,dir));
  assert.equal(await responsive(()=>localFingerprint(a,id)),digest);
  assert.equal((await responsive(()=>importProject(b,id,dir,digest))).digest,digest);
});

test('迁移项目记录、历史预览、员工文件及排队任务，排除敏感文件与其历史对象',async t=>{
  const {a,b,id,game,worker,run,dir}=fixture(t);
  const other=a.createProject('不同项目');
  a.add('tasks',{projectId:other.id,title:'not-shared-task'});
  a.add('deepseek',{id:worker.id,secret:'local-secret'});
  mkdirSync(join(game,'空目录'));
  mkdirSync(join(game,'.git'));
  writeFileSync(join(game,'.git','config'),'not-shared-git');
  for(const name of ['.alaya-tmp','.sworld-tmp']) {
    mkdirSync(join(game,name));
    writeFileSync(join(game,name,'profile'),'not-shared-profile');
  }
  mkdirSync(join(game,'ProjectSettings'));
  writeFileSync(join(game,'ProjectSettings','ProjectVersion.txt'),'2022.3');
  mkdirSync(join(game,'Library'));
  writeFileSync(join(game,'Library','cache'),'not-shared-cache');
  writeFileSync(join(worker.workspace,'Workspace','notes.txt'),'个人资料');
  const r=run();
  a.before(r);
  writeFileSync(join(game,'.env.local'),'not-shared-credentials');
  writeFileSync(join(game,'封面.png'),'image-v1');
  writeFileSync(join(game,'index.html'),'<img src="封面.png">');
  const artifacts=a.collect(r);
  const env=artifacts.find(a=>a.name==='.env.local'), page=artifacts.find(a=>a.name==='index.html');
  const version=a.adopt(page.id);
  a.add('events',{runId:r.id,text:'done'});
  const decision=a.add('approvals',{projectId:id,workerId:worker.id,runId:r.id,
    status:'approved',description:'not-shared-command '+game});
  a.add('messages',{projectId:id,workerId:worker.id,runId:r.id,content:'完成',artifactIds:artifacts.map(a=>a.id)});
  a.add('tasks',{projectId:id,threads:{host:'cli-task-thread'},title:'发版'});
  a.add('meetings',{projectId:id,mode:'collaboration',threads:{host:'cli-meeting-thread'},workerIds:[worker.id]});
  const q=run('queued');
  writeFileSync(join(game,'封面.png'),'image-v2');
  const {digest}=await exportProject(a,id,dir);
  assert.equal(digest,await localFingerprint(a,id));
  assert.equal(text(join(dir,'game','封面.png')),'image-v2');
  assert.ok(!existsSync(join(dir,'game','Library')));
  assert.ok(!existsSync(join(dir,'game','.git')));
  for(const name of ['.alaya-tmp','.sworld-tmp']) assert.ok(!existsSync(join(dir,'game',name)));
  assert.ok(!existsSync(join(dir,'game','.env.local')));
  assert.ok(!existsSync(join(dir,'state','blobs',env.hash)));
  const index=text(join(dir,'state','snapshot.json'));
  assert.doesNotMatch(index,/local-thread-private|cli-.*-thread|not-shared|local-secret|自定义|\.env\.local|computerUseAutoApprove/);
  assert.deepEqual(await importProject(b,id,dir,digest),{digest,backupDir:null});
  assert.equal(await localFingerprint(b,id),digest);
  assert.equal(b.rows('projects').length,1);
  assert.equal(b.rows('events')[0].text,'done');
  assert.equal(b.get('approvals',decision.id).status,'approved');
  assert.match(b.get('approvals',decision.id).description,/发起设备/);
  assert.deepEqual(b.rows('meetings')[0].threads,{});
  assert.equal(b.get('workers',worker.id).terminalSandbox,true);
  assert.equal(b.get('workers',worker.id).computerUseAutoApprove,false);
  assert.equal(b.get('workers',worker.id).threadId,null);
  assert.equal(b.queuedRuns()[0].id,q.id);
  assert.equal(b.rows('messages')[0].artifactIds.length,2);
  assert.equal(b.get('artifacts',env.id),null);
  assert.equal(text(b.relative(page.id,'封面.png')),'image-v1');
  assert.equal(text(join(b.projectDir(id),version.deliveryPath)),text(b.file(page.id)));
  assert.equal(text(join(b.workerDir(id,worker.id),'Workspace','notes.txt')),'个人资料');
  assert.ok(existsSync(join(b.sharedWorkspace(id),'空目录')));
  b.patch('workers',worker.id,{threadId:'new-machine'});
  b.add('deepseek',{id:worker.id,secret:'machine-only'});
  writeFileSync(join(b.sharedWorkspace(id),'.env'),'machine-only');
  assert.equal(await localFingerprint(b,id),digest);
  writeFileSync(join(b.sharedWorkspace(id),'封面.png'),'image-v3');
  assert.notEqual(await localFingerprint(b,id),digest);
});

test('重接管保留本机策略与凭据，备份原文件，刷新内存视图但不覆盖其他项目',async t=>{
  const {a,b,id,game,worker,run,dir,root}=fixture(t);
  writeFileSync(join(game,'a.txt'),'old');
  const r=run('queued');
  await exportProject(a,id,dir);
  await importProject(b,id,dir);
  assert.equal(b.desktopRuns()[0].status,'queued');
  const other=b.createProject('别的项目');
  const borrowed=b.add('tasks',{projectId:other.id,title:'不变'});
  b.add('deepseek',{id:worker.id,secret:'this-machine'});
  b.patch('workers',worker.id,{terminalSandbox:false,computerUseAutoApprove:true});
  const local=b.sharedWorkspace(id);
  writeFileSync(join(local,'.env'),'here');
  mkdirSync(join(local,'.git'));
  writeFileSync(join(local,'.git','config'),'local-repo');
  a.patch('runs',r.id,{status:'completed'});
  writeFileSync(join(game,'a.txt'),'new');
  const next=join(root,'next'), {digest}=await exportProject(a,id,next);
  const {backupDir}=await importProject(b,id,next,digest);
  assert.match(backupDir,/\.alaya-backup-/);
  assert.equal(text(join(backupDir,'project','Shared','Workspace','a.txt')),'old');
  assert.equal(JSON.parse(text(join(backupDir,'records.json'))).records.runs[0].status,'queued');
  assert.equal(text(join(local,'a.txt')),'new');
  assert.equal(text(join(local,'.env')),'here');
  assert.equal(text(join(local,'.git','config')),'local-repo');
  assert.equal(b.get('workers',worker.id).terminalSandbox,false);
  assert.equal(b.get('workers',worker.id).computerUseAutoApprove,true);
  assert.equal(b.get('deepseek',worker.id).secret,'this-machine');
  assert.equal(b.desktopRuns()[0].status,'completed');
  assert.deepEqual(b.get('tasks',borrowed.id),borrowed);
  assert.equal(await localFingerprint(b,id),digest);
});

test('阻止在途任务、跨项目引用、路径穿越、损坏的文件及未匹配版本',async t=>{
  const {a,b,id,game,run,dir}=fixture(t);
  const r=run('waiting');
  await assert.rejects(exportProject(a,id,dir),/审批/);
  a.patch('runs',r.id,{status:'completed'});
  writeFileSync(join(game,'game.txt'),'abc');
  await exportProject(a,id,dir);
  await assert.rejects(importProject(b,id,dir,'wrong'),/版本/);
  const index=join(dir,'state','snapshot.json'), original=text(index);
  const mutate=fn=>{const data=JSON.parse(original);fn(data);writeFileSync(index,JSON.stringify(data));};
  mutate(data=>data.records.runs[0].workerId='outside');
  await assert.rejects(importProject(b,id,dir),/跨项目/);
  mutate(data=>data.files[0].name='../elsewhere');
  await assert.rejects(importProject(b,id,dir),/路径/);
  writeFileSync(index,original);
  writeFileSync(join(dir,'game','game.txt'),'123');
  await assert.rejects(importProject(b,id,dir),/校验/);
  assert.equal(b.get('projects',id),null);
  assert.equal(existsSync(join(b.projectsRoot,id)),false);
});

test('外项目 ID 冲突时保留旧工程和数据库',async t=>{
  const {a,b,id,game,dir,root}=fixture(t);
  const asset=join(game,'Assets');
  mkdirSync(asset);
  writeFileSync(join(asset,'a.txt'),'old');
  await exportProject(a,id,dir);
  await importProject(b,id,dir);
  const other=b.createProject('其他');
  const task=b.add('tasks',{projectId:other.id});
  a.add('tasks',{projectId:id,id:task.id});
  writeFileSync(join(asset,'a.txt'),'new');
  const next=join(root,'second');
  await exportProject(a,id,next);
  const before=await localFingerprint(b,id);
  await assert.rejects(importProject(b,id,next),/编号.*冲突/);
  assert.equal(await localFingerprint(b,id),before);
  assert.deepEqual(b.get('tasks',task.id),task);
});

test('拒绝交接包中的目录联接',async t=>{
  const {a,b,id,game,dir}=fixture(t), asset=join(game,'Assets');
  mkdirSync(asset);
  writeFileSync(join(asset,'a.txt'),'test');
  await exportProject(a,id,dir);
  const external=join(dir,'game','Assets');
  rmSync(external,{recursive:true});
  try { symlinkSync(asset,external,process.platform==='win32'?'junction':'dir'); }
  catch (error) {
    if (['EPERM','EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试目录联接');
    throw error;
  }
  await assert.rejects(importProject(b,id,dir),/链接/);
  assert.equal(b.get('projects',id),null);
});

test('拒绝缺失的历史快照对象，事务提交失败时还原文件、数据库及本地凭据',async t=>{
  const {a,b,id,game,run,dir,root}=fixture(t);
  writeFileSync(join(game,'a.txt'),'old');
  await exportProject(a,id,dir);
  await importProject(b,id,dir);
  const local=b.sharedWorkspace(id), before=await localFingerprint(b,id);
  writeFileSync(join(local,'.env'),'private');
  const r=run();
  a.before(r);
  writeFileSync(join(game,'a.txt'),'new');
  const [artifact]=a.collect(r);
  const next=join(root,'second');
  const {digest}=await exportProject(a,id,next);
  const blob=join(next,'state','blobs',artifact.hash);
  rmSync(blob);
  await assert.rejects(importProject(b,id,next,digest),/缺失/);
  assert.equal(await localFingerprint(b,id),before);
  writeFileSync(blob,'new');
  const tx=b.tx;
  b.tx=fn=>tx(()=>{fn();throw new Error('模拟提交失败');});
  await assert.rejects(importProject(b,id,next,digest),/模拟提交失败/);
  b.tx=tx;
  assert.equal(text(join(local,'.env')),'private');
  assert.equal(text(join(local,'a.txt')),'old');
  assert.equal(b.get('runs',r.id),null);
  assert.equal(await localFingerprint(b,id),before);
});

test('工作站创建的项目可完整重建员工档案与项目资料',async t=>{
  const {a,b,dir}=fixture(t);
  const studio=createStudio(a,{availability:()=>({codex:true})});
  const project=studio.action({action:'project.create',name:'真实结构',pm:{name:'制作人',role:'管理',engine:'codex'}});
  const {digest}=await exportProject(a,project.id,dir);
  await importProject(b,project.id,dir,digest);
  assert.equal(await localFingerprint(b,project.id),digest);
  assert.equal(text(join(b.projectDir(project.id),'Management','PROJECT.md')).includes('制作人'),true);
});


test('接管项目保留历史交付及每次验收的文件内容',async t=>{
  const {a,b,id,game,run,dir}=fixture(t);
  const task=a.add('tasks',{projectId:id,title:'交付',status:'completed'});
  for(const version of ['v1','v2']){
    const r=run();
    a.before(r);
    writeFileSync(join(game,'release.txt'),version);
    const artifact=a.collect(r).find(item=>item.name==='release.txt');
    a.adopt(artifact.id);
    a.recordDelivery(task.id,{artifactIds:[artifact.id]});
  }
  const {digest}=await exportProject(a,id,dir);
  await importProject(b,id,dir,digest);
  const history=b.get('tasks',task.id).deliveries;
  assert.deepEqual(history.map(d=>text(b.file(d.artifactIds[0]))),['v1','v2']);
});

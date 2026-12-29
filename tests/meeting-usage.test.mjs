import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { measureMeeting, topicUsageHistory, usageCsv } from '../meeting-usage.mjs';

const start=Date.parse('2026-12-18T02:20:00Z');
const time=seconds=>new Date(start+1000*seconds).toISOString();
const row=(s,type,payload)=>({timestamp:time(s),type,payload});
const event=(s,type,turn_id)=>row(s,'event_msg',{type,turn_id});
const user=(s,text)=>row(s,'response_item',{type:'message',role:'user',content:[{type:'input_text',text}]});
const usage={input_tokens:100,cached_input_tokens:70,output_tokens:20,reasoning_output_tokens:3,total_tokens:120};
function response(s,thread_id,turn_id,response_id,values=usage) {
  return row(s,'token_usage_record',{thread_id,turn_id,response_id,model:'example-model',
    usage:{...values,command:'never-expose-command'},turn_token_usage:values,thread_token_usage:{total_tokens:999999}});
}
function data() {
  return {
    project:{id:'project',name:'测试'},
    room:{id:'a',projectId:'project',runIds:['first'],status:'completed',threads:{worker:'main'}},
    workers:[{id:'worker',projectId:'project',name:'员工',employeeNo:'0001',workspace:join(tmpdir(),'mock-worker')}],
    runs:[{id:'first',projectId:'project',roomId:'a',workerId:'worker',kind:'room-work',engine:'codex',status:'completed',
      startedAt:time(0),endedAt:time(9),prompt:'private-brief-A',displayPrompt:'never-expose-command'}],
    now:start+60000
  };
}
async function logs(t) {
  const input=data();
  const dir=input.sessionsDir=await mkdtemp(join(tmpdir(),'meeting-jsonl-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const day=join(dir,'2026','12','18');
  await mkdir(day,{recursive:true});
  const cwd=join(input.workers[0].workspace,'Workspace');
  async function session(id,s,records,meta={}) {
    const file=join(day,'rollout-2026-12-18T10-20-'+String(s).padStart(2,'0')+'-'+id+'.jsonl');
    const head=row(s,'session_meta',{id,cwd,timestamp:time(s),...meta});
    await writeFile(file,[head,...records].map(x=>typeof x==='string'?x:JSON.stringify(x)).join('\n'));
  }
  return {input,session};
}
const csvRows=report=>usageCsv(report).trim().split('\r\n').map(line=>line.slice(1,-1).split('","'));

test('话题对话按独立讨论目录和原生线程归属，分支不重复统计相同文本的历史或其他话题响应',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  Object.assign(first,{projectChat:true,codexThreadId:'main',prompt:'$test',displayPrompt:'$test'});
  Object.assign(input.room,{mode:'topic',status:'idle',runIds:[],threads:{}});
  const branch={...input.room,id:'branch',runIds:['first','second']};
  input.runs.push({...first,roomId:'branch',id:'second',codexThreadId:'fork'});
  input.discussionRoot=join(tmpdir(),'mock-discussion');
  const cwd=join(input.discussionRoot,'project','worker');
  const records=(id,second)=>[event(second,'task_started',id),user(second+1,'本轮用户发给你的消息\n＄test'),
    response(second+2,id,id,'response-'+id),event(second+3,'task_complete',id)];
  const inherited=records('main',1);
  await session('main',0,inherited,{cwd});
  await session('fork',4,[...inherited,...records('fork',5)],{cwd,forked_from_id:'main'});
  await session('unrelated',0,records('unrelated',1),{cwd});
  const main=await measureMeeting(input);
  const child=await measureMeeting({...input,room:branch});
  assert.deepEqual(main.runs.map(r=>r.id),['first']);
  assert.deepEqual(child.runs.map(r=>r.id),['second']);
  assert.equal(main.totals.usage.total_tokens,120);
  assert.equal(child.totals.usage.total_tokens,120);
  assert.equal(child.totals.newForks,1);
  assert.equal(child.audit.inherited,1);
  assert.deepEqual(main.warnings,[]);
  assert.deepEqual(child.warnings,[]);
  assert.doesNotMatch(JSON.stringify(child)+usageCsv(child),/\$test|＄test|mock-discussion/);
});

test('跨天续接分离前的会话，只查原会话文件中当前话题新发起的回合',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  Object.assign(input.room,{mode:'topic',status:'idle',runIds:['old','first']});
  const day=86400;
  Object.assign(first,{codexThreadId:'main',displayPrompt:first.prompt,startedAt:time(day),endedAt:time(day+9)});
  input.now=start+day*1000+60000;
  input.threadStarts=new Map([['main',time(0)]]);
  const records=(id,s)=>[event(s,'task_started',id),user(s+1,first.prompt),
    response(s+2,'main',id,'response-'+id),event(s+3,'task_complete',id)];
  await session('main',0,[...records('old',1),...records('current',day+1)]);
  const report=await measureMeeting(input);
  assert.equal(report.totals.usage.total_tokens,120);
  assert.deepEqual(report.runs[0].turnIds,['current']);
  assert.deepEqual(report.warnings,[]);
});

test('只读回合按实际共享、个人和探索工作区计量，旧讨论目录不重复计费',async t=>{
  for(const scope of ['shared','personal','exploration']) {
    const {input,session}=await logs(t);
    const [first]=input.runs;
    const exploration=scope==='exploration';
    Object.assign(input.room,{mode:'topic',status:'idle',exploration});
    input.project.workspace=join(tmpdir(),'mock-project');
    input.discussionRoot=join(tmpdir(),'mock-discussion');
    input.explorationRoot=join(tmpdir(),'mock-explorations');
    Object.assign(first,{topicRun:true,projectChat:true,shared:false,readWorkspace:scope,codexThreadId:'native',
      displayPrompt:first.prompt,exploration,...(exploration?{sandboxId:'a'}:{})});
    const records=id=>[event(3,'task_started',id),user(4,first.prompt),response(5,'native',id,id),event(6,'task_complete',id)];
    const paths={
      shared:join(input.project.workspace,'Shared','Workspace'),
      personal:join(input.workers[0].workspace,'Workspace'),
      exploration:join(input.explorationRoot,'project','a','Workspace'),
      discussion:join(input.discussionRoot,'project','worker')
    };
    let n=0;
    for(const [key,cwd] of Object.entries(paths)) await session('native',n++,records(key),{cwd});
    const report=await measureMeeting(input);
    assert.equal(report.totals.usage.total_tokens,120);
    assert.equal(report.runs[0].step,'只读');
    assert.deepEqual(report.runs[0].turnIds,[scope]);
    assert.deepEqual(report.warnings,[]);
  }
});

test('同一 Codex 线程从旧讨论目录切换到共享只读再恢复写入，逐回合计量缓存',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  Object.assign(input.room,{mode:'topic',status:'idle'});
  Object.assign(first,{topicRun:true,projectChat:true,shared:false,codexThreadId:'native',displayPrompt:first.prompt});
  input.project.workspace=join(tmpdir(),'mock-project');
  input.discussionRoot=join(tmpdir(),'mock-discussion');
  input.runs.push({...first,id:'locked',readWorkspace:'shared',startedAt:time(10),endedAt:time(19)},
    {...first,id:'unlocked',projectChat:false,shared:true,startedAt:time(20),endedAt:time(29)});
  const records=input.runs.flatMap(({id},i)=>[event(10*i+1,'task_started',id),user(10*i+2,first.prompt),
    response(10*i+3,'native',id,id),event(10*i+4,'task_complete',id)]);
  await session('native',0,records,{cwd:join(input.discussionRoot,'project','worker')});
  const report=await measureMeeting(input);
  assert.equal(report.totals.threads,1);
  assert.equal(report.totals.usage.total_tokens,360);
  assert.equal(report.totals.usage.cached_input_tokens,210);
  assert.deepEqual(report.runs.map(r=>r.turnIds),[['first'],['locked'],['unlocked']]);
  assert.deepEqual(report.warnings,[]);
});

test('共享工程从隔离副本切到只读再恢复写入，只认可此线程和员工实际使用过的副本',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  Object.assign(input.room,{mode:'topic',status:'idle'});
  Object.assign(first,{topicRun:true,projectChat:false,shared:true,isolated:true,codexThreadId:'native',displayPrompt:first.prompt});
  input.project.workspace=join(tmpdir(),'mock-project');
  input.runs.push({...first,id:'locked',projectChat:true,readWorkspace:'shared',isolated:false,shared:false,
    startedAt:time(10),endedAt:time(19)},{...first,id:'next',startedAt:time(20),endedAt:time(29)});
  const records=(key)=>input.runs.flatMap(({id},i)=>[event(10*i+1,'task_started',id),user(10*i+2,first.prompt),
    response(10*i+3,'native',id,key+id),event(10*i+4,'task_complete',id)]);
  await session('native',0,records('own'),{cwd:join(input.project.workspace,'Shared','Run-first')});
  await session('native',1,records('other'),{cwd:join(input.project.workspace,'Shared','Run-other')});
  const report=await measureMeeting(input);
  assert.equal(report.totals.usage.total_tokens,360);
  assert.deepEqual(report.runs.map(r=>r.turnIds),[['first'],['locked'],['next']]);
  assert.deepEqual(report.warnings,[]);
});

test('拆分只继承原线程已用过的工作目录，拒绝其他项目、员工、线程及未来回合的路径',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  Object.assign(input.room,{mode:'topic',status:'idle',exploration:true});
  Object.assign(first,{topicRun:true,projectChat:true,shared:false,readWorkspace:'exploration',codexThreadId:'native',
    displayPrompt:first.prompt,exploration:true,sandboxId:'a',startedAt:time(10),endedAt:time(19)});
  input.project.workspace=join(tmpdir(),'mock-project');
  input.explorationRoot=join(tmpdir(),'mock-explorations');
  input.workers.push({...input.workers[0],id:'other'});
  const origin={id:'original',topicRun:true,projectId:'project',workerId:'worker',roomId:'parent',engine:'codex',
    startedAt:time(0),endedAt:time(9),shared:true,codexThreadId:'native'};
  const records=(s,id)=>[event(s,'task_started',id),user(s+1,first.prompt),
    response(s+2,'native',id,id),event(s+3,'task_complete',id)];
  await session('native',0,[...records(1,'original'),...records(11,'current')],{cwd:join(input.project.workspace,'Shared','Workspace')});
  const read=prior=>measureMeeting({...input,...topicUsageHistory(input,[prior,first])});
  for(const invalid of [{projectId:'foreign'},{workerId:'other'},{codexThreadId:'fork'},{startedAt:time(25)}])
    assert.equal((await read({...origin,...invalid})).totals.usage.total_tokens,null);
  const report=await read(origin);
  assert.deepEqual(report.runs.map(r=>r.id),['first']);
  assert.deepEqual(report.runs[0].turnIds,['current']);
  assert.equal(report.totals.usage.total_tokens,120);
  assert.deepEqual(report.warnings,[]);
});

test('探索执行按房间专属目录和线程计量，排除工位目录及其他探索目录，拒绝错配的目录标记',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  Object.assign(input.room,{mode:'topic',status:'idle',exploration:true});
  Object.assign(first,{codexThreadId:'trial',displayPrompt:first.prompt,sandboxId:'a',exploration:true});
  input.explorationRoot=join(tmpdir(),'mock-explorations');
  const records=id=>[event(3,'task_started',id),user(4,first.prompt),response(5,'trial',id,id),event(6,'task_complete',id)];
  await session('trial',0,records('other'),{cwd:join(input.explorationRoot,'project','b','Workspace')});
  await session('trial',1,records('worker'));
  await session('trial',2,records('current'),{cwd:join(input.explorationRoot,'project','a','Workspace')});
  const report=await measureMeeting(input);
  assert.equal(report.totals.usage.total_tokens,120);
  assert.deepEqual(report.runs[0].turnIds,['current']);
  assert.deepEqual(report.warnings,[]);
  first.sandboxId='b';
  assert.equal((await measureMeeting(input)).totals.usage.total_tokens,null);
});

test('工程执行按原 Shared/Workspace 目录和会议线程统计，忽略同一员工个人工位的日志',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  input.project.workspace=join(tmpdir(),'sample-game');
  first.shared=true;
  input.room.threads['shared:worker']='game';
  const records=id=>[event(1,'task_started','turn'),user(2,first.prompt),response(3,id,'turn',id),event(4,'task_complete','turn')];
  await session('main',0,records('main'));
  await session('game',0,records('game'),{cwd:join(input.project.workspace,'Shared','Workspace')});
  const report=await measureMeeting(input);
  assert.deepEqual(report.runs[0].threadIds,['game']);
  assert.equal(report.totals.usage.total_tokens,120);
});

test('隔离副本续接原会话时按项目和线程统计，排除并行员工的副本',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  input.project.workspace=join(tmpdir(),'sample-game');
  Object.assign(first,{shared:true,isolated:true,codexThreadId:'game'});
  for(const id of ['game','other']) {
    await session(id,0,[event(1,'task_started','turn'),user(2,first.prompt),response(3,id,'turn',id),event(4,'task_complete','turn')],
      {cwd:join(input.project.workspace,'Shared','Run-'+id)});
  }
  const report=await measureMeeting(input);
  assert.deepEqual(report.runs[0].threadIds,['game']);
  assert.equal(report.totals.usage.total_tokens,120);
});

test('parallel requests isolate meetings, project scope, deduplication and private log content',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  input.workers.push({...input.workers[0],projectId:'foreign',name:'private-worker'});
  input.runs.push({...first,id:'other',roomId:'b',prompt:'private-brief-B'},
    {...first,id:'other-project',projectId:'foreign',engine:'deepseek',modelUsage:usage});
  const other={...input,room:{...input.room,id:'b',runIds:['other'],threads:{worker:'other'}}};
  const record=response(3,'main','turn-a','response-1');
  await session('main',0,[event(1,'task_started','turn-a'),user(2,'<environment_context>do-not-count'),
    user(2,first.prompt),user(2,'<skill>private-skills'),record,record,event(4,'task_complete','turn-a')]);
  await session('other',1,[event(2,'task_started','turn-b'),user(2,'private-brief-B'),
    response(3,'other','turn-b','response-2'),event(4,'task_complete','turn-b')]);
  await session('foreign',1,[event(2,'task_started','foreign'),user(2,first.prompt),
    response(3,'foreign','foreign','unexpected')],{cwd:join(tmpdir(),'unrelated')});
  const before=structuredClone(input);
  const [a,b,a2]=await Promise.all([measureMeeting(input),measureMeeting(other),measureMeeting(input)]);
  assert.deepEqual(a,a2);
  assert.deepEqual(input,before);
  assert.deepEqual(a.runs.map(r=>r.id),['first']);
  assert.deepEqual(b.runs.map(r=>r.id),['other']);
  assert.deepEqual(a.runs[0].threadIds,['main']);
  assert.deepEqual(b.runs[0].threadIds,['other']);
  assert.equal(a.audit.duplicates,1);
  assert.equal(b.audit.duplicates,0);
  assert.equal(a.audit.sessionFiles,1);
  assert.equal(b.audit.sessionFiles,1);
  assert.equal(a.audit.verifiedTurns,1);
  assert.equal(a.totals.usage.total_tokens,120);
  assert.equal(a.totals.usage.uncached_plus_output_tokens,50);
  assert.equal(a.totals.promptChars,first.prompt.length);
  assert.equal(a.totals.skillChars,'<skill>private-skills'.length);
  const output=JSON.stringify(a)+usageCsv(a);
  assert.doesNotMatch(output,/private-|never-expose-command|meeting-jsonl-|mock-worker/);
  await assert.rejects(measureMeeting({...input,project:{id:'foreign'}}),/归属/);
});

test('forks count new responses only, skip child threads and survive an incomplete last line',async t=>{
  const {input,session}=await logs(t);
  const [first]=input.runs;
  input.runs.push({...first,id:'retry',startedAt:time(10),endedAt:time(19),attempt:2,prompt:'next'});
  input.room.runIds.push('retry');
  input.room.threads.worker='fork';
  const history=[event(1,'task_started','t1'),user(2,first.prompt),response(3,'main','t1','old'),event(4,'task_complete','t1')];
  await session('main',0,history);
  await session('fork',10,[...history,event(11,'task_started','t2'),user(12,'next'),
    response(13,'fork','t2','current'),event(14,'task_complete','t2'),'{incomplete'],{forked_from_id:'main'});
  await session('child',10,[event(11,'task_started','t3'),user(12,'next'),response(13,'child','t3','ignored')],
    {source:{subagent:{}}});
  const report=await measureMeeting(input);
  assert.equal(report.totals.responses,2);
  assert.equal(report.totals.usage.total_tokens,240);
  assert.equal(report.totals.turns,2);
  assert.equal(report.totals.newForks,1);
  assert.deepEqual(report.runs[1].forkedFrom,['main']);
  assert.equal(report.audit.childThreads,1);
  assert.equal(report.audit.inherited,1);
  assert.equal(report.audit.verifiedTurns,2);
  assert.match(report.warnings.join(' '),/不完整/);
});

test('missing logs and uncovered engines leave usage blank instead of presenting zero usage',async t=>{
  const {input}=await logs(t);
  input.sessionsDir=join(input.sessionsDir,'missing');
  input.runs.push({...input.runs[0],id:'unmeasured',engine:'gemini'});
  input.room.runIds.push('unmeasured');
  const report=await measureMeeting(input);
  assert.equal(report.totals.responses,0);
  assert.match(report.warnings.join(' '),/无法读取会话目录/);
  assert.ok(report.runs.every(r=>r.responses===0 && r.warnings.length));
  const [header,...rows]=csvRows(report);
  assert.equal(header.length,35);
  assert.equal(header[26],'本地结束时间(上海)');
  assert.deepEqual(header.slice(27),['用量来源','主工位Token','子智能体数','子响应数','其中子智能体Token','子会话ID','其中Gemini压缩Token','核对提示']);
  assert.equal(report.totals.usage.total_tokens,null);
  for(const cells of rows) {
    assert.equal(cells.length,header.length);
    assert.ok(cells.slice(7,21).every(value=>value===''));
    assert.ok(cells.slice(28,34).every(value=>value===''));
  }
});

test('non-Codex usage preserves unknown caches, reasoning and aggregate response counts',async()=>{
  const input=data();
  input.workers[0].name='=1+2';
  const [first]=input.runs;
  first.engine='deepseek';
  first.modelUsage={model:'deepseek-model',...usage,cached_input_tokens:0};
  input.runs.push({...first,id:'aggregate',engine:'gemini',modelUsage:{input_tokens:9,output_tokens:4,model:'gemini-model'}});
  input.room.runIds.push('aggregate');
  const report=await measureMeeting(input);
  const [one,two]=report.runs;
  assert.equal(one.responses,1);
  assert.equal(one.usage.uncached_input_tokens,100);
  assert.equal(two.responses,1);
  assert.equal(two.responseCountUnknown,true);
  assert.equal(two.cacheUnknown,true);
  assert.equal(two.usage.reasoning_output_tokens,null);
  assert.equal(two.usage.cached_input_tokens,null);
  assert.equal(report.totals.responseCountUnknown,true);
  assert.equal(report.totals.cacheUnknown,true);
  assert.equal(report.totals.usage.total_tokens,133);
  assert.equal(report.totals.usage.uncached_plus_output_tokens,null);
  const [,deepseek,gemini,total]=csvRows(report);
  assert.equal(deepseek[1],"'=1+2");
  assert.equal(deepseek[7],'1');
  assert.equal(deepseek[9],'0');
  for(const row of [gemini,total]) for(const i of [7,9,10,12,14,15,16,17,18]) assert.equal(row[i],'');
  assert.equal(gemini[13],'13');
  assert.equal(total[13],'133');
});

test('running snapshots exclude later events and mark missing turn verification',async t=>{
  const {input,session}=await logs(t);
  const [run]=input.runs;
  run.status='running';
  run.endedAt=null;
  input.now=start+4000;
  const record=response(3,'main','turn','r1');
  delete record.payload.turn_token_usage;
  await session('main',0,[event(1,'task_started','turn'),user(2,run.prompt),record,
    response(6,'main','turn','r2'),event(7,'task_complete','turn')]);
  const report=await measureMeeting(input);
  assert.equal(report.inProgress,true);
  assert.equal(report.totals.responses,1);
  assert.equal(report.audit.verifiedTurns,0);
  assert.match(report.warnings.join(' '),/缺少累计值/);
});

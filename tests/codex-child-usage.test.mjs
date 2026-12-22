import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { childUsageCsv, measureMeeting, usageCsv } from '../meeting-usage.mjs';
import { analyzeUsage, usageMarkdown } from '../usage-report.mjs';

const start=Date.parse('2026-12-21T02:00:00Z');
const time=s=>new Date(start+s*1000).toISOString();
const row=(s,type,payload)=>({timestamp:time(s),type,payload});
const event=(s,type,turn_id)=>row(s,'event_msg',{type,turn_id});
const usage={input_tokens:10,cached_input_tokens:6,output_tokens:3,reasoning_output_tokens:1,total_tokens:13};
function response(s,thread_id,turn_id,response_id,root_turn_id='root-1',extra={}) {
  return row(s,'token_usage_record',{thread_id,turn_id,response_id,root_turn_id,session_id:'main',
    model:thread_id==='main'?'main-model':'child-model',usage,turn_token_usage:usage,
    thread_token_usage:{total_tokens:999999},...extra});
}
function main(s,n) {
  const id='root-'+n;
  return [event(s,'task_started',id),
    row(s,'response_item',{type:'message',role:'user',content:[{type:'input_text',text:'private-brief-'+n}]}),
    event(s+1,'collab_agent_spawn_begin',id),response(s+2,'main',id,'main-'+n,id),event(s+7,'task_complete',id)];
}

async function fixture(t,count=1) {
  const sessionsDir=await mkdtemp(join(tmpdir(),'studio-children-'));
  t.after(()=>rm(sessionsDir,{recursive:true,force:true}));
  const day=join(sessionsDir,'2026','12','21');
  await mkdir(day,{recursive:true});
  const runs=Array.from({length:count},(_,i)=>({id:'run-'+i,projectId:'p',roomId:'r',workerId:'w',
    kind:'room-work',engine:'codex',status:'completed',startedAt:time(10*i),endedAt:time(10*i+9),prompt:'private-brief-'+(i+1)}));
  const input={project:{id:'p'},workers:[{id:'w',name:'工位',projectId:'p',workspace:sessionsDir}],runs,
    room:{id:'r',projectId:'p',status:'completed',runIds:runs.map(r=>r.id),threads:{w:'main'}},sessionsDir,now:start+30000};
  async function log(id,records,meta={}) {
    const head=row(0,'session_meta',{id,cwd:join(sessionsDir,'Workspace'),timestamp:time(0),...meta});
    await writeFile(join(day,'rollout-2026-12-21T10-00-00-'+id+'.jsonl'),
      [head,...records].map(e=>typeof e==='string'?e:JSON.stringify(e)).join('\n'));
  }
  await log('main',runs.flatMap((_,i)=>main(i*10+1,i+1)));
  return {log,input};
}

test('多级子线程按主回合归属，复用的子线程逐笔分摊，不重复计入继承记录或重放响应',async t=>{
  const {log,input}=await fixture(t,2);
  const one=response(4,'parent','a','a1');
  await log('parent',[...main(1,1),one,one,response(6,'parent','b','b1'),
    response(14,'parent','c','c1','root-2')],{session_id:'main',parent_thread_id:'main',agent_path:'/root/design'});
  // The nested log sorts first and only has the source form of the parent ID.
  await log('grandchild',[response(5,'grandchild','d','d1')],{session_id:'main',
    source:{subagent:{thread_spawn:{parent_thread_id:'parent',agent_path:'/root/design/check'}}}});
  const result=await measureMeeting(input);
  const {runs:[first,second],totals,audit}=result;
  assert.equal(audit.childThreads,2);
  assert.equal(audit.matchedChildThreads,2);
  assert.equal(audit.childTurns,4);
  assert.equal(audit.verifiedChildTurns,4);
  assert.equal(audit.childResponses,4);
  assert.equal(audit.duplicates,1);
  assert.equal(audit.inherited,1);
  assert.equal(totals.responses,6);
  assert.equal(totals.usage.total_tokens,78);
  assert.equal(totals.primaryUsage.total_tokens,26);
  assert.equal(totals.childUsage.total_tokens,52);
  assert.equal(totals.childThreads,2);
  assert.equal(first.usage.total_tokens,52);
  assert.equal(second.usage.total_tokens,26);
  assert.equal(first.byModel.find(r=>r.model==='child-model').usage.total_tokens,39);
  assert.equal(first.byModel.find(r=>r.model==='main-model').usage.total_tokens,13);
  assert.equal(first.children.length,2);
  const child=first.children.find(c=>c.threadId==='parent');
  assert.deepEqual(child.turnIds,['a','b']);
  assert.equal(child.usage.total_tokens,26);
  assert.equal(child.usage.uncached_plus_output_tokens,14);
  assert.equal(child.model,'child-model');
  assert.equal(first.children.find(c=>c.threadId==='grandchild').parentThreadId,'parent');
  assert.equal(second.children[0].rootTurnId,'root-2');
  assert.doesNotMatch(JSON.stringify(result),/private-|studio-children-|999999/);
  assert.doesNotMatch(result.warnings.join(' '),/派生|子线程/);
});

test('隔离其他主回合、缺少归属的响应和循环关系，不靠目录及时间重合推算',async t=>{
  const {log,input}=await fixture(t);
  const own=id=>response(4,id,'a','r-'+id);
  await log('unrelated',[own('unrelated')],{parent_thread_id:'another-main'});
  await log('a',[own('a')],{parent_thread_id:'b'});
  await log('b',[own('b')],{parent_thread_id:'a'});
  await log('unlinked',[own('unlinked')],{source:{subagent:{}},forked_from_id:'main'});
  await log('different-root',[response(4,'different-root','a','r1','another-turn'),
    response(5,'different-root','a','r2',null)],{parent_thread_id:'main'});
  await log('conflict',[own('conflict')],{parent_thread_id:'main',session_id:'different'});
  const result=await measureMeeting(input);
  assert.equal(result.audit.matchedChildThreads,0);
  assert.equal(result.totals.usage.total_tokens,13);
  assert.match(result.warnings.join(' '),/未找到可归属的子线程用量/);
  assert.doesNotMatch(JSON.stringify(result),/another-main|another-turn|unlinked|different-root/);
});

test('校验子回合累计、全局响应去重、快照时间和不完整日志',async t=>{
  const {log,input}=await fixture(t);
  await log('child',[response(4,'child','x','main-1'),
    response(4,'child','x','invalid','root-1',{usage:{...usage,total_tokens:1}}),
    response(5,'child','x','valid','root-1',{turn_token_usage:null}),
    response(5,'child','x','other','root-1',{session_id:'foreign'}),
    response(35,'child','y','future'),'{incomplete'],{parent_thread_id:'main',agent_path:'private-name'});
  const result=await measureMeeting(input);
  assert.equal(result.audit.duplicates,1);
  assert.equal(result.audit.childResponses,1);
  assert.equal(result.audit.verifiedChildTurns,0);
  assert.equal(result.totals.usage.total_tokens,26);
  assert.match(result.warnings.join(' '),/子线程逐笔用量/);
  assert.match(result.warnings.join(' '),/不完整/);
  assert.doesNotMatch(JSON.stringify(result),/private-name/);
});

test('按子响应的实际模型归组，仅用回合累计校验，保留已明确归属的延迟响应',async t=>{
  const {log,input}=await fixture(t);
  const cumulative=Object.fromEntries(Object.entries(usage).map(([k,v])=>[k,v*2]));
  await log('child',[response(4,'child','a','a1'),
    response(11,'child','a','a2','root-1',{model:'later-model',turn_token_usage:cumulative})],
    {parent_thread_id:'main'});
  const result=await measureMeeting(input);
  const [step]=result.runs;
  assert.equal(result.audit.verifiedChildTurns,1);
  assert.equal(step.childResponses,2);
  assert.equal(step.children[0].usage.total_tokens,26);
  assert.equal(step.byModel.find(m=>m.model==='later-model').usage.total_tokens,13);
  assert.equal(step.usage.total_tokens,39);
  assert.match(step.warnings.join(' '),/子线程有响应晚于/);
});

test('模型、来源、会议 CSV、子表和 Markdown 对账，跨步骤复用同一线程只计一个子智能体',async t=>{
  const {log,input}=await fixture(t,2);
  await log('child',[response(4,'child','a','r1'),response(6,'child','b','r2'),
    response(14,'child','c','r3','root-2')],{parent_thread_id:'main',agent_path:'/root/design'});
  const raw=await measureMeeting(input),report=analyzeUsage(raw);
  assert.equal(raw.totals.childThreads,1);
  assert.equal(report.totals.total,65);
  assert.equal(report.totals.responses,5);
  const breakdown=rows=>rows.map(r=>[r.name,r.responses,r.total]);
  assert.deepEqual(breakdown(report.models),[['child-model',3,39],['main-model',2,26]]);
  assert.deepEqual(breakdown(report.sources),[['Codex 子智能体',3,39],['Codex 主工位',2,26]]);
  for(const rows of [report.models,report.sources,report.steps,report.workers]) {
    for(const key of ['input','cached','output','reasoning','total','net','responses'])
      assert.equal(rows.reduce((sum,r)=>sum+r[key],0),report.totals[key]);
  }
  assert.deepEqual(report.children.map(c=>[c.index,c.turns,c.total]),[[1,2,26],[2,1,13]]);

  function csvRows(csv) {
    const [header,...rows]=csv.trim().split('\r\n').map(line=>line.slice(1,-1).split('","'));
    return rows.map(row=>{
      assert.equal(row.length,header.length);
      return Object.fromEntries(header.map((key,i)=>[key,row[i]]));
    });
  }
  const csv=usageCsv(raw),sub=childUsageCsv(raw),md=usageMarkdown(report);
  assert.deepEqual(csvRows(csv).map(r=>[r.序号,r.总token,r.主工位Token,r.子智能体数,r.子响应数,r.其中子智能体Token]),[
    ['1','39','13','1','2','26'],['2','26','13','1','1','13'],['合计','65','26','1','3','39']
  ]);
  const children=csvRows(sub);
  assert.deepEqual(children.map(r=>[r.所属步骤,r.子会话ID,r.根回合ID,r.子回合ID,r.实际模型,r.总Token]),[
    ['1','child','root-1','a / b','child-model','26'],['2','child','root-2','c','child-model','13']
  ]);
  assert.equal(children.reduce((sum,r)=>sum+Number(r.总Token),0),raw.totals.childUsage.total_tokens);
  assert.match(md,/1 个子智能体的 3 次响应，共 39 Token/);
  assert.ok(md.includes('| Codex 子智能体 | 2 / 2 | 3 | 39 |'));
  assert.ok(md.includes('| main-model | 2 / 2 | 2 | 26 |'));
  assert.ok(md.includes('| 1 | 工位 | design | child-model | 2 | 2 | 20 | 12 | 6 | 26 | 14 |'));
  assert.ok(md.includes('| 2 | 工位 | design | child-model | 1 | 1 | 10 | 6 | 3 | 13 | 7 |'));
  assert.doesNotMatch(csv+sub+md,/private-|studio-children-|999999/);
});

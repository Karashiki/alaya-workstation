import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createUsageReader} from '../server.mjs';
import {measureMeeting} from '../meeting-usage.mjs';

function records(status='review') {
  const room={id:'m',projectId:'p',title:'复核 | <演示>',revision:1,mode:'collaboration',status,runIds:['a','b','c']};
  const run={roomId:'m',projectId:'p',engine:'deepseek',status:'completed',workerId:'x',
    startedAt:'2026-12-18T01:00:00Z',endedAt:'2026-12-18T01:02:01Z',prompt:'不应出现在报告中'};
  const modelUsage={model:'sample',input_tokens:90,output_tokens:10,total_tokens:100,cached_input_tokens:70};
  const data={
    meetings:[room],projects:[{id:'p',name:'本地'}],
    workers:[{id:'x',projectId:'p',name:'张|一'},{id:'y',projectId:'p',name:'员工 B'}],
    runs:[
      {...run,id:'b',kind:'room-review',modelUsage:{...modelUsage,input_tokens:290,total_tokens:300},workerId:'y',attempt:2},
      {...run,id:'c',kind:'room-work',modelUsage},
      {...run,id:'a',kind:'room-coordinate',status:'failed',modelUsage},
      {...run,id:'foreign',projectId:'other',modelUsage},
      {...run,id:'unrelated',roomId:'other',modelUsage}
    ]
  };
  const store={rows:table=>structuredClone(data[table]),get:(table,id)=>structuredClone(data[table].find(v=>v.id===id))};
  return {room,data,store};
}

test('delivered previews and accepted meetings use the same numbers in the dialog, Markdown and CSV',async()=>{
  for(const status of ['review','completed']) {
    const {store}=records(status);
    const result=await createUsageReader(store)('m');
    const {report:r,markdown,csv}=result;
    assert.equal(r.totals.total,500);
    assert.equal(r.totals.net,290);
    assert.equal(r.totals.cached,210);
    assert.equal(r.totals.hitRate,'44.7%');
    assert.equal(r.totals.reasoning,null);
    assert.equal(r.duration,'2 分 1 秒');
    assert.equal(r.workers[0].name,'员工 B');
    assert.equal(r.workers[0].share,'60.0%');
    assert.equal(r.phases.length,3);
    assert.equal(r.models.length,1);
    assert.equal(r.steps[0].status,'失败');
    assert.equal(r.retries,1);
    assert.equal(r.partial,false);
    assert.match(markdown,/500 \| 470 \| 210 \| 44.7% \| 260 \| 30 \| — \| 290/);
    assert.match(markdown,/张\\\|一/);
    assert.match(csv,/"合计".*"500","290"/);
    assert.doesNotMatch(JSON.stringify(result),/不应出现在报告中|<script>/);
    assert.doesNotMatch(markdown,/<演示>/);
  }
});

test('missing usage, unavailable caches and unavailable response counts are not treated as zero',async()=>{
  const {store,data}=records();
  delete data.runs[0].modelUsage;
  data.runs[1].modelUsage={...data.runs[1].modelUsage};
  delete data.runs[1].modelUsage.cached_input_tokens;
  data.runs[1].engine='gemini';
  const read=createUsageReader(store);
  const {report:r}=await read('m');
  assert.equal(r.partial,true);
  assert.equal(r.coverage,'2 / 3');
  assert.equal(r.totals.total,200);
  assert.ok(r.summary.some(x=>x.includes('仅 1 次执行提供缓存明细')));
  assert.equal(r.totals.net,null);
  assert.equal(r.totals.responses,null);
  assert.equal(r.steps[1].total,null);
  assert.equal(r.workers[1].share,'—');
  for(const row of data.runs) delete row.modelUsage;
  const {report:empty}=await read('m');
  assert.equal(empty.coverage,'0 / 3');
  assert.equal(empty.totals.total,null);
  assert.equal(empty.totals.hitRate,'—');
  assert.ok(empty.warnings.length);
});

test('report requests are read-only, isolated by meeting and not allowed until delivery',async()=>{
  const {room,store}=records('working');
  let scans=0;
  const read=createUsageReader(store,async args=>{scans++;return measureMeeting(args);});
  await assert.rejects(read('m'),{status:409});
  await assert.rejects(read('unknown'),{status:404});
  room.mode='legacy';
  await assert.rejects(read('m'),{status:404});
  assert.equal(scans,0);
});

test('topics bill only the runs they launched, including hidden history and retries',async()=>{
  const {store,room,data}=records('idle');
  Object.assign(room,{mode:'topic',activeRunIds:[],runIds:['a']});
  const branch={...room,id:'other',archived:true,runIds:['a','b','c','unrelated']};
  const fresh={...room,id:'fresh',runIds:['a','b','c']};
  data.meetings.push(branch,fresh);
  Object.assign(data.runs[1],{projectChat:true});
  Object.assign(data.runs[4],{projectChat:true,engine:'gemini',contextMode:'fork',geminiThreadId:'gemini-branch'});
  const before=structuredClone(data);
  const read=createUsageReader(store);
  const [main,child,empty]=await Promise.all(['m','other','fresh'].map(read));
  assert.deepEqual(data,before);
  assert.equal(main.report.totals.total,500);
  assert.equal(main.report.retries,1);
  assert.equal(main.report.coverage,'3 / 3');
  assert.equal(main.report.status,'空闲');
  assert.deepEqual(main.report.warnings,[]);
  assert.deepEqual(main.report.phases.map(p=>p.name),['执行','对话']);
  assert.equal(child.report.totals.total,100);
  assert.equal(child.report.steps[0].source,'工位上报');
  assert.equal(child.report.forks,1);
  assert.equal(child.report.status,'已归档');
  assert.deepEqual(child.report.warnings,[]);
  assert.equal(child.report.coverage,'1 / 1');
  assert.match(child.markdown,/话题 ID 为 other/);
  assert.match(child.markdown,/分支继承的历史用量只计入原话题/);
  assert.match(child.csv,/"gemini-branch","","是"/);
  assert.doesNotMatch(child.csv,/"a"|"b"|"c"|会议修订号|foreign/);
  assert.equal(empty.report.coverage,'0 / 0');
  assert.equal(empty.report.totals.total,null);
  assert.deepEqual(empty.report.warnings,[]);
  assert.match(empty.markdown,/本话题还没有发起/);
  assert.doesNotMatch(empty.markdown,/验收|缺失记录|请检查本机/);
});

test('topic reports reject active or stale snapshots and keep linked-thread history out of billed runs',async()=>{
  const {store,room,data}=records('working');
  Object.assign(room,{mode:'topic',activeRunIds:['a']});
  const read=createUsageReader(store,async args=>{
    assert.equal(args.runs.length,3);
    assert.equal(args.threadStarts.get('old'),'2026-12-17T01:00:00Z');
    room.revision++;
    return measureMeeting(args);
  });
  Object.assign(data.runs[0],{codexThreadId:'old'});
  Object.assign(data.runs[4],{codexThreadId:'old',startedAt:'2026-12-17T01:00:00Z'});
  Object.assign(data.runs[3],{codexThreadId:'old',startedAt:'2026-12-16T01:00:00Z'});
  await assert.rejects(read('m'),{status:409});
  room.status='idle';
  await assert.rejects(read('m'),{status:409});
  assert.equal(room.revision,1);
  room.activeRunIds=[];
  await assert.rejects(read('m'),{status:409});
  assert.equal(room.revision,2);
});

test('concurrent readers share the scan, reject stale revisions and release failed requests',async()=>{
  const {store,room}=records();
  const gate=Promise.withResolvers();
  let scans=0;
  const read=createUsageReader(store,async args=>{
    scans++;
    assert.equal(args.runs.length,3);
    await gate.promise;
    return measureMeeting(args);
  });
  const first=read('m'),second=read('m');
  assert.equal(scans,1);
  room.revision++;
  gate.resolve();
  for(const result of await Promise.allSettled([first,second])) assert.equal(result.reason.status,409);
  assert.equal((await read('m')).report.totals.total,500);
  assert.equal(scans,2);
});

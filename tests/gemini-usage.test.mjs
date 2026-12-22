import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { collectGeminiUsage } from '../gemini-usage.mjs';
import { measureMeeting, usageCsv } from '../meeting-usage.mjs';
import { analyzeUsage, usageMarkdown } from '../usage-report.mjs';

const thread='2b912e82-c475-4568-9b82-433d17c35573';
const start=1797824923;
function owner(prompt,from=0,to=10) {
  return {thread,start:(start+from)*1000,end:(start+to)*1000,prompt,records:[],run:{engine:'gemini',warnings:[]}};
}
function uint(value) {
  const bytes=[];
  while(value>=128) {bytes.push(128+(value%128));value=Math.floor(value/128);}
  return Buffer.from([...bytes,value]);
}
function pb(fields) {
  return Buffer.concat(Object.entries(fields).flatMap(([key,val])=>{
    if(typeof val==='number') return [uint(8*key),uint(val)];
    const b=Buffer.from(val);
    return [uint(8*key+2),uint(b.length),b];
  }));
}
const stamp=offset=>pb({1:start+offset,2:1000000});
const counts=(id,extra={})=>pb({1:1535,2:40,3:9,5:200,7:id,9:4,10:5,11:id,...extra});

async function fixture(t) {
  const geminiDir=await mkdtemp(join(tmpdir(),'gemini-usage-'));
  let db=new DatabaseSync(join(geminiDir,thread+'.db'));
  const close=()=>{db?.close();db=null;};
  t.after(async()=>{close();await rm(geminiDir,{recursive:true,force:true});});
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE trajectory_meta(cascade_id TEXT);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB,step_payload BLOB,has_subtrajectory INTEGER);
    CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);`);
  db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(thread);
  const insert=db.prepare('INSERT INTO steps VALUES (?,?,?,?,0)');
  let step=0,gen=0;
  function user(offset,prompt) {
    insert.run(step++,14,pb({1:stamp(offset)}),pb({1:'private context '+prompt}));
  }
  function response(offset,id,{usage=counts(id),reference=usage,checkpoint=false}={}) {
    if(!checkpoint) db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(gen,
      pb({1:pb({4:reference,19:'gemini-4-neon'}),8:'private extra'}));
    const index=gen;
    if(!checkpoint) gen++;
    insert.run(step++,checkpoint?23:15,pb({1:stamp(offset),8:stamp(offset+1),
      9:usage,20:pb(index?{3:index}:{})}),Buffer.from('private answer'));
  }
  async function collect(selected,until=100) {
    const audit={};
    await collectGeminiUsage({selected,geminiDir,now:(start+until)*1000,audit});
    return audit;
  }
  return {user,response,collect,geminiDir,close,db};
}

test('Gemini uses each response once across failed runs, resumes and checkpoints',async t=>{
  const {user,response,collect,geminiDir,close}=await fixture(t);
  const first=owner('private 任务 A'),next=owner('private 任务 B',11,25);
  first.run.status='failed';
  user(1,first.prompt);
  response(2,'private first');
  user(12,next.prompt);
  response(13,'private second');
  response(15,'private summary',{checkpoint:true});
  response(17,'private third');
  response(19,'private third');
  close();
  const audit=await collect([first,next]);
  assert.deepEqual(audit,{geminiResponses:4,geminiCompactions:1,duplicates:1});
  const expected={input_tokens:240,cached_input_tokens:200,cache_write_input_tokens:0,
    output_tokens:9,reasoning_output_tokens:4,total_tokens:249};
  assert.deepEqual(first.records,[{...expected,model:'gemini-4-neon',timestamp:new Date((start+3)*1000+1).toISOString()}]);
  assert.equal(first.run.geminiThreadId,thread);
  assert.deepEqual(next.run.geminiCompactionUsage,{responses:1,...expected});
  assert.equal(next.records.length,3);
  assert.deepEqual(first.run.warnings.concat(next.run.warnings),[]);
  assert.doesNotMatch(JSON.stringify([first.run,first.records,next.run,next.records,audit]),/private/);
  assert.deepEqual(await readdir(geminiDir),[thread+'.db']);
});

test('live WAL snapshots isolate prompts, times and already measured runs',async t=>{
  const {user,response,collect}=await fixture(t);
  const current=owner('target'),previous=owner('earlier',-10,-1),different=owner('absent');
  previous.records.push({total_tokens:77});
  user(-8,previous.prompt);
  response(-7,'old');
  user(-5,current.prompt);
  response(-4,'before');
  user(1,current.prompt);
  response(2,'now');
  response(5,'later');
  user(6,'foreign');
  response(7,'other');
  const audit=await collect([current,previous,different],5);
  assert.equal(audit.geminiResponses,1);
  assert.deepEqual(previous.records,[{total_tokens:77}]);
  assert.equal(current.records.length,1);
  assert.equal(different.records.length,0);
  assert.ok(different.run.warnings.length);
  const repeated=owner(current.prompt);
  assert.equal((await collect([repeated])).geminiResponses,2);
});

test('unlinked, malformed and ambiguous Gemini metadata gives sanitized warnings',async t=>{
  const {user,response,collect,db}=await fixture(t);
  const item=owner('private text');
  user(1,item.prompt);
  response(2,'bad',{usage:Buffer.of(0xff)});
  response(3,'inconsistent',{reference:counts('mismatch')});
  response(4,'invalid split',{usage:counts('bad split',{10:12})});
  response(5,'survived');
  assert.equal((await collect([item])).geminiResponses,1);
  assert.ok(item.run.warnings.length);
  const ambiguous=[owner(item.prompt),owner(item.prompt)];
  assert.equal((await collect(ambiguous)).geminiResponses,0);
  assert.ok(ambiguous.every(x=>x.run.warnings.length));
  db.exec('DELETE FROM trajectory_meta');
  const missing=[owner(item.prompt),{...owner('missing'),thread:'../private-path'}];
  assert.equal((await collect(missing)).geminiResponses,0);
  assert.ok(missing.every(x=>x.run.warnings.length));
  assert.doesNotMatch(JSON.stringify([item,...missing].map(x=>x.run)),/private|gemini-usage-|\.db/);
});

test('a reported run still excludes ambiguous matches, valid steps survive missing generation copies',async t=>{
  const {user,response,collect,db}=await fixture(t);
  const existing=owner('first task'),overlap=owner(existing.prompt),next=owner('second task',11,20);
  existing.records.push({total_tokens:124});
  user(1,existing.prompt);
  response(2,'already counted');
  user(12,next.prompt);
  response(13,'uncached',{usage:pb({1:1535,2:50,3:5,7:'uncached'})});
  db.exec('DROP TABLE gen_metadata');
  assert.equal((await collect([existing,overlap,next])).geminiResponses,1);
  assert.deepEqual(existing.records,[{total_tokens:124}]);
  assert.deepEqual(existing.run.warnings,[]);
  assert.equal(overlap.records.length,0);
  assert.equal(next.records[0].total_tokens,55);
  assert.equal(next.records[0].cached_input_tokens,0);
  assert.equal(next.records[0].reasoning_output_tokens,null);
  assert.equal(next.records[0].model,'');
});

test('meeting reports use the original Gemini run thread after a rotation, with no double count or private log text',async t=>{
  const {user,response,close,geminiDir}=await fixture(t);
  const date=offset=>new Date((start+offset)*1000).toISOString();
  const common={projectId:'p',roomId:'room',workerId:'worker',engine:'gemini',geminiThreadId:thread,
    kind:'room-work',status:'completed',displayPrompt:'private display'};
  const reported={...common,id:'reported',prompt:'private first request',startedAt:date(0),endedAt:date(10),
    modelUsage:{model:'gemini-4-neon',input_tokens:10,cached_input_tokens:3,output_tokens:5,total_tokens:15,
      reasoning_output_tokens:1,diagnostic:'private diagnostic'}};
  const resumed={...common,id:'resumed',prompt:'private resumed request',startedAt:date(11),endedAt:date(20)};
  user(1,reported.prompt);
  response(2,'private already reported');
  user(12,resumed.prompt);
  response(13,'private resumed answer');
  response(16,'private summary',{checkpoint:true});
  close();
  const raw=await measureMeeting({geminiDir,now:(start+25)*1000,
    project:{id:'p',name:'测试'},workers:[{id:'worker',projectId:'p',engine:'gemini',name:'员工'}],
    room:{id:'room',projectId:'p',title:'会议',status:'completed',runIds:['reported','resumed'],
      threads:{worker:'8911fc97-79ca-44af-a7d2-b51631947643'}},runs:[reported,resumed]});
  assert.deepEqual(raw.warnings,[]);
  assert.deepEqual(raw.runs.map(x=>x.usage.total_tokens),[15,498]);
  assert.deepEqual(raw.runs[1].threadIds,[thread]);
  assert.equal(raw.audit.geminiResponses,2);
  assert.equal(raw.audit.geminiCompactions,1);
  assert.equal(raw.totals.geminiCompactionTokens,249);
  const analysis=analyzeUsage(raw),csv=usageCsv(raw),markdown=usageMarkdown(analysis);
  assert.equal(analysis.totals.total,513);
  assert.equal(analysis.totals.net,110);
  assert.equal(analysis.totals.responses,null);
  assert.equal(analysis.sources.find(x=>x.name==='Gemini').total,513);
  assert.match(markdown,/上下文压缩.*249/);
  const [header,first,second,total]=csv.trim().split('\r\n').map(line=>line.slice(1,-1).split('","'));
  const checkpoint=header.findIndex(col=>col.includes('Gemini压缩'));
  assert.deepEqual([first[13],second[13],total[13]],['15','498','513']);
  assert.deepEqual([first[checkpoint],second[checkpoint],total[checkpoint]],['','249','249']);
  assert.doesNotMatch(JSON.stringify({raw,analysis})+csv+markdown,/private|gemini-usage-|\.db/);
});

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../server.mjs';

const collections=['artifacts','messages','meetings','imageNotes'];

async function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-state-view-')));
  const ready={codex:true,gemini:true,deepseek:false};
  const app=createServer({dataDir:join(root,'.studio'),availability:()=>ready,agent:async()=>assert.fail('读取状态不应发起任务')});
  t.after(async()=>{
    await app.close();
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,force:true});
  });
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const endpoint='http://127.0.0.1:'+app.server.address().port+'/api/state';
  async function read({desktop=true,token,tag}={}) {
    const headers={connection:'close'};
    if(desktop) headers['X-Alaya-View']='desktop';
    if(token) headers['X-Alaya-Collections']=token;
    if(tag) headers['If-None-Match']=tag;
    const res=await fetch(endpoint,{headers});
    const text=await res.text();
    assert.ok([200,304].includes(res.status),'状态请求失败 '+res.status);
    return {status:res.status,token:res.headers.get('x-alaya-collections'),tag:res.headers.get('etag'),
      bytes:Buffer.byteLength(text),data:text?JSON.parse(text):null};
  }
  return {read,store:app.store,ready};
}

test('桌面状态隐藏执行提示，保留短标题和最近 400 个事件，兼容原接口和独立 ETag',async t=>{
  const {store,read}=await fixture(t);
  const prompt='历史上下文'.repeat(20000);
  store.tx(()=>{
    store.add('runs',{status:'completed',roomId:'room',prompt,displayPrompt:'会议分工'});
    store.add('runs',{status:'completed',meetingId:'old',prompt});
    store.add('runs',{status:'completed',taskId:'task',prompt});
    store.add('runs',{status:'completed',prompt});
    for(let n=0;n<405;n++) store.add('events',{n});
  });
  const original=await read({desktop:false});
  assert.equal(original.token,null);
  assert.ok(!('reused' in original.data));
  assert.ok(original.data.runs.every(run=>run.prompt===prompt));
  assert.equal((await read({...original,desktop:false})).status,304);
  const desktop=await read({tag:original.tag});
  assert.equal(desktop.status,200);
  assert.ok(desktop.token);
  assert.notEqual(desktop.tag,original.tag);
  assert.deepEqual(desktop.data.reused,[]);
  assert.ok(desktop.data.runs.every(r=>!('prompt' in r)));
  assert.deepEqual(desktop.data.runs.map(r=>r.displayPrompt),['会议分工',undefined,undefined,prompt.slice(0,120)]);
  assert.ok(desktop.bytes<original.bytes/10);
  assert.deepEqual(desktop.data.events.map(e=>e.n),Array.from({length:400},(_,i)=>i+5));
  assert.deepEqual(original.data.events,desktop.data.events);
  const unchanged=await read(desktop);
  assert.equal(unchanged.status,304);
  assert.equal(unchanged.token,desktop.token);
  assert.equal(unchanged.bytes,0);
  const full=await read({...desktop,desktop:false});
  assert.equal(full.status,200);
  assert.deepEqual(full.data,original.data);
});

test('活动轮询跳过未变表的读取和传输，会议审阅人限制及执行进度保持最新',async t=>{
  const {store,read,ready}=await fixture(t);
  const project=store.createProject('测试项目');
  const worker=store.add('workers',{name:'测试员',projectId:project.id,employeeNo:'0001',engine:'codex'});
  const room=store.add('meetings',{projectId:project.id,title:'检查',status:'working',reviewerIds:[worker.id],entries:[{text:'长记录'.repeat(10000)}]});
  const run=store.add('runs',{roomId:room.id,status:'running',prompt:'上下文'.repeat(20000),displayPrompt:'制作'});
  store.add('artifacts',{name:'说明.txt'});
  store.add('messages',{content:'沟通记录'});
  store.add('imageNotes',{tags:['角色']});
  const first=await read();
  assert.match(first.data.workers[0].dismissBlockedReason,/指定审阅人/);
  const rows=t.mock.method(store,'rows');
  const saved=store.patch('runs',run.id,{partialText:'第一步',artifactIds:['asset']});
  saved.artifactIds.push('外部修改');
  store.desktopRuns()[0].artifactIds.push('视图修改');
  const next=await read(first);
  assert.equal(next.status,200);
  assert.equal(next.token,first.token);
  assert.notEqual(next.tag,first.tag);
  assert.deepEqual(next.data.reused,collections);
  for(const name of collections) assert.ok(!(name in next.data));
  assert.equal(next.data.runs[0].partialText,'第一步');
  assert.deepEqual(next.data.runs[0].artifactIds,['asset']);
  assert.ok(!('prompt' in next.data.runs[0]));
  assert.match(next.data.workers[0].dismissBlockedReason,/指定审阅人/);
  assert.ok(!rows.mock.calls.some(call=>[...collections,'runs'].includes(call.arguments[0])));
  assert.ok(next.bytes<first.bytes/5);
  assert.ok(first.data.providers.length && first.data.modelCatalog.codex);
  assert.ok(next.data.reuseCatalog);
  assert.ok(!('modelCatalog' in next.data) && !('providers' in next.data));
  store.patch('meetings',room.id,{status:'completed'});
  const finished=await read(next);
  assert.equal(finished.data.workers[0].dismissBlockedReason,'');
  assert.equal(finished.data.meetings[0].status,'completed');
  assert.deepEqual(finished.data.reused,['artifacts','messages','imageNotes']);
  ready.codex=false;
  const drivers=await read(finished);
  assert.equal(drivers.status,200);
  assert.equal(drivers.data.availability.codex,false);
  assert.ok(drivers.data.providers.length && drivers.data.modelCatalog.codex);
  assert.deepEqual(drivers.data.reused,collections);
});

test('多标签页分别按令牌复用未变数据，新增和更新独立使各表失效',async t=>{
  const {store,read}=await fixture(t);
  const start=await read();
  let previous=start;
  for(const name of collections) {
    const record=store.add(name,{value:1});
    const added=await read(previous);
    assert.notEqual(added.token,previous.token);
    assert.deepEqual(added.data.reused,collections.filter(item=>item!==name));
    assert.deepEqual(added.data[name],[record]);
    store.patch(name,record.id,{value:2});
    const updated=await read(added);
    assert.equal(updated.data[name][0].value,2);
    assert.deepEqual(updated.data.reused,added.data.reused);
    previous=updated;
  }
  const behind=await read(start);
  assert.deepEqual(behind.data.reused,[]);
  for(const name of collections) assert.equal(behind.data[name][0].value,2);
  const forced=await read({token:previous.token});
  assert.equal(forced.status,200);
  assert.deepEqual(forced.data.reused,collections);
});

test('缺失、伪造及跨实例的表令牌即使配有当前 ETag 也会获取完整桌面数据',async t=>{
  const a=await fixture(t),b=await fixture(t);
  a.store.add('messages',{content:'第一实例'});
  const first=await a.read(),other=await b.read();
  for(const token of [undefined,'invalid',first.token+'x',other.token]) {
    const response=await a.read({tag:first.tag,token});
    assert.equal(response.status,200);
    assert.deepEqual(response.data,first.data);
    assert.equal(response.token,first.token);
  }
});

test('嵌套事务回滚恢复版本和运行缓存，避免发布未提交记录',async t=>{
  const {store,read}=await fixture(t);
  const run=store.add('runs',{status:'completed',displayPrompt:'正式记录'});
  const initial=await read();
  const temporary=()=>{
    store.add('artifacts',{name:'临时记录'});
    store.add('runs',{status:'completed',displayPrompt:'临时运行'});
    store.patch('runs',run.id,{displayPrompt:'临时标题'});
    assert.equal(store.desktopRuns()[0].displayPrompt,'临时标题');
    throw new Error('撤销修改');
  };
  assert.throws(()=>store.tx(temporary),/撤销修改/);
  assert.equal((await read(initial)).status,304);
  store.tx(()=>{
    store.add('messages',{content:'保留记录'});
    assert.throws(()=>store.tx(temporary),/撤销修改/);
    store.patch('runs',run.id,{status:'failed'});
  });
  const after=await read(initial);
  assert.deepEqual(after.data.reused,['artifacts','meetings','imageNotes']);
  assert.equal(after.data.messages.length,1);
  assert.deepEqual(after.data.runs,[{...run,status:'failed'}]);
  assert.deepEqual(store.rows('artifacts'),[]);
});

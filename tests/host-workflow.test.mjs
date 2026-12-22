import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createStudio} from '../studio.mjs';
import {createStore} from '../store.mjs';

function fixture(t,engine,runAgent) {
  const dir=mkdtempSync(join(tmpdir(),'alaya-host-recovery-'));
  const store=createStore(dir);
  const studio=createStudio(store,{runAgent,availability:()=>({codex:true,gemini:true})});
  t.after(async()=>{
    studio.shutdown();
    while(!studio.idle()) await delay(5);
    store.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const {id:projectId}=studio.action({action:'project.create',name:'协调恢复演练',pm:{name:'主持人',engine}});
  const act=(action,data)=>studio.action({action,projectId,...data});
  const wait=async id=>{
    for(let i=0;i<400;i++) {
      const room=store.get('meetings',id);
      if(studio.idle()) {
        if(room.status==='clarify') return room;
        if(room.status==='failed') break;
      }
      await delay(10);
    }
    assert.fail(JSON.stringify(store.rows('runs').map(r=>[r.status,r.error])));
  };
  return {act,projectId,store,wait};
}

const reply=(threadId,lookup)=>({threadId,text:JSON.stringify({
  action:lookup?'lookup':'ask',title:'测试',summary:'请确认',deliveryType:'conversation',
  reviewerIds:[],assignments:[],artifactIds:[],lookup
})});
const catalog=prompt=>JSON.parse(prompt.split('文件目录：')[1].split('\n\n')[0].replace(/^[^{]*/,''));
const amendment='早期完整修订'+('细则'.repeat(900))+'不可省略';
function addHistory(store,room,entries=[]) {
  const updates=[amendment,...Array.from({length:8},(_,i)=>'补充'+i)].map(text=>({role:'user',text,artifactIds:[]}));
  store.patch('meetings',room.id,{entries:[...room.entries,...updates,...entries]});
}

// Simulate a driver discovering that the old thread cannot be resumed before
// submitting a turn. Snapshot storage on both sides of the thread callback.
async function replaceThread(args,store) {
  const run=store.rows('runs').at(-1);
  const prompt=await args.recoveryPrompt();
  const before=store.get('runs',run.id);
  await args.onThread('replacement');
  const saved=store.get('runs',run.id);
  const room=store.get('meetings',run.roomId);
  return {run,prompt,before,saved,room};
}

for(const engine of ['codex','gemini']) test(engine+' host restores history on a lost retry and resumes without replay',async t=>{
  const calls=[];
  let recovery;
  const {act,store,wait}=fixture(t,engine,async args=>{
    calls.push(args);
    if(calls.length===2) throw new Error('模拟安排无效');
    if(calls.length===3) recovery=await replaceThread(args,store);
    else await args.onThread(args.threadId || 'original');
    return reply(calls.length>=3?'replacement':'original');
  });
  const {id:meetingId}=act('meeting.open',{text:'核对版本'});
  const first=await wait(meetingId);
  const initial=store.get('runs',first.runIds[0]);
  assert.ok(!calls[0].threadId);
  assert.equal(calls[0].recoveryPrompt,undefined);
  assert.ok(!initial.contextRecovered);
  assert.equal(first.hostPromptChars,initial.prompt.length);
  addHistory(store,first);
  act('meeting.say',{meetingId,text:'保留最新版本'});
  const restored=await wait(meetingId);
  const {run,prompt,before,saved,room}=recovery;
  assert.equal(store.get('runs',restored.runIds.at(-2)).retriedBy,run.id);
  assert.equal(calls[2].threadId,'original');
  assert.equal(calls[2].recoverFromTranscript,true);
  assert.ok(!run.prompt.includes(amendment));
  assert.equal(before.prompt,run.prompt);
  assert.ok(!before.contextRecovered);
  assert.equal(saved.contextRecovered,true);
  assert.ok(saved.prompt.includes(amendment));
  assert.match(saved.prompt,/保留最新版本/);
  const tail=run.prompt.slice(run.prompt.lastIndexOf('上一份安排未能执行'));
  assert.match(tail,/模拟安排无效/);
  assert.ok(saved.prompt.endsWith(tail));
  const [prefix,suffix]=calls[2].prompt.split(run.prompt);
  assert.match(prefix,/你的岗位：主持人/);
  assert.match(prefix,/不要访问其他工位或项目/);
  if(engine==='gemini') assert.match(suffix,/当前是非交互模式/);
  assert.equal(prompt,prefix+saved.prompt+suffix);
  assert.equal(room.threads.host,'replacement');
  assert.equal(room.hostPromptChars,saved.prompt.length);
  assert.equal(restored.hostPromptChars,saved.prompt.length);
  assert.equal(store.get('runs',saved.id).prompt,saved.prompt);

  act('meeting.say',{meetingId,text:'再确认一次'});
  const resumed=await wait(meetingId);
  const latest=store.get('runs',resumed.runIds.at(-1));
  assert.equal(calls.length,4);
  assert.equal(calls[3].threadId,'replacement');
  assert.ok(!calls[3].prompt.includes(amendment));
  assert.ok(!latest.contextRecovered);
  assert.equal(resumed.hostPromptChars,saved.prompt.length+latest.prompt.length);
  assert.equal(resumed.entries.filter(e=>e.text===amendment).length,1);
});

test('Gemini success without a replacement ID clears the missing thread before the next decision',async t=>{
  const calls=[];
  let prompt;
  const {act,store,wait}=fixture(t,'gemini',async args=>{
    calls.push(args);
    if(calls.length===2) {
      prompt=await args.recoveryPrompt();
      return reply(undefined);
    }
    return reply(calls.length===1?'original':'next');
  });
  const {id:meetingId}=act('meeting.open',{text:'核对版本'});
  addHistory(store,await wait(meetingId));
  act('meeting.say',{meetingId,text:'查阅旧稿'});
  const restored=await wait(meetingId);
  const saved=store.get('runs',restored.runIds.at(-1));
  assert.equal(restored.threads.host,null);
  assert.equal(saved.contextRecovered,true);
  assert.ok(saved.prompt.includes(amendment));
  assert.ok(prompt.includes(saved.prompt));
  assert.equal(restored.hostPromptChars,saved.prompt.length);
  act('meeting.say',{meetingId,text:'继续查阅'});
  const next=await wait(meetingId);
  assert.equal(calls[2].threadId,null);
  assert.equal(calls[2].recoveryPrompt,undefined);
  assert.ok(calls[2].prompt.includes(amendment));
  assert.equal(next.threads.host,'next');
  assert.equal(next.hostPromptChars,store.get('runs',next.runIds.at(-1)).prompt.length);
});

test('a replacement host receives all requested pages of the same historical batch without an extra wave',async t=>{
  const calls=[];
  let recovery;
  const {act,projectId,store,wait}=fixture(t,'codex',async args=>{
    calls.push(args);
    if(calls.length===1) return reply('original');
    if(calls.length===2) return reply('original',query);
    if(calls.length===3) return reply('original',{...query,offset:24});
    recovery=await replaceThread(args,store);
    return reply('replacement');
  });
  const {id:workerId}=act('worker.create',{name:'作者',role:'制作文档',engine:'codex'});
  const query={group:workerId,query:'@batch=2 @ext=md',offset:0};
  const {id:meetingId}=act('meeting.open',{text:'检查文档'});
  const first=await wait(meetingId);
  const batch=(name,n)=>({role:'worker',workerId,text:name,artifactIds:Array.from({length:n},(_,i)=>
    store.add('artifacts',{projectId,workerId,taskId:first.taskId,name:name+i+'.md',kind:'text'}).id)});
  let previous;
  store.tx(()=>{
    previous=batch('旧版',27);
    addHistory(store,first,[previous,batch('新版',100)]);
  });
  act('meeting.say',{meetingId,text:'用 $demo 核对上批文件'});
  const restored=await wait(meetingId);
  assert.equal(calls.length,4);
  assert.equal(calls[3].threadId,'original');
  assert.match(calls[1].prompt,/\$demo/);
  assert.doesNotMatch(recovery.prompt,/\$demo/);
  assert.ok(recovery.prompt.includes(amendment));
  const {pages}=catalog(recovery.prompt);
  assert.deepEqual(pages,catalog(calls[3].prompt).pages);
  assert.deepEqual(pages.map(p=>p.request),[query,{...query,offset:24}]);
  assert.deepEqual(pages.map(p=>p.next),[24,null]);
  assert.deepEqual(pages.flatMap(p=>p.files.map(f=>f[1])),previous.artifactIds.toReversed());
  assert.deepEqual(recovery.saved.catalogQueries,pages.map(p=>p.request));
  assert.equal(recovery.saved.contextRecovered,true);
  assert.equal(restored.threads.host,'replacement');
  assert.equal(restored.hostPromptChars,recovery.saved.prompt.length);
  assert.equal(restored.waves,1);
  assert.equal(restored.entries.filter(e=>e.role==='coordinator').length,2);
});

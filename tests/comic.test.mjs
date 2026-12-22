import {team,lead} from './team.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import test from 'node:test';
import { createStore } from '../store.mjs';
import { createStudio } from '../studio.mjs';

const story = '女主走进校门，撞到男主；高个子男主低头，矮个子女主抬头，两人对视。';
const storyboard = '一：校门前的脚步。二：撞上肩膀，“哎！”三：男主低头。四：女主仰面，与他四目相接。';
const correction = '末格女主应抬眼看向男主；保留前三格对白。';
const finalFeedback = '请把第二格的拟声字缩小。';

// Different pixel values let the test distinguish the actual page bytes across revisions.
function pagePng(red) {
  function chunk(name, data) {
    const typeAndData = Buffer.concat([Buffer.from(name), data]);
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(typeAndData));
    return Buffer.concat([length, typeAndData, checksum]);
  }
  const header = Buffer.from([0,0,0,1, 0,0,0,1, 8,2, 0,0,0]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR',header),
    chunk('IDAT',deflateSync(Buffer.from([0,red,2,3]))), chunk('IEND',Buffer.alloc(0))]);
}

async function workstation(t, review, {restartBeforeDispatch=false,onStep}={}) {
  const dir = await mkdtemp(join(tmpdir(),'alaya-comic-'));
  const calls = [], pages = [];
  let store, studio, reviewCount = 0;
  async function runAgent(args) {
    const inputs = await Promise.all((args.inputImages || []).map(path => readFile(path)));
    const kind = args.art ? 'art' : inputs.length ? 'review' : 'plan';
    calls.push({kind,worker:args.workerId,inputs,prompt:args.prompt,unattended:args.unattended});
    if (onStep) await onStep(kind,args);
    if (kind === 'art') {
      const image = pagePng(pages.length + 1);
      pages.push(image);
      const path = join(args.cwd,'漫画-' + pages.length + '.png');
      await writeFile(path,image);
      return {text:'已出图',imagePaths:[path]};
    }
    const result = kind === 'plan' ? {title:'校门相遇',storyboard} : review(++reviewCount);
    return {text:JSON.stringify(result)};
  }
  function open() {
    store = createStore(dir);
    studio = createStudio(store,{runAgent, availability:()=>({codex:true,deepseek:false,model:''})});
  }
  async function close() {
    studio.shutdown();
    while (!studio.idle()) await delay(10);
    store.close();
  }
  open();
  t.after(async()=>{await close();await rm(dir,{recursive:true,force:true});});
  const act = (action,fields={}) => studio.action({action,...fields});
  const {id:projectId} = team(studio,'漫画测试');
  // Load the shape of a saved ticket from the original comic workflow.
  const [planner,artist]=store.rows('workers').filter(w=>w.engine==='codex');
  const task=store.add('tasks',{projectId,title:'旧版漫画工单',brief:story,workflow:'comic',items:[],status:'running'});
  const itemId='existing-stage';
  const run=store.add('runs',{projectId,workerId:planner.id,engine:'codex',taskId:task.id,itemId,
    kind:'comic-plan',status:'queued',comicStep:true,attempt:1,prompt:story,displayPrompt:'设计分镜与台词',artifactIds:[]});
  store.patch('tasks',task.id,{items:[{id:itemId,workerId:planner.id,kind:run.kind,brief:story,runId:run.id,status:'queued'}],
    comic:{phase:'storyboard',round:0,plannerId:planner.id,artistId:artist.id,currentRunId:run.id,storyboard:'',reviewNote:'',imageId:null,feedback:'',directions:[],drawsInCycle:0}});
  if (restartBeforeDispatch) {
    await close();
    open();
  }
  async function until(check) {
    for (let i=0; i<200; i++) {
      const current = store.get('tasks',task.id);
      if (check(current) && studio.idle()) return current;
      await delay(15);
    }
    assert.fail('工单未到达预期状态：'+JSON.stringify({task:store.get('tasks',task.id),
      errors:store.rows('runs').filter(r=>r.error).map(r=>r.error),calls:calls.map(c=>c.kind)}));
  }
  return {task,act,calls,pages,until,rows:name=>store.rows(name),restart:async()=>{await close();open();}};
}

test('one story automatically plans, draws, checks the actual PNG and revises before owner acceptance',async t=>{
  const app=await workstation(t,round=>round===1 ? {verdict:'revise',note:correction} : {verdict:'pass',note:'逐格核对通过'});
  const taskId=app.task.id;
  assert.throws(()=>app.act('task.complete',{taskId}));
  const ready=await app.until(task=>task.status==='review');
  assert.equal(ready.workflow,'comic');
  assert.equal(ready.comic.phase,'ready');
  assert.deepEqual(app.calls.map(c=>c.kind),['plan','art','review','art','review']);
  const [plan,draw,review,redraw,recheck]=app.calls;
  assert.ok(app.calls.every(c=>c.unattended));
  assert.notEqual(plan.worker,draw.worker);
  assert.equal(plan.worker,review.worker);
  assert.equal(plan.worker,recheck.worker);
  assert.equal(draw.worker,redraw.worker);
  assert.ok(draw.prompt.includes(storyboard));
  assert.ok(redraw.prompt.includes(correction));
  assert.deepEqual(review.inputs,[app.pages[0]]);
  assert.deepEqual(redraw.inputs,[app.pages[0]]);
  assert.deepEqual(recheck.inputs,[app.pages[1]]);
  assert.equal(app.rows('approvals').length,0);

  // Owner can come back after a process restart and request another iteration.
  await app.restart();
  const previous=ready.comic.imageId;
  assert.throws(()=>app.act('comic.revise',{taskId,feedback:finalFeedback,imageId:'obsolete'}));
  app.act('comic.revise',{taskId,feedback:finalFeedback,imageId:previous});
  assert.throws(()=>app.act('task.complete',{taskId,imageId:previous}));
  const updated=await app.until(task=>task.status==='review' && task.comic.imageId!==previous);
  assert.deepEqual(app.calls.slice(5).map(c=>c.kind),['art','review']);
  assert.deepEqual(app.calls[5].inputs,[app.pages[1]]);
  assert.ok(app.calls[5].prompt.includes(finalFeedback));
  assert.deepEqual(app.calls[6].inputs,[app.pages[2]]);
  assert.throws(()=>app.act('task.complete',{taskId,imageId:previous}));
  assert.throws(()=>app.act('task.complete',{taskId}));
  assert.equal(app.act('task.complete',{taskId,imageId:updated.comic.imageId}).status,'completed');
});

test('failed review retries once automatically and a manual retry checks the same candidate',async t=>{
  const app=await workstation(t,attempt=>attempt<=2 ? {verdict:'maybe',note:'无法判定'} : {verdict:'pass',note:'画稿符合分镜'});
  const failed=await app.until(task=>task.status==='failed');
  assert.throws(()=>app.act('task.complete',{taskId:failed.id,imageId:failed.comic.imageId}));
  const run=app.rows('runs').find(r=>r.taskId===failed.id && r.status==='failed' && !r.retriedBy);
  assert.ok(run);
  app.act('run.retry',{runId:run.id});
  const ready=await app.until(task=>task.status==='review');
  assert.equal(ready.comic.phase,'ready');
  assert.deepEqual(app.calls.map(c=>c.kind),['plan','art','review','review','review']);
  assert.deepEqual(app.calls[3].inputs,[app.pages[0]]);
  assert.deepEqual(app.calls[4].inputs,[app.pages[0]]);
});

test('a queued comic resumes on restart and advances exactly once per stage',async t=>{
  const app=await workstation(t,()=>({verdict:'pass',note:'逐格核对通过'}),{restartBeforeDispatch:true});
  await app.until(task=>task.status==='review');
  assert.deepEqual(app.calls.map(c=>c.kind),['plan','art','review']);
  assert.equal(app.pages.length,1);
});

test('shutdown during drawing resumes that drawing without repeating the storyboard or publishing partial files',async t=>{
  const started=Promise.withResolvers();
  let interrupted=true;
  const app=await workstation(t,()=>({verdict:'pass',note:'通过'}),{
    onStep:async(kind,{signal,cwd})=>{
      if(kind!=='art' || !interrupted) return;
      interrupted=false;
      await writeFile(join(cwd,'partial.png'),pagePng(199));
      started.resolve();
      await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    }
  });
  await started.promise;
  await app.restart();
  const ready=await app.until(task=>task.status==='review');
  assert.deepEqual(app.calls.map(c=>c.kind),['plan','art','art','review']);
  assert.ok(ready.comic.imageId);
  assert.ok(!app.rows('artifacts').some(a=>a.name==='partial.png'));
  assert.equal(app.pages.length,1);
});

test('an explicit cancellation is not automatically retried, including after restart',async t=>{
  const started=Promise.withResolvers();
  const app=await workstation(t,()=>({verdict:'pass',note:'通过'}),{
    onStep:(_kind,{signal})=>new Promise((resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      started.resolve();
    })
  });
  await started.promise;
  const current=app.rows('runs').find(run=>run.taskId===app.task.id && run.status==='running');
  app.act('run.cancel',{runId:current.id});
  await app.until(()=>app.rows('runs').some(r=>r.id===current.id && r.status==='cancelled'));
  await app.restart();
  await delay(20);
  assert.equal(app.calls.length,1);
  assert.equal(app.rows('runs').filter(run=>run.taskId===app.task.id).length,1);
});

test('review budget limits automatic redraws; explicit feedback starts a new cycle',async t=>{
  const app=await workstation(t,cycle=>({verdict:cycle<4?'revise':'pass',note:cycle<4?correction:'已通过'}));
  const blocked=await app.until(task=>task.comic.phase==='needs_changes');
  assert.equal(blocked.status,'changes');
  assert.equal(app.pages.length,3);
  assert.throws(()=>app.act('task.complete',{taskId:blocked.id,imageId:blocked.comic.imageId}));
  app.act('comic.revise',{taskId:blocked.id,imageId:blocked.comic.imageId,feedback:'保留人物动作，重新检查视线位置。'});
  const ready=await app.until(task=>task.status==='review');
  assert.equal(ready.comic.phase,'ready');
  assert.equal(app.pages.length,4);
});

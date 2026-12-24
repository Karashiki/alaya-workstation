import {team,lead} from './team.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { historyPolicy, referencePlan } from '../codex-history.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudio } from '../studio.mjs';
import { createStore } from '../store.mjs';

const decision=(action,summary,assignments=[],artifactIds=[])=>({
  action,title:'项目协作',summary,assignments,artifactIds,reviewerIds:[],deliveryType:'files'
});
const assign=(worker,kind,instruction,...artifactIds)=>({workerId:worker.id,kind,instruction,artifactIds});
const reply=value=>({text:JSON.stringify(value)});

test('历史体积阈值与附图预算，重复图只附一次',()=>{
  assert.equal(historyPolicy(99_999_999).warn,false);
  assert.equal(historyPolicy(100_000_000).warn,true);
  assert.equal(historyPolicy(199_999_999).rotate,false);
  assert.equal(historyPolicy(200_000_000).rotate,true);
  assert.equal(historyPolicy(300_000_000).large,true);
  const records=new Map(Array.from({length:10},(_,i)=>[i,{hash:i===9?'1':String(i),id:String(i),size:2_000_000}]));
  const plan=referencePlan(records.keys(),records,new Set(['0']));
  assert.deepEqual(plan.files,[1,2,3,4,5,6]);
  assert.equal(plan.skipped,4);
  assert.match(plan.note,/按需查看/);
});

test('画师原会话跨轮去重，超时重启后跳过超大历史，接续已完成批次并重新附图',async t=>{
  const home=await mkdtemp(join(tmpdir(),'alaya-history-')),old=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  t.after(async()=>{
    if(old===undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME=old;
    await rm(home,{recursive:true,force:true});
  });
  const dir=join(home,'sessions','2026','12','22');
  await mkdir(dir,{recursive:true});
  const file=join(dir,'rollout-2026-12-22T10-00-00-artist-test.jsonl');
  await writeFile(file,'');
  let n=0,ref;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate') {
      if(n===3) return reply(decision('deliver','图集完成',[],[ctx.file('后续.png').id]));
      return reply(decision('dispatch','按批次完成',[assign(ctx.staff()[1],'art',n?'继续第二套动作':'先完成第一套动作',ref.id)]));
    }
    n++;
    if(n===1) {
      assert.equal(args.inputImages.length,1);
      await writeFile(join(args.cwd,'首套.png'),png);
      return {text:'首套完成，后续沿用蓝色服装',threadId:'artist-test'};
    }
    if(n===2) {
      assert.equal(args.threadId,'artist-test');
      assert.equal(args.inputImages.length,0);
      assert.match(args.prompt,/参考图按内容去重/);
      await writeFile(join(args.cwd,'后续.png'),png);
      await writeFile(join(args.cwd,'后续.json'),'{}');
      await truncate(file,301_000_000);
      throw Object.assign(new Error('本次执行已达到 30 分钟上限。'),{code:'timeout'});
    }
    assert.equal(args.threadId,null);
    assert.equal(args.inputImages.length,1);
    assert.match(args.prompt,/蓝色服装/);
    assert.match(args.prompt,/继续第二套动作/);
    const folder=args.prompt.match(/\.inputs\/progress-[\w-]+/)[0];
    assert.deepEqual(await readFile(join(args.cwd,folder,'后续.png')),png);
    assert.equal(await readFile(join(args.cwd,folder,'后续.json'),'utf8'),'{}');
    await writeFile(join(args.cwd,'后续.png'),png);
    return {text:'已核对并复用前次成果',threadId:'artist-fresh'};
  });
  ref=app.act('project.attach',{projectId:app.projectId,name:'参考.png',contentBase64:png.toString('base64')});
  app.start('制作两个批次',[ref.id]);
  await app.until('failed');
  const failed=app.rows('runs').find(r=>r.status==='failed');
  assert.equal(failed.progressCount,2);
  await app.restart();
  app.act('run.retry',{runId:failed.id});
  await app.until('review');
  assert.equal(n,3);
  assert.ok(app.rows('runs').some(r=>r.previousSessionMB===301 && r.codexThreadId==='artist-fresh'));
});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=','base64');

async function fixture(t,scenario,{deepseek=false,availability=()=>({codex:true,deepseek,model:'test'})}={}) {
  const path=await mkdtemp(join(tmpdir(),'alaya-room-'));
  let store,studio,meetingId;
  const calls=[];
  const errors=[];
  const ctx={
    workspace:()=>store.sharedWorkspace(projectId),
    calls, staff:()=>store.rows('workers'), room:()=>store.get('meetings',meetingId),
    rows:table=>store.rows(table),
    file:name=>{const a=store.rows('artifacts').find(a=>a.name===name);assert.ok(a,'缺少交付 '+name);return a;}
  };
  function open(){
    store=createStore(path);
    studio=createStudio(store,{availability,runAgent:async args=>{
      const schema=args.outputSchema?.properties;
      const kind=schema?.action?'coordinate':schema?.verdict?'review':args.art?'art':'work';
      calls.push(kind);
      try {return await scenario(kind,args,ctx);}
      catch(error){errors.push(error);throw error;}
    }});
  }
  async function close(){studio.shutdown();while(!studio.idle()) await delay(5);store.close();}
  open();
  t.after(async()=>{await close();await rm(path,{recursive:true,force:true});});
  const act=(action,fields={})=>studio.action({action,meetingId,...fields});
  const {id:projectId}=team(studio,'会议测试');
  async function until(status) {
    for(let i=0;i<250;i++) {
      const current=ctx.room();
      if(current.status===status && studio.idle()) return current;
      if(errors.some(e=>e.code==='ERR_ASSERTION')) throw errors.find(e=>e.code==='ERR_ASSERTION');
      await delay(15);
    }
    assert.fail('会议未进入 '+status+'：'+JSON.stringify({room:ctx.room(),
      errors:store.rows('runs').filter(r=>r.error).map(r=>r.error),calls}));
  }
  return {...ctx,act,until,projectId,start(text,artifactIds){
    const r=act('meeting.open',{projectId,text,artifactIds});meetingId=r.id;return r;
  },restart:async()=>{await close();open();}};
}

test('项目轮次上限只接受正整数，重启保留，用户追加后重计，不设上限仍保护空转',async t=>{
  let n=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate') return reply(decision('dispatch','继续',[assign(ctx.staff()[1],'work','修复导出')]));
    assert.ok(n<6,'未及时暂停');
    return {text:'第'+(++n)+'轮，仍然失败，错误码 '+n};
  });
  const configure=settings=>app.act('project.configure',{projectId:app.projectId,settings});
  assert.equal(app.rows('projects')[0].settings.maxWaves,32);
  for(const maxWaves of [0,-1,1.2,'2',null,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>configure({maxWaves}),/正整数/);
  assert.throws(()=>configure({unlimitedWaves:1}),/不设上限/);
  configure({maxWaves:1});
  await app.restart();
  app.start('导出');
  const first=await app.until('clarify');
  assert.match(first.entries.at(-1).text,/上限（1 轮）/);
  assert.equal(n,1);
  configure({unlimitedWaves:true});
  await app.restart();
  app.act('meeting.say',{text:'调整后继续'});
  const paused=await app.until('clarify');
  assert.equal(paused.waves,3);
  assert.equal(n,4);
  assert.match(paused.entries.at(-1).text,/受阻/);
  assert.deepEqual(paused.activeRunIds,[]);
  assert.equal(app.rows('projects')[0].settings.maxWaves,1);
});

for(const repeated of [true,false]) test('自动代存不掩盖'+(repeated?'重复反馈':'重复派工'),async t=>{
  let n=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate') return reply(decision('dispatch','再试',[assign(ctx.staff()[1],'work',repeated?'检查'+n:'修复导出')]));
    assert.ok(++n<=3);
    return {text:repeated?'等待环境准备':'尝试方法'+n};
  });
  app.start('修复导出');
  const paused=await app.until('clarify');
  assert.equal(n,3);
  assert.match(paused.entries.at(-1).text,repeated?/反馈重复/:/重复派发/);
  assert.equal(paused.entries.filter(e=>e.role==='worker').length,3);
});

test('相同分工持续产出不同内容时继续，超过原 16 轮仍能交付',async t=>{
  let n=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate') return reply(n===17?decision('deliver','完成',[],[ctx.file('批次17.txt').id]):
      decision('dispatch','继续',[assign(ctx.staff()[1],'work','制作下一批')]));
    await writeFile(join(args.cwd,'批次'+(++n)+'.txt'),String(n));
    return {text:'本批完成'};
  });
  app.start('制作17批');
  assert.equal((await app.until('review')).waves,18);
});

test('不同文字成果可以持续推进，交替重复的分工和反馈进入暂停',async t=>{
  let n=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    assert.ok(n<10,'交替分工未暂停');
    const step=n<4?n:n%2+4;
    if(kind==='coordinate') return reply({...decision('dispatch','分析',[assign(ctx.staff()[1],'work','分析角度'+step)]),deliveryType:'conversation'});
    n++;
    return {text:'分析结论'+step};
  });
  app.start('分析方案');
  const paused=await app.until('clarify');
  assert.equal(n,8);
  assert.match(paused.entries.at(-1).text,/重复循环/);
});

test('workspace references resolve at send time and preserve previous versions',async t=>{
  const app=await fixture(t,async()=>reply(decision('ask','请确认范围')));
  const file=join(app.workspace(),'说明.md'), key='workspace:说明.md';
  await writeFile(file,'first');
  await writeFile(join(app.workspace(),'.env'),'hidden');
  for(const path of ['../说明.md','.env','missing.md']) {
    assert.throws(()=>app.start('检查',['workspace:'+path]),/无法引用工作区文件/);
  }
  const first=app.start('初版',[key]).entries[0].artifactIds[0];
  await app.until('clarify');
  const send=()=>app.act('meeting.say',{text:'复查',artifactIds:[first,key]}).entries.findLast(e=>e.role==='user').artifactIds;
  assert.deepEqual(send(),[first]);
  await app.until('clarify');
  await writeFile(file,'second');
  const ids=send();
  assert.equal(ids.length,2);
  assert.equal(ids[0],first);
  assert.notEqual(ids[1],first);
  await app.until('clarify');
});

test('manual titles survive restart and PM updates without changing execution state',async t=>{
  const app=await fixture(t,async()=>reply(decision('ask','请确认范围')));
  app.start('原始需求');
  const m=await app.until('clarify');
  const rename=title=>app.act('task.rename',{title,titleRevision:0});
  assert.throws(()=>rename('  '),/请填写/);
  assert.throws(()=>rename('a'.repeat(151)),/过长/);
  assert.throws(()=>rename('两行\n标题'),/换行/);
  rename('  用户命名  ');
  assert.equal(app.room().revision,m.revision);
  assert.deepEqual(app.room().entries,m.entries);
  assert.deepEqual(app.room().runIds,m.runIds);
  await app.restart();
  assert.equal(app.room().title,'用户命名');
  assert.throws(()=>rename('旧页面的标题'),/其他页面/);
  app.act('meeting.say',{text:'按上次约定继续'});
  const next=await app.until('clarify');
  assert.equal(next.title,'用户命名');
  assert.equal(app.rows('tasks').find(x=>x.id===m.taskId).title,next.title);
});

test('meeting attachments are scoped to each user turn and can be handed to a worker',async t=>{
  let plans=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate') {
      const record=JSON.parse(args.prompt.split('会议记录：')[1]);
      assert.deepEqual(record.firstRequest,{text:'查看参考图',artifactIds:[art.id]});
      assert.ok(!args.prompt.includes(privateDoc.id));
      if(++plans===1) {
        assert.ok(!args.prompt.includes(brief.id));
        return reply(decision('ask','请补充设计文档。'));
      }
      assert.deepEqual(record.latestRequest,{text:'按这份文档调整',artifactIds:[brief.id]});
      if(plans===2) return reply(decision('dispatch','核对文档与参考图',
        [assign(ctx.staff()[1],'work','核对设计',art.id,brief.id)]));
      return reply(decision('deliver','核对完成',[],[ctx.file('核对.md').id]));
    }
    assert.equal(kind,'work');
    assert.deepEqual(await readFile(args.inputImages[0]),png);
    const staged=join(args.cwd,'.inputs',brief.id,brief.name);
    assert.equal(await readFile(staged,'utf8'),'保持留白');
    await writeFile(join(args.cwd,'核对.md'),'符合要求');
    return {text:'核对完成'};
  });
  const attach=(name,data,projectId=app.projectId)=>app.act('project.attach',
    {projectId,name,contentBase64:Buffer.from(data).toString('base64')});
  const art=attach('参考.png',png),brief=attach('说明.md','保持留白'),privateDoc=attach('私有.md','无关');
  const other=app.act('project.create',{name:'另一项目',pm:lead});
  const foreign=attach('外部.md','无关',other.id);
  assert.throws(()=>app.start('无效附件',[foreign.id]),/项目外/);
  assert.equal(app.rows('meetings').length,0);
  app.start('查看参考图',[art.id]);
  const waiting=await app.until('clarify');
  assert.throws(()=>app.act('meeting.say',{text:'无效附件',artifactIds:[foreign.id]}),/项目外/);
  assert.equal(app.room().revision,waiting.revision);
  app.act('meeting.say',{text:'按这份文档调整',artifactIds:[brief.id,brief.id]});
  const ready=await app.until('review');
  assert.deepEqual(ready.inputIds,[art.id,brief.id]);
  assert.deepEqual(ready.entries.filter(e=>e.role==='user').map(e=>e.artifactIds),[[art.id],[brief.id]]);
  assert.deepEqual(ready.entries.find(e=>e.role==='worker').inputIds,[art.id,brief.id]);
});

test('33 inputs reject the entire plan with a useful retry and no partial dispatch',async t=>{
  let plans=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    assert.equal(kind,'coordinate');
    const fields=args.outputSchema.properties;
    assert.equal(fields.assignments.items.properties.artifactIds.maxItems,32);
    assert.equal(fields.artifactIds.maxItems,32);
    assert.equal(fields.reviewerIds.maxItems,undefined);
    assert.match(args.prompt,/最多 32 个文件/);
    if(++plans===1) return reply(decision('dispatch','不应发布',[
      assign(ctx.staff()[0],'work','不要执行'),
      assign(ctx.staff()[1],'review','过多文件',...Array.from({length:33},(_,i)=>'file'+i))]));
    assert.match(args.prompt,/交接文件列表无效，共 33 个/);
    assert.match(args.prompt,/不可截断必需输入/);
    return reply(decision('ask','请提供同版完整包'));
  });
  app.start('协调审核');
  const waiting=await app.until('clarify');
  assert.deepEqual(app.calls,['coordinate','coordinate']);
  assert.ok(!waiting.entries.some(e=>e.text==='不应发布'));
  assert.equal(waiting.candidateIds,undefined);
  assert.deepEqual(app.rows('runs').map(r=>r.status),['failed','completed']);
});

test('a missing PM after delivery never discards or re-runs the worker, even across restart',async t=>{
  let available=true,plans=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate') {
      if(++plans===1) return reply(decision('dispatch','请设计提交。',[assign(ctx.staff()[1],'work','写好原型')]));
      const file=ctx.file('prototype.html');
      assert.ok(args.prompt.includes(file.id));
      return reply(decision('deliver','原型已备妥。',[],[file.id]));
    }
    await writeFile(join(args.cwd,'prototype.html'),'first version');
    available=false;
    return {text:'已完成原型。'};
  },{availability:()=>({codex:available})});
  app.start('制作原型。');
  const waiting=await app.until('clarify');
  assert.ok(waiting.coordinationError);
  assert.equal(waiting.entries.filter(e=>e.role==='worker').length,1);
  assert.deepEqual(app.rows('runs').map(r=>r.status),['completed','completed']);
  const file=app.file('prototype.html');
  const resume=revision=>app.act('meeting.resumeCoordination',{revision});
  assert.throws(()=>resume(waiting.revision));
  await app.restart();
  available=true;
  assert.throws(()=>resume(waiting.revision-1));
  resume(waiting.revision);
  assert.throws(()=>resume(waiting.revision));
  const ready=await app.until('review');
  assert.equal(ready.coordinationError,null);
  assert.deepEqual(ready.resultArtifactIds,[file.id]);
  assert.deepEqual(app.calls,['coordinate','work','coordinate']);
  assert.equal(await readFile(join(app.staff()[1].workspace,'Workspace','prototype.html'),'utf8'),'first version');
});

test('meeting work and structured review can annotate their own images without leaking markup into minutes',async t=>{
  let plans=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    const [author,reviewer]=ctx.staff();
    if(kind==='work') {
      await writeFile(join(args.cwd,'index.html'),'demo');
      await writeFile(join(args.cwd,'page.png'),png);
      return {text:'页面已完成。\n<image-note>{"path":"page.png","tags":["页面"],"purpose":"final"}</image-note>'};
    }
    if(kind==='review') {
      assert.ok(args.outputSchema.properties.imageNotes);
      assert.match(args.prompt,/项目标签.*页面/);
      await writeFile(join(args.cwd,'proof.png'),Buffer.concat([png,Buffer.from('proof')]));
      return reply({verdict:'pass',note:'验收通过。',imageNotes:[{path:'proof.png',purpose:'preview',tags:['页面','验收'],description:'预览'}]});
    }
    if(++plans===1) return reply(decision('dispatch','执行',[assign(author,'work','制作页面')]));
    const id=ctx.file('index.html').id;
    if(plans===2) return reply(decision('dispatch','检查',[assign(reviewer,'review','看页面',id)]));
    return reply(decision('deliver','交付',[],[id]));
  });
  app.start('制作页面并检查');
  const room=await app.until('review');
  assert.deepEqual(app.rows('imageNotes').map(n=>n.purpose),['final','preview']);
  assert.deepEqual(room.entries.filter(e=>e.role==='worker').map(e=>e.text),['页面已完成。','验收通过。']);
});

test('design, packaging and slicing isolate native history while same-phase revisions resume',async t=>{
  let n=0;
  const phases=['design','package','design','slice'];
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate') {
      if(n===4) return reply(decision('ask','等确认'));
      return reply(decision('dispatch','按阶段制作',[{...assign(ctx.staff()[1],'work','按要求执行'),phase:phases[n]}]));
    }
    assert.equal(args.threadId,n===2?'design-id':undefined);
    await args.onThread(phases[n++]+'-id');
    return {text:'阶段完成'};
  });
  app.start('分阶段制作');
  await app.until('clarify');
  assert.equal(n,4);
});

test('missing same-version evidence is available to PM and repeated missing pauses without rejecting the product',async t=>{
  let plans=0;
  const evidence='图'.repeat(840)+'原始核对内容'+'表'.repeat(550);
  const app=await fixture(t,async(kind,args,ctx)=>{
    const [author,reviewer]=ctx.staff();
    if(kind==='work') {
      await writeFile(join(args.cwd,'hud.png'),png);
      return {text:evidence};
    }
    if(kind==='review') {
      assert.ok(args.outputSchema.properties.verdict.enum.includes('missing'));
      assert.ok(args.prompt.includes(evidence));
      return reply({verdict:'blocked',note:'因节选截断，缺少原文，请补充核对项。'});
    }
    if(++plans===1) return reply(decision('dispatch','绘制',[assign(author,'work','提交图')]));
    if(plans===3) assert.ok(args.prompt.includes(evidence));
    return reply(decision('dispatch','核对',[assign(reviewer,'visual','核对图片',ctx.file('hud.png').id)]));
  });
  app.start('交接核对');
  const room=await app.until('clarify');
  const review=room.reviews[app.staff()[1].id];
  assert.equal(review.verdict,'missing');
  assert.deepEqual(review.rejectedIds,[]);
  assert.deepEqual(review.blockedIds,[app.file('hud.png').id]);
  assert.equal(plans,3);
  assert.match(room.entries.at(-1).text,/暂停重复派单/);
});

for(const verdict of ['blocked','revise']) {
  test('environment-only review ('+verdict+') pauses automatic dispatch and retains a preview until the user responds',async t=>{
    let plans=0,checks=0;
    const app=await fixture(t,async(kind,args,ctx)=>{
      const [author,reviewer]=ctx.staff();
      if(kind==='work') {
        await writeFile(join(args.cwd,'demo.html'),'version two');
        return {text:'已交付，可实测。'};
      }
      if(kind==='review') {
        assert.ok(args.outputSchema.properties.verdict.enum.includes('blocked'));
        if(++checks===1) return reply({verdict,note:'实机验收受阻，需补测。Chrome 日志报 GPU 进程不可用。请在可正常渲染的桌面复测相同版本。'});
        return reply({verdict:'pass',note:'已在新环境验证。'});
      }
      if(++plans===1) return reply(decision('dispatch','先完成原型。',[assign(author,'work','写原型')]));
      const id=ctx.file('demo.html').id;
      if(plans===3) assert.match(args.prompt,/已更换测试环境/);
      const d=plans<=3?decision('dispatch','验证当前版本。',[assign(reviewer,'review','检查键盘输入',id)])
        :decision('deliver','复测通过。',[],[id]);
      return reply({...d,reviewerIds:[reviewer.id]});
    });
    app.start('制作试玩，审阅通过后交付。');
    const waiting=await app.until('clarify');
    assert.deepEqual(app.calls,['coordinate','work','coordinate','review']);
    assert.equal(waiting.entries.at(-1).role,'system');
    assert.deepEqual(waiting.entries.at(-1).artifactIds,[app.file('demo.html').id]);
    assert.equal(waiting.reviews[app.staff()[1].id].verdict,'blocked');
    assert.equal(waiting.activeRunIds.length,0);
    assert.throws(()=>app.act('meeting.accept',{revision:waiting.revision}));
    assert.throws(()=>app.act('meeting.resumeCoordination',{revision:waiting.revision}));
    await app.restart();
    app.act('meeting.say',{text:'已更换测试环境，请复测原版本。'});
    const reviewed=await app.until('review');
    assert.equal(checks,2);
    assert.equal(app.calls.filter(k=>k==='work').length,1);
    assert.deepEqual(reviewed.resultArtifactIds,[app.file('demo.html').id]);
  });
}

test('a superseded environment report cannot block new instructions or attach an old verdict',async t=>{
  let plans=0;
  const checking=Promise.withResolvers(),finish=Promise.withResolvers();
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(args.outputSchema?.properties?.changes) {
      const review=ctx.rows('runs').find(r=>r.kind==='room-review');
      return reply({summary:'停止实测，保留预览。',changes:[{runId:review.id,action:'stop',instruction:'',artifactIds:[]}]});
    }
    if(kind==='review'){
      checking.resolve();
      await finish.promise;
      return reply({verdict:'blocked',note:'桌面渲染环境不可用。'});
    }
    if(kind==='work'){
      await writeFile(join(args.cwd,'view.html'),'preview');
      return {text:'交付预览。'};
    }
    if(++plans===1) return reply(decision('dispatch','准备预览',[assign(ctx.staff()[0],'work','写预览')]));
    const id=ctx.file('view.html').id;
    if(plans===2) return reply(decision('dispatch','实测',[assign(ctx.staff()[1],'review','实测预览',id)]));
    assert.match(args.prompt,/暂不实测/);
    assert.deepEqual(ctx.room().candidateIds,[id]);
    const record=JSON.parse(args.prompt.split('会议记录：')[1]);
    assert.equal(record.stopped[0].brief,'实测预览');
    assert.ok(!record.reviewResults);
    return reply(decision('deliver','按新要求提供预览，实测未完成。',[],[id]));
  });
  app.start('完成并实测。');
  await checking.promise;
  try { app.act('meeting.say',{text:'暂不实测，先交预览。'}); }
  finally { finish.resolve(); }
  const ready=await app.until('review');
  assert.deepEqual(ready.reviews,{});
  assert.equal(plans,3);
});

test('a review that finishes during an unrelated change keeps its approval',async t=>{
  const checking=Promise.withResolvers(),finish=Promise.withResolvers();
  const assessing=Promise.withResolvers(),decide=Promise.withResolvers();
  let plans=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(args.outputSchema?.properties?.changes) {
      assessing.resolve();
      await decide.promise;
      return reply({summary:'保留现有审阅。',changes:[]});
    }
    const [writer,reviewer]=ctx.staff();
    if(kind==='review') {
      checking.resolve();
      await finish.promise;
      return reply({verdict:'pass',note:'原版通过'});
    }
    if(kind==='work') {
      await writeFile(join(args.cwd,'view.html'),'preview');
      return {text:'交付预览'};
    }
    if(++plans===1) return reply(decision('dispatch','准备预览',[assign(writer,'work','写预览')]));
    const id=ctx.file('view.html').id;
    if(plans===2) return reply({...decision('dispatch','实测',[assign(reviewer,'review','实测预览',id)]),reviewerIds:[reviewer.id]});
    return reply(decision('deliver','已完成测试。',[],[id]));
  });
  app.start('完成并实测。');
  await checking.promise;
  try {
    app.act('meeting.say',{text:'最终汇报简短些。'});
    await assessing.promise;
    finish.resolve();
    for(let i=0;i<100 && !app.room().entries.some(e=>e.verdict);i++) await delay(10);
    assert.ok(app.room().entries.some(e=>e.verdict==='pass'));
  } finally {finish.resolve();decide.resolve();}
  const ready=await app.until('review');
  assert.deepEqual(ready.reviews[app.staff()[1].id].artifactIds,[app.file('view.html').id]);
  assert.equal(plans,3);
});

test('a meeting clarifies a brief, assigns parallel work and presents named outputs for final acceptance',async t=>{
  let turns=0,arrived=0;
  const both=Promise.withResolvers();
  const app=await fixture(t,async(kind,args,ctx)=>{
    const [editor,designer]=ctx.staff();
    if(kind==='coordinate'){
      turns++;
      if(turns===1) return reply(decision('ask','请补充活动时间。'));
      assert.match(args.prompt,/周六下午/);
      if(turns===2) return reply(decision('dispatch','执行编辑与设计分别完成场地说明、清单。',
        [assign(editor,'work','完成场地说明'),assign(designer,'work','列出用品清单')]));
      return reply(decision('deliver','场地说明和用品清单都已完成。',[],[ctx.file('场地说明.md').id,ctx.file('用品清单.md').id]));
    }
    assert.equal(kind,'work');
    const name=args.workerId===editor.id?'场地说明.md':'用品清单.md';
    if(++arrived===2) both.resolve();
    await Promise.race([both.promise,delay(3000,null,{ref:false}).then(()=>{throw new Error('并行分工发生阻塞');})]);
    await writeFile(join(args.cwd,name),name+'，活动时间为周六下午。');
    return {text:name+'已交付'};
  });
  app.start('先询问活动时间，再让编辑与设计分别出场地说明和用品清单。');
  const question=await app.until('clarify');
  assert.ok(question.entries.some(e=>e.text?.includes('活动时间')));
  assert.throws(()=>app.act('meeting.accept',{revision:question.revision}));
  app.act('meeting.say',{text:'周六下午。两项工作可以并行。'});
  const ready=await app.until('review');
  assert.equal(ready.mode,'collaboration');
  assert.deepEqual(new Set(ready.resultArtifactIds),new Set([app.file('场地说明.md').id,app.file('用品清单.md').id]));
  assert.throws(()=>app.act('meeting.accept',{revision:question.revision}));
  await app.restart();
  app.act('meeting.accept',{revision:ready.revision});
  assert.equal(app.room().status,'completed');
  const project=app.rows('projects')[0];
  assert.match(app.room().minutesPath,/^Docs\/meeting-[a-f0-9-]+\.md$/);
  const minutes=await readFile(join(project.workspace,app.room().minutesPath),'utf8');
  assert.match(minutes,/周六下午/);
  for(const name of ['场地说明.md','用品清单.md']){
    const file=app.file(name);
    assert.equal(await readFile(join(project.workspace,file.deliveryPath),'utf8'),name+'，活动时间为周六下午。');
    assert.ok(minutes.includes(file.deliveryPath));
  }
  assert.equal(app.rows('tasks').find(t=>t.id===ready.taskId).status,'completed');
});

test('visual review and revision use the actual images produced in the room',async t=>{
  let stage=0,reviewCount=0,drawCount=0;
  const comment='画面右侧的题签与背景混在一起，请增加留白。';
  const app=await fixture(t,async(kind,args,ctx)=>{
    const [editor,artist]=ctx.staff();
    if(kind==='coordinate'){
      switch(++stage){
        case 1:return reply(decision('dispatch','先请设计画封面。',[assign(artist,'art','绘制封面')]));
        case 2:return reply(decision('dispatch','把初稿交给编辑看图。',[assign(editor,'review','检查题签可读性',ctx.file('封面1.png').id)]));
        case 3:assert.match(args.prompt,/增加留白/);return reply(decision('dispatch','按审阅意见修改。',[assign(artist,'art',comment,ctx.file('封面1.png').id)]));
        case 4:return reply(decision('dispatch','复核第二版。',[assign(editor,'review','检查实际返修稿',ctx.file('封面2.png').id)]));
        default:return reply(decision('deliver','最新版已审定。',[],[ctx.file('封面2.png').id]));
      }
    }
    if(kind==='review'){
      assert.equal(args.workerId,editor.id);
      assert.equal(args.inputImages.length,1);
      assert.deepEqual(await readFile(args.inputImages[0]),png);
      assert.match(args.inputImages[0],new RegExp('封面'+(reviewCount+1)+'\\.png$'));
      return reply(++reviewCount===1?{verdict:'revise',note:comment}:{verdict:'pass',note:'新版留白清楚。'});
    }
    assert.equal(kind,'art');
    drawCount++;
    if(drawCount===2){assert.match(args.prompt,/增加留白/);assert.deepEqual(await readFile(args.inputImages[0]),png);}
    const path=join(args.cwd,'封面'+drawCount+'.png');
    await writeFile(path,png);
    return {text:'已绘制封面。',imagePaths:[path]};
  });
  app.start('美术画一个文学杂志封面，让编辑看实际图片。请美术根据意见修订，编辑过稿后交我验收。');
  const ready=await app.until('review');
  assert.equal(drawCount,2);assert.equal(reviewCount,2);
  assert.ok(ready.entries.some(e=>e.text.includes('增加留白')));
  assert.deepEqual(ready.resultArtifactIds,[app.file('封面2.png').id]);
  assert.equal(app.rows('approvals').length,0);
});

test('an artist uses a separate visual review thread and keeps each version, even with identical staged pictures', async t=>{
  let stage=0,artCount=0,reviews=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    const [host,artist]=ctx.staff();
    if(kind==='coordinate') {
      assert.equal(args.workerId,host.id);
      if(stage) assert.equal(args.threadId,'host');
      await args.onThread('host');
      switch(++stage) {
        case 1:return reply(decision('dispatch','准备概念图。',[assign(artist,'art','绘制概念图')]));
        case 2:return reply(decision('dispatch','提交实际版本。',[assign(host,'work','出实机截图')]));
        case 3:return reply(decision('dispatch','独立视觉复核。',[assign(artist,'review','核对原图和实机',
          ctx.file('原图1.png').id,ctx.file('截图.png').id)]));
        case 4:return reply(decision('dispatch','更改配色。',[assign(artist,'art','调整配色',ctx.file('原图1.png').id)]));
        case 5:return reply(decision('dispatch','复审新版。',[assign(artist,'review','核对配色',ctx.file('原图2.png').id)]));
        default:return reply({...decision('deliver','交付新版。',[],[ctx.file('原图2.png').id]),reviewerIds:[artist.id]});
      }
    }
    if(kind==='review') {
      assert.equal(args.workerId,artist.id);
      assert.equal(args.meetingSession.topic,'visual');
      assert.equal(args.threadId,reviews?'review':undefined);
      assert.equal(args.inputImages.length,1);
      assert.doesNotMatch(args.prompt,/\$imagegen/);
      assert.match(args.prompt,/静图不能证明动态/);
      assert.ok(args.prompt.startsWith(args.meetingSession.prefix));
      await args.onThread('review');
      if(++reviews===1) {
        for(const name of ['原图1.png','截图.png']) {
          const {id}=ctx.file(name);
          assert.ok(args.prompt.includes('附图1] .inputs/'+id+'/'+name));
          assert.deepEqual(await readFile(join(args.cwd,'.inputs',id,name)),png);
        }
        return reply({verdict:'revise',note:'请修正明显偏色'});
      }
      assert.match(args.prompt,/明显偏色/);
      assert.match(args.inputImages[0],/原图2.png$/);
      return reply({verdict:'pass',note:'已直接核对新版'});
    }
    const drawing=kind==='art';
    if(drawing) {
      assert.equal(args.workerId,artist.id);
      assert.equal(args.threadId,artCount?'draw':undefined);
      await args.onThread('draw');
    } else assert.equal(args.threadId,undefined);
    const file=join(args.cwd,drawing?'原图'+(++artCount)+'.png':'截图.png');
    await writeFile(file,png);
    return {text:drawing?'概念图采用冷色调。':'实机截图。',imagePaths:[file]};
  });
  app.start('先交概念图和实机截图，由美术核对两者。');
  const room=await app.until('review');
  const artist=app.staff()[1].id;
  assert.equal(room.threads[artist],'draw');
  assert.equal(room.threads['visual:'+artist],'review');
  assert.equal(room.threads.host,'host');
  assert.deepEqual(room.reviews[artist].rejectedIds,[app.file('原图1.png').id,app.file('截图.png').id]);
  assert.deepEqual(room.reviews[artist].artifactIds,[app.file('原图2.png').id]);
});

test('an ambiguous submitted meeting turn is not automatically dispatched twice',async t=>{
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate') return reply(decision('dispatch','请设计出图',[assign(ctx.staff()[1],'art','绘图')]));
    throw Object.assign(new Error('提交后连接中断'),{unconfirmedTurn:true});
  });
  app.start('请画一幅画。');
  await app.until('failed');
  assert.deepEqual(app.calls,['coordinate','art']);
  assert.equal(app.rows('runs').at(-1).retriedBy,undefined);
});

test('after a worker failure the same meeting can retry without redoing prior work',async t=>{
  let plans=0,attempts=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind==='coordinate'){
      if(++plans===1)return reply(decision('dispatch','请编辑交付全文。',[assign(ctx.staff()[0],'work','写说明')]));
      return reply(decision('deliver','说明已备妥。',[],[ctx.file('说明.md').id]));
    }
    if(++attempts<=2) throw new Error('模拟临时故障');
    await writeFile(join(args.cwd,'说明.md'),'介绍文字');
    return {text:'说明已经写好。'};
  });
  app.start('请编辑写一份简短说明。');
  const failed=await app.until('failed');
  const run=app.rows('runs').find(r=>r.roomId===failed.id && r.status==='failed' && !r.retriedBy);
  assert.ok(run);
  await app.restart();
  app.act('run.retry',{runId:run.id});
  const ready=await app.until('review');
  assert.deepEqual(ready.resultArtifactIds,[app.file('说明.md').id]);
  assert.equal(attempts,3);assert.equal(plans,2);
});

test('instructions sent while the host is thinking replace its superseded assignment',async t=>{
  const started=Promise.withResolvers(), firstReply=Promise.withResolvers();
  let hostCalls=0,workers=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    if(kind!=='coordinate') {
      workers++;
      assert.match(args.prompt,/仅写一段/);
      return {text:'新方向的说明。'};
    }
    if(++hostCalls===1) {
      started.resolve();
      await firstReply.promise;
      return reply(decision('dispatch','按已撤回的方案制作图。',[assign(ctx.staff()[1],'art','绘制封面')]));
    }
    assert.match(args.prompt,/仅写一段/);
    const current=hostCalls===2?decision('dispatch','改用一段文字。',[assign(ctx.staff()[0],'work','仅写一段说明。')]):
      decision('deliver','员工已经回复说明。');
    return reply({...current,deliveryType:'conversation'});
  });
  app.start('请设计一张封面。');
  await started.promise;
  try {app.act('meeting.say',{text:'我改主意了。请执行编辑仅写一段说明。'});}
  finally {firstReply.resolve();}
  await app.until('review');
  assert.equal(workers,1);assert.ok(!app.calls.includes('art'));
});

test('a rejected version cannot be accepted by a premature delivery decision',async t=>{
  let hostCalls=0;
  const app=await fixture(t,async(kind,args,ctx)=>{
    const [writer,reviewer]=ctx.staff();
    if(kind==='work') {
      await writeFile(join(args.cwd,'条款.md'),'未校对条款。');
      return {text:'请复核。'};
    }
    if(kind==='review')return reply({verdict:'revise',note:'截止日期存在歧义，请重写。'});
    let next;
    if(++hostCalls===1)next=decision('dispatch','先写条款。',[assign(writer,'work','写活动条款')]);
    else if(hostCalls===2)next=decision('dispatch','核对条款。',[assign(reviewer,'review','核对日期',ctx.file('条款.md').id)]);
    else next=decision('deliver','提交未经修改的条款。',[],[ctx.file('条款.md').id]);
    next.reviewerIds=[reviewer.id];
    return reply(next);
  });
  app.start('让执行编辑写条款、美术设计复核，必须通过才交付。');
  const failed=await app.until('failed');
  assert.ok(failed.entries.some(e=>e.text.includes('日期存在歧义')));
  assert.throws(()=>app.act('meeting.accept',{revision:failed.revision}));
  assert.throws(()=>app.act('task.complete',{taskId:failed.taskId}));
  assert.ok(!app.file('条款.md').adopted);
});

test('a DeepSeek written response becomes an immutable text file for the next employee',async t=>{
  const statement='展览主题是河流。第三站介绍江豚。';
  let turns=0,issue;
  const app=await fixture(t,async(kind,args,ctx)=>{
    const [editor,,planner]=ctx.staff();
    if(kind==='coordinate'){
      if(++turns===1) return reply(decision('dispatch','项目策划先写出站点说明。',[assign(planner,'work','撰写说明，以文字交付。')]));
      if(turns===2){
        issue=ctx.rows('artifacts').find(a=>a.taskId===ctx.room().taskId && a.workerId===planner.id);
        assert.ok(issue,'API employee reply was not captured');
        assert.equal(issue.kind,'text');
        // The immutable handoff should survive subsequent workspace edits.
        await writeFile(join(planner.workspace,'Workspace',issue.name),'已改写，不属于会议已交付版本');
        return reply(decision('dispatch','编辑读取原始交付并汇总。',[assign(editor,'work','读取交接文件并提交导览。',issue.id)]));
      }
      return reply(decision('deliver','最终导览可验收。',[],[ctx.file('导览.md').id]));
    }
    if(args.workerId===planner.id) {assert.equal(args.engine,'deepseek');return {text:statement};}
    assert.equal(args.workerId,editor.id);
    const staged=join(args.cwd,'.inputs',issue.id,issue.name);
    assert.ok(args.prompt.includes(staged),'the model must receive the path');
    assert.equal(await readFile(staged,'utf8'),statement);
    await writeFile(join(args.cwd,'导览.md'),statement+'请沿蓝线参观。');
    return {text:'已根据项目策划的原版文字整理。'};
  },{deepseek:true});
  app.start('项目策划写站点说明，执行编辑收到原稿后写出最终展览导览。');
  const room=await app.until('review');
  assert.deepEqual(room.resultArtifactIds,[app.file('导览.md').id]);
});

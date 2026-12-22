import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createStore} from '../store.mjs';
import {createStudio} from '../studio.mjs';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const reply=value=>({text:JSON.stringify(value)});
const assign=(worker,instruction,kind='work',artifactIds=[])=>({workerId:worker.id,instruction,kind,artifactIds});

async function until(check,description) {
  for(let i=0;i<500;i++) {
    const result=check();
    if(result) return result;
    await delay(10);
  }
  assert.fail('等待超时：'+description);
}

// Each worker and each PM amendment must be released explicitly. In particular,
// the old worker can return late, after being asked to stop but before cleanup.
async function pair(t,{acceptSteer=true,review=false,managed=false}={}) {
  const dir=mkdtempSync(join(tmpdir(),'alaya-followup-'));
  let store=createStore(dir);
  const amendments=[],art=[],code=[];
  let plans=0,calls=0;
  const runs=()=>store.rows('runs');
  const artifacts=()=>store.rows('artifacts').filter(a=>a.taskId===room().taskId);
  const boot=()=>createStudio(store,{maxConcurrent:2,availability:()=>({codex:true}),runAgent:async args=>{
    calls++;
    const schema=args.outputSchema?.properties;
    if(schema?.changes) {
      const gate=Promise.withResolvers();
      amendments.push({...args,finish:gate.resolve});
      return gate.promise;
    }
    if(schema?.action) {
      plans++;
      const ids=artifacts().filter(a=>!store.get('runs',a.runId)?.superseded).map(a=>a.id);
      const decision={title:'准备上线',action:'dispatch',summary:'分别制作封面和登录页',deliveryType:'files',
        assignments:[],artifactIds:[],reviewerIds:[]};
      if(plans===1) {
        decision.assignments=[assign(artist,'制作红色封面'),assign(programmer,'开发登录页')];
        if(review) decision.assignments.push(assign(programmer,'补充登录说明'));
      } else if(review && plans===2) {
        decision.assignments=[assign(artist,'检查上线资料','review',ids)];
        decision.reviewerIds=[artist.id];
      } else {
        decision.action='deliver';
        decision.summary='提交验收';
        decision.artifactIds=ids;
      }
      return reply(decision);
    }
    if(schema?.verdict) return reply({verdict:'pass',note:'检查通过'});
    const gate=Promise.withResolvers();
    const current={...args,finish:gate.resolve,steered:[]};
    args.onSteer(async text=>{
      current.steered.push(text);
      if(acceptSteer instanceof Error) throw acceptSteer;
      if(typeof acceptSteer==='function') return acceptSteer(args.signal);
      return acceptSteer;
    });
    if(args.workerId===artist.id) {
      const path=join(args.cwd,'封面.md');
      current.before=readFileSync(path,'utf8');
      writeFileSync(path,'红色草稿');
      art.push(current);
      const result=await gate.promise;
      writeFileSync(path,result);
      return {text:result};
    }
    code.push(current);
    return {text:await gate.promise};
  }});
  let studio=boot();
  async function close() {
    studio.shutdown();
    for(const call of [...amendments,...art,...code]) call.finish('关闭测试');
    await until(()=>studio.idle(),'释放模拟员工');
    store.close();
  }
  async function restart() {
    await close();
    store=createStore(dir);
    studio=boot();
  }
  t.after(async()=>{
    await close();
    rmSync(dir,{recursive:true,force:true});
  });
  const act=(action,fields)=>studio.action({action,...fields});
  const {id:projectId,pmId}=act('project.create',{name:'会议追加',pm:{name:'主持人',engine:'codex'}});
  const hire=name=>act('worker.create',{projectId,name,role:name,engine:'codex'});
  const artist=hire('美术'),programmer=hire('程序');
  writeFileSync(join(artist.workspace,'Workspace','封面.md'),'开工前版本');
  const text='制作红色封面，开发登录页。';
  const meetingId=managed?act('chat.send',{workerId:pmId,mode:'new',text}).roomId
    :act('meeting.open',{projectId,text}).id;
  const room=()=>store.get('meetings',meetingId);
  const say=(text,artifactIds=[])=>managed
    ?act('chat.send',{workerId:pmId,mode:'append',taskId:room().parentId,text,artifactIds})
    :act('meeting.say',{meetingId,text,artifactIds});
  const image=(id=projectId)=>act('project.attach',{projectId:id,name:'参考.png',contentBase64:png});
  await until(()=>art.length && code.length,'两位员工并行开工');
  const first=runs().find(r=>r.workerId===artist.id);
  const change=(instruction,artifactIds=[],action='update')=>reply({
    summary:instruction || '取消封面制作',changes:[{runId:first.id,action,instruction,artifactIds}]
  });
  const amendment=async(index=0)=>{
    const call=await until(()=>amendments[index],'程序仍在执行时请 PM 判断新要求');
    assert.equal(call.readOnly,true);
    assert.equal(call.workerId,pmId);
    assert.ok(call.prompt.includes(first.id));
    return call;
  };
  const delivered=async()=>{
    code[0].finish('登录页完成');
    if(review) (await until(()=>code[1],'排队中的登录说明')).finish('说明完成');
    await until(()=>room().status==='review' && studio.idle(),'正常提交验收');
    return room();
  };
  return {room,say,image,first,runs,artifacts,art,code,get calls(){return calls;},amendment,change,delivered,act,restart,get store(){return store;}};
}

for(const managed of [false,true]) test((managed?'PM 工位':'会议室')+'追加文字时只通知目标工位，无需等待其他分工结束',async t=>{
  const app=await pair(t,{managed});
  const {art,code}=app;
  app.say('请把封面改成蓝色，登录照旧。');
  const pm=await app.amendment();
  assert.match(pm.prompt,/蓝色/);
  pm.finish(app.change('制作蓝色封面'));
  await until(()=>art[0].steered.length && !app.room().adjustmentId,'在原执行中收到调整');
  assert.match(art[0].steered[0],/蓝色/);
  assert.equal(art[0].signal.aborted,false);
  assert.equal(code[0].signal.aborted,false);
  art[0].finish('蓝色封面完成');
  await until(()=>app.room().entries.some(e=>e.role==='worker' && e.runId===app.first.id),'美术先交回新版本');
  const ready=await app.delivered();
  assert.equal(art.length,1);
  assert.equal(code.length,1);
  assert.deepEqual(code[0].steered,[]);
  assert.equal(ready.resultArtifactIds.length,2);
});

test('修改还在排队的分工时保留位置，不中断同一员工正在执行的工作',async t=>{
  const app=await pair(t,{review:true});
  const queued=app.runs().find(r=>r.status==='queued');
  app.say('登录说明改英文，开发和美术保持不变。');
  const pm=await app.amendment();
  pm.finish(reply({summary:'只更新说明',changes:[
    {runId:queued.id,action:'update',instruction:'编写英文登录说明',artifactIds:[]}
  ]}));
  await until(()=>!app.room().adjustmentId,'更新排队分工');
  const next=app.store.get('runs',queued.id);
  assert.equal(next.status,'queued');
  assert.equal(next.queueOrder,queued.queueOrder);
  assert.equal(next.displayPrompt,'编写英文登录说明');
  for(const call of [app.art[0],app.code[0]]) {
    assert.equal(call.signal.aborted,false);
    assert.deepEqual(call.steered,[]);
  }
  app.art[0].finish('红色封面完成');
  await app.delivered();
  assert.match(app.code[1].prompt,/编写英文登录说明/);
});

test('同轮美术已交稿时仍可立即改色，保留历史文件并从交付目录剔除旧稿',async t=>{
  const app=await pair(t);
  app.art[0].finish('旧红色封面已完成');
  const old=await until(()=>app.artifacts().find(a=>a.runId===app.first.id),'旧稿已登记');
  app.say('把封面换成蓝色，程序继续。');
  const pm=await app.amendment();
  pm.finish(app.change('制作蓝色封面'));
  const replacement=await until(()=>app.art[1],'程序还未结束时开始修改已交稿的封面');
  assert.equal(app.code[0].signal.aborted,false);
  assert.equal(replacement.before,'旧红色封面已完成');
  assert.match(replacement.prompt,/蓝色/);
  replacement.finish('新版蓝色封面');
  const ready=await app.delivered();
  assert.ok(app.artifacts().some(a=>a.id===old.id));
  assert.ok(!ready.resultArtifactIds.includes(old.id));
  const host=app.runs().findLast(r=>r.roomRole==='coordinator');
  assert.ok(!host.prompt.includes(old.id));
  assert.equal(ready.resultArtifactIds.length,2);
});

test('只读判断引用项目外文件或分工时，整条变更被拒绝，没有员工提前停止',async t=>{
  const app=await pair(t);
  const other=app.act('project.create',{name:'独立项目',pm:{name:'其他主持人',engine:'codex'}});
  const file=app.image(other.id);
  const stop={runId:app.first.id,action:'stop',instruction:'',artifactIds:[]};
  const programmer=app.runs().find(r=>r.workerId===app.code[0].workerId);
  const invalid=[
    {runId:programmer.id,action:'update',instruction:'使用参考图',artifactIds:[file.id]},
    {...stop,runId:file.runId}
  ];
  for(const [index,change] of invalid.entries()) {
    app.say('只调整登录页要求。');
    const pm=await app.amendment(index);
    assert.ok(!pm.prompt.includes(file.id));
    pm.finish(reply({summary:'越权调整',changes:[stop,change]}));
    await until(()=>!app.room().adjustmentId,'结束不合法的变更判断');
    assert.equal(app.room().entries.at(-1).role,'system');
    for(const call of [app.art[0],app.code[0]]) {
      assert.equal(call.signal.aborted,false);
      assert.deepEqual(call.steered,[]);
    }
    assert.deepEqual(app.room().activeRunIds,[app.first.id,programmer.id]);
  }
});

for(const withImage of [true,false]) {
  test((withImage?'追加参考图':'明确拒绝文本追加')+'时只替换美术，旧步骤退出并恢复文件后再开工',async t=>{
    const app=await pair(t,{acceptSteer:withImage});
    const {art,code,first}=app;
    const ids=withImage?[app.image().id]:[];
    app.say('改为蓝色封面',ids);
    const pm=await app.amendment();
    if(withImage) assert.ok(pm.prompt.includes(ids[0]));
    pm.finish(app.change('制作蓝色封面',ids));
    await until(()=>art[0].signal.aborted,'停止旧封面');
    assert.equal(art[0].steered.length,withImage?0:1);
    assert.equal(app.runs().find(r=>r.id===first.id).superseded,true);
    assert.equal(art.length,1);
    art[0].finish('迟到的旧版封面');
    const replacement=await until(()=>art[1],'程序仍在运行时，美术重新开工');
    assert.equal(replacement.before,'开工前版本');
    assert.match(replacement.prompt,/蓝色/);
    if(withImage) {
      assert.equal(replacement.inputImages.length,1);
      assert.equal(readFileSync(replacement.inputImages[0]).toString('base64'),png);
    }
    assert.equal(code[0].signal.aborted,false);
    assert.deepEqual(code[0].steered,[]);
    replacement.finish('蓝色封面完成');
    const ready=await app.delivered();
    assert.equal(art.length,2);
    assert.equal(code.length,1);
    const runs=app.runs().filter(r=>r.workerId===first.workerId);
    assert.equal(runs[1].kind,first.kind);
    assert.deepEqual(runs[1].artifactIds,ids);
    assert.equal(app.artifacts().some(a=>a.runId===first.id),false);
    assert.ok(app.artifacts().some(a=>a.runId===runs[1].id && ready.resultArtifactIds.includes(a.id)));
  });
}

test('查询进度不调用模型，不取消排队分工，也不清除审阅或待验收版本',async t=>{
  const app=await pair(t,{review:true});
  const query=()=>{
    const before=app.room(), runs=app.runs(), count=app.calls;
    const result=app.say('进度如何？');
    const response=result.entries.slice(before.entries.length);
    assert.deepEqual(response.map(e=>[e.role,e.informational]),[['user',true],['system',true]]);
    for(const key of ['revision','status','activeRunIds','reviews','reviewerIds','resultArtifactIds']) {
      assert.deepEqual(result[key],before[key],key);
    }
    assert.deepEqual(app.runs(),runs);
    assert.equal(app.calls,count);
    return response[1].text;
  };
  assert.ok(app.runs().some(r=>r.status==='queued'));
  const report=query();
  assert.match(report,/美术/);
  assert.match(report,/排队.*登录说明/);
  app.art[0].finish('红色封面完成');
  const ready=await app.delivered();
  assert.ok(ready.resultArtifactIds.length);
  assert.equal(ready.reviews[app.first.workerId].verdict,'pass');
  assert.match(query(),/验收/);
});

test('明确取消一项会议分工后不再重派，其他员工仍可提交成果',async t=>{
  const app=await pair(t);
  app.say('取消封面制作，继续登录页。');
  const pm=await app.amendment();
  pm.finish(app.change('',[],'stop'));
  await until(()=>app.art[0].signal.aborted,'停止封面制作');
  assert.equal(app.code[0].signal.aborted,false);
  app.art[0].finish('旧封面');
  const ready=await app.delivered();
  assert.equal(app.art.length,1);
  assert.equal(app.code.length,1);
  assert.equal(ready.resultArtifactIds.length,1);
  assert.equal(app.artifacts().some(a=>a.runId===app.first.id),false);
});

test('判断影响时重启，先恢复只读判断，不抢先执行旧要求，再恢复无关的工作',async t=>{
  const app=await pair(t);
  app.say('封面换成蓝色，程序继续。');
  const first=await app.amendment();
  await app.restart();
  const resumed=await app.amendment(1);
  assert.equal(first.signal.aborted,true);
  assert.match(resumed.prompt,/封面换成蓝色/);
  assert.equal(app.art.length,1);
  assert.equal(app.code.length,1);
  resumed.finish(app.change('制作蓝色封面'));
  const next=await until(()=>app.art[1],'重启后只做蓝色封面');
  assert.match(next.prompt,/蓝色/);
  next.finish('蓝色封面');
  (await until(()=>app.code[1],'恢复登录页开发')).finish('登录页完成');
  const ready=await app.delivered();
  assert.equal(ready.resultArtifactIds.length,2);
  assert.equal(app.art.length,2);
});

test('正在向员工发送调整时重启，未记下回执的要求不会自动重发',async t=>{
  const app=await pair(t,{acceptSteer:signal=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>resolve(true),{once:true});
  })});
  app.say('把封面换成蓝色。');
  (await app.amendment()).finish(app.change('制作蓝色封面'));
  await until(()=>app.art[0].steered.length,'执行端正在接收要求');
  await app.restart();
  assert.equal(app.room().status,'clarify');
  assert.equal(app.room().needsCheck,true);
  assert.ok(!app.room().adjustmentId);
  assert.ok(!app.runs().some(r=>['queued','running'].includes(r.status)));
  assert.ok(app.room().entries.some(e=>e.text.includes('无法确认追加要求是否送达')));
});

test('旧任务停止期间重启工作站，只启动新版任务，保留其他人已完成的交付',async t=>{
  const app=await pair(t,{acceptSteer:false});
  app.say('把封面换成蓝色，程序继续。');
  const pm=await app.amendment();
  pm.finish(app.change('制作蓝色封面'));
  await until(()=>app.art[0].signal.aborted,'旧封面正在退出');
  app.code[0].finish('登录页完成');
  const login=await until(()=>app.artifacts().find(a=>a.workerId===app.code[0].workerId),'程序提交成果');
  assert.equal(app.art.length,1);
  await app.restart();
  const next=await until(()=>app.art[1],'重启后按新要求开工');
  assert.equal(next.before,'开工前版本');
  assert.match(next.prompt,/蓝色/);
  assert.throws(()=>app.act('run.retry',{runId:app.first.id}),/替代/);
  next.finish('新版封面');
  const ready=await app.delivered();
  assert.equal(app.art.length,2);
  assert.equal(app.code.length,1);
  assert.ok(ready.resultArtifactIds.includes(login.id));
});

for(const lostReceipt of [true,false]) {
  test((lostReceipt?'追加回执丢失':'旧工位回滚失败')+'时保留其他工作，暂停改派并提示核查',async t=>{
    const app=await pair(t,{acceptSteer:lostReceipt?new Error('回执丢失'):false});
    if(!lostReceipt) t.mock.method(app.store,'rollbackRun',()=>{throw new Error('恢复文件失败');});
    app.say('改成蓝色封面。');
    const pm=await app.amendment();
    pm.finish(app.change('制作蓝色封面'));
    await until(()=>app.art[0].signal.aborted,'停止原分工');
    app.art[0].finish('当前封面');
    assert.equal(app.code[0].signal.aborted,false);
    app.code[0].finish('登录页已完成');
    await until(()=>app.room().status==='clarify','暂停并请求核查');
    assert.equal(app.art.length,1);
    assert.ok(app.room().entries.some(e=>e.role==='system' && /核查|核对/.test(e.text)));
    assert.ok(app.room().entries.some(e=>e.role==='worker' && e.workerId===app.code[0].workerId));
    assert.ok(!app.runs().some(r=>r.workerId===app.first.workerId && r.status==='queued'));
  });
}

test('连续更改颜色时，迟到的旧判断不生效，两次追加都交给最新一次判断',async t=>{
  const app=await pair(t);
  app.say('封面改成蓝色，保留白边。');
  const first=await app.amendment();
  app.say('封面最终改绿色。');
  first.finish(app.change('制作蓝色封面'));
  const latest=await app.amendment(1);
  assert.match(latest.prompt,/保留白边/);
  assert.match(latest.prompt,/最终改绿色/);
  latest.finish(app.change('制作绿色封面，保留白边'));
  await until(()=>app.art[0].steered.length && !app.room().adjustmentId,'最新调整送达');
  assert.equal(app.art[0].steered.length,1);
  assert.match(app.art[0].steered[0],/绿色/);
  assert.equal(app.art[0].signal.aborted,false);
  app.art[0].finish('绿色封面完成');
  await app.delivered();
  assert.equal(app.art.length,1);
  assert.equal(app.code.length,1);
});

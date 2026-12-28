import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {createStudio} from '../studio.mjs';
import {createStore} from '../store.mjs';
import {team} from './team.mjs';

async function wait(predicate){
  for(let i=0;i<350;i++){
    const out=predicate();
    if(out)return out;
    await sleep(10);
  }
  assert.fail('任务在预期时间内未进入目标状态');
}
function fixture(t,agent=async()=>({text:'已完成'})){
  const temp=mkdtempSync(join(tmpdir(),'alaya-desk-'));
  let db,studio;
  const calls=[];
  const ready={codex:true,gemini:true,deepseek:true};
  const open=()=>{
    db=createStore(temp);
    studio=createStudio(db,{runAgent:async args=>{calls.push(args);return agent(args,calls.length);},availability:()=>ready});
  };
  open();
  const close=async()=>{
    studio.shutdown();
    await wait(()=>studio.idle());
    db.close();
  };
  t.after(async()=>{await close();rmSync(temp,{recursive:true,force:true});});
  const project=team(studio,'游戏项目');
  const [pm,w,planner]=db.rows('workers');
  const act=(action,fields)=>studio.action({action,...fields});
  const chat=(text,fields={})=>act('chat.send',{workerId:w.id,text,...fields});
  return {project,pm,w,planner,act,chat,calls,ready,rows:k=>db.rows(k),get:(k,id)=>db.get(k,id),
    done:async()=>{await wait(()=>studio.idle() && !db.rows('runs').some(r=>r.status==='queued'));},
    restart:async()=>{await close();open();},get studio(){return studio;}};
}

test('电脑操作默认按任务申请，只能在本机 Codex 员工设置中明确开启自动批准',async t=>{
  const {act,project,pm,w,planner,get,restart}=fixture(t);
  const configure=fields=>act('worker.configure',{workerId:w.id,...fields});
  assert.equal(pm.computerUseAutoApprove,false);
  assert.equal(w.computerUseAutoApprove,false);
  assert.equal(planner.computerUseAutoApprove,undefined);
  const trusted=act('worker.create',{projectId:project.id,name:'测试',role:'验收',engine:'codex',computerUseAutoApprove:true});
  assert.equal(trusted.computerUseAutoApprove,true);
  for(const value of ['true','false',1,0,{},null]) {
    assert.throws(()=>configure({computerUseAutoApprove:value}),/自动批准电脑操作/);
  }
  assert.equal(configure({terminalSandbox:false}).computerUseAutoApprove,false);
  assert.equal(configure({computerUseAutoApprove:true}).computerUseAutoApprove,true);
  assert.equal(configure({terminalSandbox:true}).computerUseAutoApprove,true);
  await restart();
  assert.equal(get('workers',w.id).computerUseAutoApprove,true);
  assert.equal(get('workers',pm.id).computerUseAutoApprove,false);
  assert.equal(configure({computerUseAutoApprove:false}).computerUseAutoApprove,false);
  configure({computerUseAutoApprove:true});
  assert.equal(configure({engine:'gemini',computerUseAutoApprove:true}).computerUseAutoApprove,undefined);
  assert.equal(configure({engine:'codex'}).computerUseAutoApprove,false);
});

test('未指定经理无法建项，配置异常时只开放管理，PM 离职必须交给可用的同项目员工',async t=>{
  const {project,act,pm,w,planner,ready,get,rows}=fixture(t);
  assert.throws(()=>act('project.create',{name:'无效',pm:{engine:'deepseek',name:'PM',deepseek:{baseUrl:'bad'}}}));
  assert.equal(rows('projects').length,1);
  assert.equal(rows('workers').length,3);
  ready.codex=false;
  assert.throws(()=>act('chat.send',{workerId:planner.id,text:'你好'}),/项目经理/);
  const other=act('project.create',{name:'其他游戏',pm:{name:'PM',engine:'deepseek'}});
  for(const successorId of [null,pm.id,w.id,other.pmId]) assert.throws(()=>act('worker.dismiss',{workerId:pm.id,successorId}));
  assert.equal(get('projects',project.id).pmId,pm.id);
  assert.ok(!get('workers',pm.id).dismissedAt);
  act('worker.dismiss',{workerId:pm.id,successorId:planner.id});
  assert.equal(get('projects',project.id).pmId,planner.id);
  assert.ok(get('workers',pm.id).dismissedAt);
  assert.equal(rows('handovers').length,1);
});

test('直属任务按话题续接，归档后可用历史记录恢复，用户控制 PM 授权',async t=>{
  const ctx=fixture(t,async({threadId},n)=>({threadId:threadId||'topic'+n,text:'完成第'+n+'次'}));
  const {chat,done,act,calls,pm,rows,get,w}=ctx;
  chat('你好');await done();
  const a=chat('开发登录页面');await done();
  const b=chat('另外帮我开发注册页面');await done();
  assert.notEqual(a.taskId,b.taskId);
  chat('刚才的登录页面再增加一个注册按钮');await done();
  chat('你觉得体验怎么样？');await done();
  assert.deepEqual(calls.map(c=>c.threadId??null),[null,null,null,'topic2','topic1']);
  const task=act('task.complete',{taskId:a.taskId});
  assert.ok(task.archivedAt);
  assert.ok(existsSync(join(w.workspace,'Tasks',task.id,'SUMMARY.md')));
  await ctx.restart();
  act('task.resume',{taskId:a.taskId});
  chat('再改成蓝色');await done();
  assert.equal(calls.at(-1).threadId,'topic2');
  assert.ok(calls.every(c=>c.workerId!==pm.id));
  assert.equal(rows('meetings').length,0);
  assert.equal(get('tasks',a.taskId).status,'review');
  assert.throws(()=>chat('越权追加',{workerId:pm.id,taskId:b.taskId,mode:'append'}));
  assert.equal(rows('meetings').length,0);
});
test('追加按到达顺序注入活动轮次，CLI 拒收时同一话题继续，允许撤回',async t=>{
  const gate=Promise.withResolvers(),steered=[];
  const {chat,done,rows,calls,get,act}=fixture(t,async({onSteer,onThread},n)=>{
    if(n===1) {
      onThread('active');
      onSteer(async value=>{steered.push(value);return steered.length===1;});
      await gate.promise;
    }
    return {text:'中间结果'};
  });
  const run=chat('开发界面');
  try {
    await wait(()=>calls.length===1);
    const send=text=>chat(text,{taskId:run.taskId,mode:'append'});
    send('加一个按钮');
    await wait(()=>rows('messages').some(m=>m.delivery==='sent'));
    send('改为绿色');
    await wait(()=>steered.length===2);
    const last=send('这一条撤回');
    act('message.withdraw',{messageId:last.messageId});
    assert.throws(()=>act('task.complete',{taskId:run.taskId}));
  } finally {gate.resolve();}
  await done();
  assert.equal(calls.length,2);
  assert.equal(calls.at(-1).threadId,'active');
  assert.match(calls[1].prompt,/改为绿色/);
  assert.doesNotMatch(calls[1].prompt,/这一条撤回/);
  assert.deepEqual(rows('messages').filter(m=>m.delivery).map(m=>m.delivery),['processed','processed','withdrawn']);
  assert.equal(get('tasks',run.taskId).status,'review');
});

test('Codex 终端沙箱按员工和派单保存，修改后不影响运行中、同轮追加和排队任务',async t=>{
  const gate=Promise.withResolvers();
  const ctx=fixture(t,async(args,n)=>{
    if(n===1) await gate.promise;
    return {text:'已完成'};
  });
  const {chat,act,get,w,pm,done,calls}=ctx;
  const configure=fields=>act('worker.configure',{workerId:w.id,...fields});
  assert.equal(w.terminalSandbox,true);
  assert.throws(()=>configure({terminalSandbox:'false'}),/终端沙箱/);
  try {
    const first=chat('测试脚本',{mode:'new',terminalSandbox:false});
    await wait(()=>calls.length);
    const queued=chat('检查目录',{mode:'new'});
    configure({terminalSandbox:false});
    configure({timeBudget:'standard'});
    assert.equal(get('workers',w.id).terminalSandbox,false);
    assert.equal(get('workers',pm.id).terminalSandbox,true);
    assert.equal(get('runs',first.id).terminalSandbox,true);
    assert.equal(get('runs',queued.id).status,'queued');
    assert.equal(get('runs',queued.id).terminalSandbox,true);
    chat('补充细节',{taskId:first.taskId,mode:'append'});
    assert.equal(calls[0].signal.aborted,false);
  } finally {gate.resolve();}
  await done();
  assert.deepEqual(calls.map(call=>call.terminalSandbox),[true,true,true]);
  await ctx.restart();
  const off=chat('新任务',{mode:'new'});
  assert.equal(off.terminalSandbox,false);
  await done();
  assert.equal(calls.at(-1).terminalSandbox,false);
  configure({terminalSandbox:true});
  chat('下一项',{mode:'new'});
  await done();
  assert.equal(calls.at(-1).terminalSandbox,true);
});

test('挂起会回滚未交付的文件，恢复用新快照，队首和未送达要求在重启后保留',async t=>{
  const ctx=fixture(t,async({signal,cwd},n)=>{
    if(n===1){
      writeFileSync(join(cwd,'partial.txt'),'临时');
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    }
    return {text:'成功'};
  });
  const {chat,calls,act,done,get,w}=ctx;
  const r=chat('开发界面');
  await wait(()=>calls.length);
  const b=chat('第二件任务',{mode:'new'});
  const c=chat('第三件任务',{mode:'new'});
  act('run.top',{runId:c.id});
  chat('加上徽章',{mode:'append',taskId:b.taskId});
  act('run.pause',{runId:r.id});
  await done();
  assert.equal(get('runs',r.id).status,'paused');
  assert.equal(existsSync(join(w.workspace,'Workspace','partial.txt')),false);
  assert.match(calls[1].prompt,/第三件任务/);
  assert.match(calls[2].prompt,/第二件任务[\s\S]*加上徽章/);
  const extra=chat('这次用黑色',{mode:'append',taskId:r.taskId});
  await ctx.restart();
  const next=act('run.resume',{runId:r.id});
  await done();
  assert.notEqual(next.id,r.id);
  assert.equal(get('runs',next.id).status,'completed');
  assert.match(calls.at(-1).prompt,/这次用黑色/);
  assert.equal(get('messages',extra.messageId).delivery,'processed');
});

test('协助请求必须审批，重启后仍保留，PM 只收到获批范围，成果返回原员工',async t=>{
  let round=0;
  const ctx=fixture(t,async({workerId,prompt,outputSchema},n)=>{
    if(n===1) return {text:'需要一张图标。\n<support-request>请协助整理图标说明</support-request>',threadId:'owner'};
    if(outputSchema?.properties?.action) {
      round++;
      return {text:JSON.stringify({title:'图标说明',summary:'完成图标说明',action:round===1?'dispatch':'deliver',
        deliveryType:'conversation',artifactIds:[],reviewerIds:[],assignments:round===1?[{workerId:ctx.planner.id,kind:'work',instruction:'提供图标建议',artifactIds:[]}]:[]})};
    }
    if(workerId===ctx.planner.id)return {text:'采用星形图标'};
    return {text:'主界面已做好'};
  });
  const {chat,done,rows,get,act,pm,w,calls}=ctx;
  const r=chat('开发我的私人登录界面');
  await done();
  const a=rows('approvals')[0];
  assert.equal(a.kind,'support');
  assert.equal(rows('meetings').length,0);
  assert.equal(calls.length,1);
  await ctx.restart();
  assert.equal(get('approvals',a.id).status,'pending');
  const extra=chat('加大按钮',{mode:'append',taskId:r.taskId});
  act('approval.resolve',{approvalId:a.id,approved:true});
  assert.throws(()=>act('approval.resolve',{approvalId:a.id,approved:true}));
  await done();
  assert.equal(calls[1].workerId,pm.id);
  assert.doesNotMatch(calls[1].prompt,/私人登录界面/);
  assert.match(calls[1].prompt,/协助整理图标说明/);
  assert.equal(calls.at(-1).workerId,w.id);
  assert.equal(calls.at(-1).threadId,'owner');
  assert.match(calls.at(-1).prompt,/星形图标/);
  assert.match(calls.at(-1).prompt,/加大按钮/);
  assert.equal(get('messages',extra.id).delivery,'processed');
  assert.equal(get('tasks',r.taskId).ownerId,w.id);
  assert.equal(get('tasks',r.taskId).status,'review');
  act('task.complete',{taskId:r.taskId});
  assert.equal(rows('meetings')[0].status,'completed');
});

test('PM 直接收单时自动拆分派发，交付等待用户验收',async t=>{
  const ctx=fixture(t,async(args,n)=>{
    if(n===2)return {text:'成功'};
    return {text:JSON.stringify({title:'测试分配',summary:'汇总',action:n===1?'dispatch':'deliver',
      deliveryType:'conversation',artifactIds:[],reviewerIds:[],assignments:n===1?[{workerId:ctx.w.id,kind:'work',instruction:'测试玩法',artifactIds:[]}]:[]})};
  });
  ctx.chat('帮我测试新版本',{workerId:ctx.pm.id});
  await ctx.done();
  const task=ctx.rows('tasks').find(t=>t.mode==='managed');
  assert.equal(task.status,'review');
  assert.deepEqual(ctx.calls.map(c=>c.workerId),[ctx.pm.id,ctx.w.id,ctx.pm.id]);
  ctx.act('meeting.accept',{meetingId:task.meetingId,revision:1});
  assert.ok(ctx.get('tasks',task.id).archivedAt);
});

test('PM 工位追加的附件随本次发言交接，保留先前授权',async t=>{
  const ctx=fixture(t,async()=>({text:JSON.stringify({title:'对照',summary:'请确认',action:'ask'})}));
  const attach=name=>ctx.act('project.attach',{projectId:ctx.project.id,name,contentBase64:'YQ=='}).id;
  const first=attach('旧版.md'),second=attach('新版.md');
  ctx.chat('整理旧版',{workerId:ctx.pm.id,mode:'new',artifactIds:[first]});
  await ctx.done();
  const task=ctx.rows('tasks').find(t=>t.mode==='managed');
  ctx.chat('对照新版',{workerId:ctx.pm.id,mode:'append',taskId:task.id,artifactIds:[second]});
  await ctx.done();
  const room=ctx.get('meetings',task.meetingId);
  assert.deepEqual(room.inputIds,[first,second]);
  assert.deepEqual(room.entries.filter(e=>e.role==='user').map(e=>e.artifactIds),[[first],[second]]);
});

test('含附件的消息不会被进度查询和暂停快捷操作吞掉',async t=>{
  const ctx=fixture(t);
  const file=ctx.act('project.attach',{projectId:ctx.project.id,name:'进度.md',contentBase64:'YQ=='});
  for(const text of ['进度如何？','暂停当前任务']) {
    const run=ctx.chat(text,{artifactIds:[file.id]});
    assert.deepEqual(run.artifactIds,[file.id]);
    await ctx.done();
    assert.ok(ctx.calls.at(-1).prompt.includes(file.id));
  }
});

test('工位忙碌时可上传和追加，文件不会混入员工产物，图片以原文件送达',async t=>{
  const gate=Promise.withResolvers();
  const {project,w,act,chat,calls,done,rows,get}=fixture(t,async(_,n)=>{
    if(n===1) await gate.promise;
    return {text:'已处理'};
  });
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
  const attach=(name,contentBase64)=>act('project.attach',{projectId:project.id,workerId:w.id,name,contentBase64});
  const run=chat('制作海报');
  let image,doc,extra;
  try {
    await wait(()=>calls.length);
    image=attach('原稿.png',png);
    doc=attach('补充$imagegen.pdf',Buffer.from('文件原文').toString('base64'));
    assert.equal(existsSync(join(calls[0].cwd,image.name)),false);
    assert.equal(existsSync(join(calls[0].cwd,'.inputs',doc.id,doc.name)),false);
    assert.throws(()=>act('project.import',{projectId:project.id,workerId:w.id,name:'旧导入.md',contentBase64:'YQ=='}),/空闲/);
    extra=chat('参考原稿',{mode:'append',taskId:run.taskId,artifactIds:[image.id,doc.id]});
  } finally {gate.resolve();}
  await done();
  assert.equal(calls.length,2);
  const {cwd,prompt,inputImages}=calls[1];
  assert.deepEqual(inputImages,[join(cwd,'.inputs',image.id,image.name)]);
  assert.equal(readFileSync(inputImages[0]).toString('base64'),png);
  assert.doesNotMatch(prompt,/\$imagegen/);
  assert.ok(prompt.includes(doc.id));
  assert.equal(readFileSync(join(cwd,'.inputs',doc.id,doc.name),'utf8'),'文件原文');
  assert.equal(get('messages',extra.messageId).delivery,'processed');
  assert.equal(rows('artifacts').filter(a=>a.runId===run.id).length,0);
});

test('分类请求只用员工自身能力，不给分类器派发权，低置信度请用户判断',async t=>{
  const ctx=fixture(t,async({readOnly})=>({text:readOnly?'{"mode":"collaborate","confidence":1}':'已完成'}));
  ctx.act('worker.configure',{workerId:ctx.w.id,terminalSandbox:false});
  ctx.chat('开发界面');
  await ctx.done();
  const data={action:'chat.send',workerId:ctx.w.id,text:'这里的事情'};
  const route=await ctx.studio.classify(data);
  assert.equal(route.mode,'choose');
  assert.equal(ctx.calls.at(-1).workerId,ctx.w.id);
  assert.ok(ctx.calls.at(-1).readOnly);
  const prompt=ctx.studio.action(data,route);
  assert.equal(prompt.choices.length,1);
  assert.equal(ctx.rows('meetings').length,0);
});

test('游戏题材、否定或咨询不授权 PM，明确协作只发给 PM 一次',async t=>{
  const ctx=fixture(t,async({outputSchema})=>({text:outputSchema?.properties.action?
    JSON.stringify({title:'计划',summary:'需要哪些文件？',action:'ask'}):'完成'}));
  ctx.act('worker.configure',{workerId:ctx.pm.id,terminalSandbox:false});
  for(const text of ['开发一个多人协作游戏','不允许协作，自己做','能否找美术协助？','研究多人协作模式']) {
    const r=ctx.chat(text);
    if(r.choices) ctx.chat(text,{mode:'new'});
    await ctx.done();
  }
  assert.equal(ctx.rows('meetings').length,0);
  ctx.chat('你和美术一起完成登录页面');
  await ctx.done();
  assert.equal(ctx.rows('meetings').length,1);
  assert.equal(ctx.calls.at(-1).workerId,ctx.pm.id);
  assert.equal(ctx.calls.at(-1).readOnly,true);
});

test('DeepSeek 连续补充保留先前输入，独立任务不携带上个任务的记录',async t=>{
  const gates=[Promise.withResolvers(),Promise.withResolvers()];
  const ctx=fixture(t,async(_,n)=>{if(n<3) await gates[n-1].promise;return {text:'已执行'};});
  const send=(text,fields)=>ctx.chat(text,{workerId:ctx.planner.id,...fields});
  const task=send('编写操作说明');
  try {
    for(const [index,text] of ['包含手柄','添加键盘快捷键'].entries()) {
      await wait(()=>ctx.calls.length===index+1);
      send(text,{mode:'append',taskId:task.taskId});
      gates[index].resolve();
    }
  } finally {for(const g of gates)g.resolve();}
  await ctx.done();
  assert.equal(ctx.calls.length,3);
  assert.match(ctx.calls[2].prompt,/包含手柄[\s\S]*添加键盘快捷键/);
  send('撰写剧情',{mode:'new'});
  await ctx.done();
  assert.doesNotMatch(ctx.calls[3].prompt,/手柄|快捷键/);
});

test('明确的混合消息同时追加原任务和创建独立排队任务',async t=>{
  const ctx=fixture(t);
  const first=ctx.chat('开发设置页面');
  await ctx.done();
  const change=ctx.chat('背景改成蓝色，另外帮我设计一个背包');
  assert.equal(change.taskId,first.taskId);
  assert.equal(change.related.length,1);
  assert.notEqual(change.related[0],first.taskId);
  await ctx.done();
  assert.doesNotMatch(ctx.calls[1].prompt,/背包/);
  assert.doesNotMatch(ctx.calls[2].prompt,/蓝色/);
});

test('运行中追加回执丢失时不自动重放，用户核查后可手动重试',async t=>{
  const gate=Promise.withResolvers();
  const ctx=fixture(t,async({onSteer},n)=>{
    if(n===1) {
      onSteer(async()=>{throw new Error('timeout');});
      await gate.promise;
    }
    return {text:'完成'};
  });
  const r=ctx.chat('制作片头');
  try {
    await wait(()=>ctx.calls.length);
    ctx.chat('调整时长',{mode:'append',taskId:r.taskId});
    await wait(()=>ctx.rows('messages').some(m=>m.delivery==='failed'));
  } finally { gate.resolve(); }
  await ctx.done();
  assert.equal(ctx.calls.length,1);
  assert.equal(ctx.get('runs',r.id).status,'failed');
  ctx.act('run.retry',{runId:r.id});
  await ctx.done();
  assert.match(ctx.calls[1].prompt,/调整时长/);
});

test('协助审批不能重复打开另一场会议，取消未执行的协助后原工位可继续',async t=>{
  const gate=Promise.withResolvers();
  const ctx=fixture(t,async({workerId},n)=>{
    if(workerId===ctx.pm.id)await gate.promise;
    return {text:n===1?'等待协助。<support-request>需要音效建议</support-request>':'完成'};
  });
  const t1=ctx.chat('开发设置页');
  await ctx.done();
  const a=ctx.rows('approvals')[0];
  assert.throws(()=>ctx.chat('找员工协助',{mode:'collaborate',taskId:t1.taskId}),/申请/);
  try {
    ctx.chat('你好',{mode:'chat',workerId:ctx.pm.id});
    await wait(()=>ctx.calls.length===2);
    ctx.act('approval.resolve',{approvalId:a.id,approved:true});
    const r=ctx.rows('runs').find(run=>run.roomRole==='coordinator');
    assert.equal(r.status,'queued');
    ctx.act('run.cancel',{runId:r.id});
    assert.equal(ctx.get('tasks',t1.taskId).status,'failed');
  } finally { gate.resolve(); }
  await ctx.done();
  ctx.chat('自行完成',{mode:'append',taskId:t1.taskId});
  await ctx.done();
  assert.equal(ctx.get('tasks',t1.taskId).status,'review');
  assert.throws(()=>ctx.act('meeting.say',{meetingId:ctx.rows('meetings')[0].id,text:'重启'}));
});


test('任务成员决定路由，单人直发、多人仅向名单分配，移除和归档保留交付',async t=>{
  const ctx=fixture(t,async ({prompt})=>{
    if(prompt.includes('可用员工：')) {
      if(ctx.calls.length>4) return {text:JSON.stringify({title:'联合任务',summary:'等待',action:'ask'})};
      assert.ok(prompt.includes(ctx.w.id));
      return {text:JSON.stringify({title:'联合任务',summary:'分工',action:'dispatch',assignments:[{workerId:ctx.w.id,kind:'work',instruction:'补充资料',artifactIds:[]}],reviewerIds:[],artifactIds:[]})};
    }
    return {text:'成果'};
  });
  const {act,w,pm,planner,project,done,get,rows}=ctx;
  const m=act('meeting.open',{projectId:project.id,text:'目标',memberIds:[w.id]});
  const read=()=>get('meetings',m.id);
  const members=ids=>act('task.members',{meetingId:m.id,revision:read().revision,memberIds:ids});
  await done();
  assert.equal(read().status,'review');
  assert.deepEqual(rows('runs').map(r=>r.workerId),[w.id]);
  assert.throws(()=>members([w.id,w.id]));
  members([]);
  assert.throws(()=>act('meeting.say',{meetingId:m.id,text:'等等'}));
  assert.throws(()=>members([pm.id]),/PM 常驻/);
  assert.throws(()=>members([pm.id,w.id]),/PM 常驻/);
  members([w.id]);
  act('meeting.say',{meetingId:m.id,text:'继续做'});
  await done();
  assert.equal(rows('runs').at(-1).kind,'room-work');
  act('meeting.accept',{meetingId:m.id,revision:read().revision});
  act('task.reopen',{meetingId:m.id,revision:read().revision});
  members([w.id,planner.id]);
  act('meeting.say',{meetingId:m.id,text:'两个人继续'});
  await wait(()=>rows('runs').length>=4);
  assert.equal(rows('runs')[2].workerId,pm.id);
  assert.equal(rows('runs')[2].kind,'room-coordinate');
  assert.equal(rows('runs')[3].workerId,w.id);
});
test('历史聊天按需接续，不调模型、不重复导入，旧消息仍在',async t=>{
  const {chat,act,done,w,rows}=fixture(t);
  await chat('你好',{mode:'chat'});await done();
  const task=chat('做一份清单',{mode:'new'});await done();
  for(const ref of [{workerId:w.id},{taskId:task.taskId}]){
    const room=act('task.importHistory',ref);
    assert.equal(room.entries.length,2);
    assert.deepEqual(room.memberIds,[w.id]);
    assert.equal(act('task.importHistory',ref).id,room.id);
  }
  assert.equal(rows('runs').length,2);
  assert.equal(rows('messages').length,4);
});

test('单人任务可在 PM 离线时执行，多人仍需可用 PM',async t=>{
  const {project,ready,w,planner,act,done,rows}=fixture(t);
  ready.codex=false;
  const args={projectId:project.id,text:'整理清单'};
  act('meeting.open',{...args,memberIds:[planner.id]});
  await done();
  assert.equal(rows('meetings')[0].status,'review');
  assert.throws(()=>act('meeting.open',{...args,memberIds:[planner.id,w.id]}),/项目经理/);
  assert.equal(rows('runs').length,1);
});

test('原协助会议合并工位文件，加入第二人后原员工也可接单',async t=>{
  let plans=0;
  const ctx=fixture(t,async({outputSchema,cwd})=>{
    if(outputSchema?.properties?.action) {
      plans++;
      return {text:JSON.stringify({title:'UI',summary:'等待',action:plans===2?'dispatch':'ask',
        assignments:plans===2?[{workerId:ctx.w.id,kind:'work',instruction:'核对参考',artifactIds:[ctx.rows('artifacts')[0].id]}]:[]})};
    }
    if(!plans) writeFileSync(join(cwd,'style.txt'),'A+C');
    return {text:plans?'已核对':'已完成<support-request>设计 UI</support-request>'};
  });
  const {chat,done,act,get,w,planner,rows}=ctx;
  const r=chat('制作风格稿',{mode:'new'});
  await done();
  act('approval.resolve',{approvalId:rows('approvals')[0].id,approved:true});
  await done();
  const old=rows('meetings')[0];
  const room=act('task.importHistory',{taskId:r.taskId});
  assert.equal(room.id,old.id);
  assert.equal(room.inputIds.length,1);
  assert.equal(room.assistance,false);
  assert.equal(get('tasks',r.taskId).convertedRoomId,room.id);
  act('task.members',{meetingId:room.id,revision:room.revision,memberIds:[w.id,planner.id]});
  act('meeting.say',{meetingId:room.id,text:'请核对风格'});
  await done();
  assert.equal(rows('meetings').length,1);
  assert.equal(rows('runs').find(r=>r.kind==='room-work')?.workerId,w.id);
  assert.ok(ctx.calls[2].prompt.includes('style.txt'));
});

test('单人执行中换人并追加，原员工收尾后由新成员单独接续',async t=>{
  const gate=Promise.withResolvers();
  const ctx=fixture(t,async (_,n)=>{if(n===1)await gate.promise;return {text:'交付'}});
  const {project,planner,w,act,done,rows,calls}=ctx;
  const m=act('meeting.open',{projectId:project.id,text:'初稿',memberIds:[w.id]});
  await wait(()=>calls.length);
  try {
    act('task.members',{meetingId:m.id,memberIds:[planner.id],revision:m.revision});
    assert.throws(()=>act('meeting.say',{meetingId:m.id,text:'旧消息',revision:m.revision}),/更新/);
    act('meeting.say',{meetingId:m.id,text:'补充检查'});
  } finally { gate.resolve(); }
  await done();
  assert.deepEqual(rows('runs').map(r=>r.workerId),[w.id,planner.id]);
  assert.match(calls[1].prompt,/补充检查/);
  assert.equal(rows('meetings')[0].status,'review');
});

test('移除唯一执行人并停止分工，任务保留历史而不安排 PM',async t=>{
  const ctx=fixture(t,async({signal})=>{
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    signal.throwIfAborted();
  });
  const {project,w,act,calls,done,rows}=ctx;
  const m=act('meeting.open',{projectId:project.id,text:'保留目标',memberIds:[w.id]});
  await wait(()=>calls.length);
  act('task.members',{meetingId:m.id,revision:m.revision,memberIds:[],stopId:w.id});
  await done();
  const room=rows('meetings')[0];
  assert.equal(room.status,'clarify');
  assert.deepEqual(room.activeRunIds,[]);
  assert.equal(room.entries[0].text,'保留目标');
  assert.equal(calls.length,1);
});

test('PM 不能把工作交给任务名单外的项目员工',async t=>{
  const ctx=fixture(t,async()=>({text:JSON.stringify({title:'核对',summary:'分配',action:'dispatch',
    assignments:[{workerId:ctx.planner.id,kind:'work',instruction:'越界分工',artifactIds:[]}]})}));
  const {project,w,act,done,rows}=ctx;
  const second=act('worker.create',{projectId:project.id,name:'测试',role:'检查',engine:'codex'});
  act('meeting.open',{projectId:project.id,text:'核对',memberIds:[w.id,second.id]});
  await done();
  assert.equal(rows('meetings')[0].status,'failed');
  assert.ok(rows('runs').every(r=>r.roomRole==='coordinator'));
});

test('项目任务树支持嵌套、排序、归档、恢复与旧记录接续，拒绝循环和跨项目引用',async t=>{
  const ctx=fixture(t);
  const {project,w,pm,act,get,chat,done,rows}=ctx;
  const projectId=project.id;
  const tree=()=>get('projects',projectId).taskTree||{revision:0,nodes:[]};
  const edit=(op,fields={})=>act('task.tree',{op,projectId,revision:tree().revision,...fields});
  const task=chat('美术整理',{mode:'new'});
  await done();
  const key='desk-'+task.taskId;
  const parent=edit('create',{name:'美术'}).key;
  const child=edit('create',{parent,name:'场景'}).key;
  assert.throws(()=>edit('move',{key:parent,parent:child}),/子分组/);
  assert.throws(()=>edit('move',{key,parent:'missing'}),/不存在/);
  assert.throws(()=>edit('move',{key,revision:0}),/已更新/);
  const other=act('project.create',{name:'其他',pm:{name:'PM',engine:'codex'}});
  assert.throws(()=>act('task.tree',{projectId:other.id,op:'archive',key,revision:0}),/当前项目/);
  edit('move',{key,parent:child});
  const room=act('task.importHistory',{taskId:task.taskId});
  assert.equal(room.treeKey,key);
  const otherRoom=act('meeting.open',{projectId,text:'界面',memberIds:[w.id]});
  await done();
  edit('move',{key:otherRoom.id,parent:child,anchor:key});
  assert.deepEqual(tree().nodes.filter(n=>n.parent===child).map(n=>n.key),[otherRoom.id,key]);
  edit('archive',{key});
  assert.throws(()=>edit('remove',{key:child}),/移出/);
  await ctx.restart();
  assert.ok(get('tasks',room.taskId).archivedAt);
  edit('restore',{key});
  assert.equal(tree().nodes.find(n=>n.key===key).parent,child);
  edit('archive',{key});
  edit('archive',{key:otherRoom.id});
  assert.throws(()=>edit('remove',{key:parent}),/子分组/);
  edit('remove',{key:child});
  assert.ok(!tree().nodes.some(n=>n.key===child || n.parent===child));
  for(const id of [room.taskId,otherRoom.taskId]) assert.ok(get('tasks',id).archivedAt);
  edit('restore',{key});
  assert.equal(tree().nodes.find(n=>n.key===key).parent,parent);
  assert.throws(()=>edit('remove',{key:parent}),/移出/);
  edit('archive',{key});
  edit('remove',{key:parent});
  await ctx.restart();
  assert.ok(get('tasks',room.taskId).archivedAt);
  edit('restore',{key});
  assert.equal(tree().nodes.find(n=>n.key===key).parent,'');
  assert.ok(get('tasks',otherRoom.taskId).archivedAt);
  assert.equal(get('meetings',room.id).status,'clarify');
  assert.equal(rows('runs').length,2);
  assert.throws(()=>act('meeting.open',{projectId,text:'错误',memberIds:[pm.id]}),/PM 常驻/);
});

test('原工位验收后从归档接续，文本交付和后续验收保留在同一历史中',async t=>{
  const ctx=fixture(t,async(_,n)=>({text:'完成版本'+n}));
  const {project,act,chat,get,calls,done}=ctx;
  const {taskId}=chat('编写说明',{mode:'new'});
  await done();
  const first=act('task.complete',{taskId}).deliveries[0];
  const edit=op=>act('task.tree',{projectId:project.id,op,key:'desk-'+taskId,revision:get('projects',project.id).taskTree?.revision||0});
  if(!get('tasks',taskId).archivedAt) edit('archive');
  const {meetingId}=edit('restore');
  const room=()=>get('meetings',meetingId);
  assert.equal(room().originTaskId,taskId);
  assert.equal(calls.length,1);
  assert.equal(room().entries.find(e=>e.id===first.reportEntryId).text,'完成版本1');
  act('meeting.say',{meetingId,text:'再写一版'});
  await done();
  act('meeting.accept',{meetingId,revision:room().revision});
  const history=get('tasks',room().taskId).deliveries;
  assert.deepEqual(history[0],first);
  assert.equal(history[1].number,2);
  assert.equal(room().entries.find(e=>e.id===history[1].reportEntryId).text,'完成版本2');
  assert.deepEqual(history[1].artifactIds,room().resultArtifactIds);
});

import {team,lead} from './team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { createServer } from '../server.mjs';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn) {
  for (let i=0;i<150;i++) { const result=await fn(); if(result) return result; await delay(15); }
  assert.fail('状态未在预期时间内出现');
}
async function fixture(t,agent,availability=()=>({codex:true,deepseek:true,model:'test'})) {
  const dataDir=await mkdtemp(join(tmpdir(),'alaya-http-'));
  const app=createServer({dataDir,agent,availability});
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+app.server.address().port;
  t.after(async()=>{await app.close();await rm(dataDir,{recursive:true,force:true});});
  const post=(action,body={})=>fetch(base+'/api/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,...body})});
  const act=async(action,body)=>{const r=await post(action,body);const value=await r.json();assert.equal(r.status,200,JSON.stringify(value));return value;};
  const state=()=>app.studio.state();
  team(app.studio,'协作测试');
  return {...app,base,post,act,state};
}

test('首次启动和空库重启均不生成数据，新建项目必须同时创建项目经理',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'alaya-empty-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const open=()=>createServer({dataDir,availability:()=>({}),agent:async()=>assert.fail('不应派发任何任务')});
  const checkEmpty=(app,tables)=>{
    for(const table of tables) assert.deepEqual(app.store.rows(table),[],table);
  };
  const activity=['tasks','runs','messages','artifacts','approvals','meetings','events','requests','deepseek'];
  let app=open();
  try {
    checkEmpty(app,['projects','workers',...activity]);
    await app.close();
    app=open();
    checkEmpty(app,['projects','workers',...activity]);
    assert.throws(()=>app.studio.action({action:'project.create',name:'未指定PM'}),/项目经理/);
    const project=app.studio.action({action:'project.create',name:'我的项目',pm:lead});
    await app.close();
    app=open();
    assert.deepEqual(app.store.rows('projects').map(p=>p.name),['我的项目']);
    assert.deepEqual(app.store.rows('workers').map(w=>w.id),[project.pmId]);
    checkEmpty(app,activity);
  } finally {await app.close();}
});

test('Gemini 可主持会议，工位会话与主持会话独立，CLI 出图仍限 Codex',async t=>{
  const calls=[];
  const {act,post,state}=await fixture(t,async options=>{
    const {engine,model,threadId,outputSchema}=options;
    const host=!!outputSchema?.properties?.action;
    calls.push({engine,model,threadId,host});
    return host ? {text:JSON.stringify({action:'ask',title:'排版',summary:'需要哪种版式？',reviewerIds:[]}),threadId:'host'} :
      {text:'已收到',threadId:'chat'};
  },()=>({gemini:true,codex:false,deepseek:false}));
  const projectId=state().projects[0].id;
  const model='gemini-4-carbon', engine='gemini';
  const {id:workerId}=await act('worker.create',{projectId,engine,name:'排版师',role:'排版',model});
  await act('project.configure',{projectId,pmId:workerId});
  await act('chat.send',{workerId,text:'请熟悉排版要求'});
  await waitFor(()=>state().workers.find(w=>w.id===workerId).threadId==='chat');
  const {id:meetingId}=await act('meeting.open',{projectId,text:'请讨论版式'});
  await waitFor(()=>state().meetings[0].status==='clarify');
  await act('meeting.say',{meetingId,text:'请再提一个问题'});
  await waitFor(()=>state().meetings[0].status==='clarify');
  await act('chat.send',{workerId,text:'请确认收到'});
  await waitFor(()=>calls.length===4);
  assert.deepEqual(calls,[{engine,model,threadId:null,host:false},{engine,model,threadId:null,host:true},
    {engine,model,threadId:'host',host:true},{engine,model,threadId:'chat',host:false}]);
  assert.equal((await post('art.create',{projectId,workerId,prompt:'出图'})).status,400);
});

test('仅为单个员工配置的 DeepSeek 连接可用于 PM 拆单和主持会议',async t=>{
  const calls=[];
  const {act,state}=await fixture(t,async({workerId,deepseekConfig,prompt})=>{
    calls.push({workerId,apiKey:deepseekConfig.apiKey});
    const result=prompt.includes('会议主持人') ? {action:'ask',title:'会议',summary:'需要哪些文案？',reviewerIds:[]} :
      {title:'文案',items:[{workerId,brief:'交付文案'}]};
    return {text:JSON.stringify(result)};
  },()=>({codex:false,deepseek:false}));
  const projectId=state().projects[0].id,apiKey='sk-pm-test-local';
  const {id:workerId}=await act('worker.create',{projectId,engine:'deepseek',name:'策划二号',role:'拆单',deepseek:{apiKey}});
  await act('project.configure',{projectId,pmId:workerId});
  await act('task.draft',{projectId,brief:'准备文案'});
  await waitFor(()=>state().tasks[0].status==='draft');
  await act('meeting.open',{projectId,text:'开始讨论'});
  await waitFor(()=>state().meetings[0].status==='clarify');
  assert.deepEqual(calls,[{workerId,apiKey},{workerId,apiKey}]);
  assert.ok(!JSON.stringify(state()).includes(apiKey));
});

test('two workers run concurrently, approval and artifact handoff use one persistent ticket',async t=>{
  const running=new Map();
  let peak=0,block;
  const gate=new Promise(resolve=>{block=resolve;});
  const {act,post,base,state}=await fixture(t,async ({workerId,cwd,onThread,approve,prompt})=>{
    assert.ok(!running.has(workerId),'one run per employee');
    running.set(workerId,true);peak=Math.max(peak,running.size);
    try {
      await onThread('session-'+workerId);
      if(prompt.includes('接收已采纳')) {
        const file=prompt.split('本轮交接的已选文件：\n')[1].split('\n')[0];
        assert.equal(await readFile(file,'utf8'),'asset');
        await writeFile(join(cwd,'final.html'),'<main>Complete</main>');
      } else {
        await gate;
        if(prompt.includes('create asset')) {
          assert.ok(await approve('只写入当前工位的素材'));
          await writeFile(join(cwd,'asset.txt'),'asset');
        } else await writeFile(join(cwd,'outline.md'),'draft');
      }
      return {text:'done'};
    } finally {running.delete(workerId);}
  });
  const [w1,w2]=state().workers,projectId=w1.projectId;
  const inputs=[{workerId:w1.id,brief:'layout'},{workerId:w2.id,brief:'create asset'}];
  const task=await act('task.create',{projectId,title:'介绍页',brief:'完成介绍页',items:inputs});
  await act('task.dispatch',{taskId:task.id,requestId:'dispatch-once'});
  await act('task.dispatch',{taskId:task.id,requestId:'dispatch-once'});
  assert.equal((await post('task.dispatch',{taskId:task.id})).status,409);
  assert.equal(peak,2);block();
  const approval=await waitFor(()=>state().approvals.find(a=>a.status==='pending'));
  await act('approval.resolve',{approvalId:approval.id,approved:true});
  await waitFor(()=>state().tasks[0].status==='review');
  assert.equal(state().runs.filter(r=>r.taskId===task.id).length,2);
  const asset=state().artifacts.find(a=>a.name==='asset.txt');
  await act('artifact.adopt',{artifactId:asset.id,workerId:w1.id});
  await waitFor(()=>state().tasks[0].status==='review');
  await act('task.complete',{taskId:task.id});
  const final=state().artifacts.find(a=>a.name==='final.html');
  assert.equal(await (await fetch(base+'/api/artifacts/'+final.id)).text(),'<main>Complete</main>');
  const zip=await fetch(base+'/api/projects/'+projectId+'/export.zip?taskId='+task.id);
  assert.equal(zip.status,200);assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0,2).toString(),'PK');
});

test('failed PM plan can be dispatched manually, only the failed item retries',async t=>{
  let attempts=0;
  const {act,state}=await fixture(t,async({engine})=>{
    if(engine==='deepseek') throw new Error('拆单格式无效');
    if(attempts++===0) throw new Error('temporary failure');
    return {text:'success'};
  });
  const [w]=state().workers;
  await act('project.configure',{projectId:w.projectId,pmId:state().workers[2].id});
  const task=await act('task.draft',{projectId:w.projectId,brief:'规划一项任务'});
  await waitFor(()=>state().tasks[0].status==='failed');
  await act('task.dispatch',{taskId:task.id,items:[{workerId:w.id,brief:'撰写文案'}]});
  await waitFor(()=>state().tasks[0].items[0].status==='failed');
  const item=state().tasks[0].items[0];
  await act('run.retry',{runId:item.runId});
  await waitFor(()=>state().tasks[0].items[0].status==='completed');
  assert.equal(state().tasks[0].status,'review');
});

test('meeting reviews pause for a user decision; foreign browser writes are rejected',async t=>{
  const {act,base,state}=await fixture(t,async()=>({text:'ready'}));
  const [a,b]=state().workers;
  const meeting=await act('meeting.start',{projectId:a.projectId,title:'排版讨论',workerIds:[a.id,b.id]});
  await waitFor(()=>state().meetings[0].status==='ready');
  assert.equal(state().tasks.length,0);
  await act('meeting.finalize',{meetingId:meeting.id,brief:'主标题用黑色',items:[{workerId:a.id,brief:'绘制标题'}]});
  await waitFor(()=>state().tasks[0]?.status==='review');
  const rejected=await fetch(base+'/api/action',{method:'POST',headers:{origin:'https://example.invalid','content-type':'application/json'},body:'{}'});
  assert.equal(rejected.status,403);
});

test('employee settings are validated and queued work keeps the model selected at dispatch',async t=>{
  const release=Promise.withResolvers(), entered=Promise.withResolvers();
  const seen=[];
  const {act,post,state}=await fixture(t,async({model,reasoningEffort})=>{
    seen.push({model,reasoningEffort});
    entered.resolve();
    await release.promise;
    return {text:'完成'};
  });
  try {
    const engine='deepseek',projectId=state().projects[0].id;
    const tier=state().modelCatalog[engine].find(m=>m.id && m.efforts.some(e=>e.id));
    assert.ok(tier,'DeepSeek 至少有一个可调强度的明确型号');
    const selected={model:tier.id,reasoningEffort:tier.efforts.find(e=>e.id).id};
    const defaults={model:'',reasoningEffort:''};
    const worker=await act('worker.create',{projectId,engine,name:'文案',role:'写作',...selected});
    const workerId=worker.id;
    await act('chat.send',{workerId,text:'初稿'});
    await entered.promise;
    const task=await act('task.create',{projectId,title:'校对',brief:'校对初稿',items:[{workerId,brief:'校对'}]});
    await act('task.dispatch',{taskId:task.id});
    const queued=state().runs.find(r=>r.taskId===task.id);
    assert.equal(queued.status,'queued');
    assert.equal(queued.model,selected.model);
    assert.equal(queued.reasoningEffort,selected.reasoningEffort);
    assert.equal((await post('worker.configure',{workerId,model:'不存在的档位'})).status,400);
    assert.equal((await post('worker.configure',{workerId,reasoningEffort:'不存在的强度'})).status,400);
    assert.equal(state().workers.find(w=>w.id===workerId).model,selected.model);
    await act('worker.configure',{workerId,...defaults});
    release.resolve();
    await waitFor(()=>state().tasks.find(x=>x.id===task.id).status==='review');
    await act('chat.send',{workerId,text:'新任务'});
    await waitFor(()=>seen.length===3);
    assert.deepEqual(seen,[selected,selected,defaults]);
  } finally {release.resolve();}
});

test('PM draft waits for dispatch; an employee art request keeps its ticket through approval',async t=>{
  let worker;
  const {act,state}=await fixture(t,async({engine,art,cwd})=>{
    if(engine==='deepseek') return {text:JSON.stringify({title:'招贴',items:[{workerId:worker.id,brief:'整理图文'}]})};
    if(art) {
      await writeFile(join(cwd,'主视觉.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64'));
      return {text:'已生成'};
    }
    return {text:'需要美术协作。\n<art-request>招贴主视觉</art-request>'};
  });
  worker=state().workers[0];
  await act('project.configure',{projectId:worker.projectId,pmId:state().workers[2].id});
  const task=await act('task.draft',{projectId:worker.projectId,brief:'制作招贴'});
  await waitFor(()=>state().tasks[0].status==='draft');
  assert.equal(state().tasks[0].items[0].runId,undefined);
  await act('task.dispatch',{taskId:task.id});
  const request=await waitFor(()=>state().approvals.find(a=>a.kind==='art'));
  assert.equal(state().runs.filter(r=>r.kind==='art').length,0);
  await act('approval.resolve',{approvalId:request.id,approved:true});
  await waitFor(()=>state().tasks[0].status==='review');
  const image=state().artifacts.find(a=>a.name==='主视觉.png');
  assert.equal(image.taskId,task.id);
  assert.equal(state().tasks[0].items.length,2);
});

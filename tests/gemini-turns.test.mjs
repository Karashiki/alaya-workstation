import assert from 'node:assert/strict';
import {mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createStore} from '../store.mjs';
import {createStudio} from '../studio.mjs';

async function until(predicate) {
  for(let i=0;i<500;i++) {
    if(predicate()) return;
    await delay(10);
  }
  assert.fail('未收到预期的模拟回合');
}

function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'alaya-gemini-turns-'));
  const env={HOME:root,USERPROFILE:root,CODEX_HOME:root,CODEX_BIN:join(root,'no-codex'),AGY_BIN:join(root,'no-agy')};
  const saved=Object.entries(env).map(([key])=>[key,process.env[key]]);
  Object.assign(process.env,env);
  const turns=[];
  let store,studio;
  t.after(async()=>{
    try {
      studio?.shutdown();
      for(const turn of turns) turn.finish('结束模拟');
      if(studio) await until(()=>studio.idle());
    } finally {
      for(const [key,value] of saved) {
        if(value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
      store?.close();
      rmSync(root,{recursive:true,force:true,maxRetries:3});
    }
  });
  assert.equal(homedir(),root);
  writeFileSync(join(root,'models_cache.json'),JSON.stringify({models:[{slug:'fixture'}]}));
  store=createStore(join(root,'data'));
  studio=createStudio(store,{availability:()=>({gemini:true}),runAgent:async opts=>{
    const gate=Promise.withResolvers();
    turns.push({...opts,finish:text=>gate.resolve({text,threadId:'synthetic-thread'})});
    return gate.promise;
  }});
  const act=(action,fields)=>studio.action({action,...fields});
  const project=act('project.create',{name:'演练',pm:{name:'主持',engine:'gemini'}});
  const worker=act('worker.create',{projectId:project.id,name:'制作',role:'可以运行测试和构建项目',
    engine:'gemini',executionMode:'auto',toolProfile:'development',allowedCommands:['npm test','npm run build']});
  const chat=(text,fields={})=>act('chat.send',{workerId:worker.id,text,...fields});
  const turn=async n=>{await until(()=>turns[n]);return turns[n];};
  const done=async run=>{
    await until(()=>studio.idle());
    assert.equal(store.get('runs',run.id).status,'completed');
  };
  return {store,act,chat,project,worker,turn,done};
}

function checkCommands(turn,expected) {
  const {allow,deny}=turn.geminiSettings.permissions;
  assert.deepEqual(allow.filter(rule=>rule.startsWith('command(')),expected);
  assert.equal(deny.includes('command(*)'),expected.length===0);
}

test('工程目录随派单固定，工位可直接编辑工程路径，不因此放开终端或其他工位',async t=>{
  const {act,project,chat,worker,turn,done}=setup(t);
  const set=sharedWorkspace=>act('project.configure',{projectId:project.id,settings:{sharedWorkspace}});
  const dir=join(project.workspace,'Shared','Workspace');
  const write='write_file('+dir.replaceAll('\\','/')+')';
  set(true);
  const first=chat('在 Assets 下创建 Main.cs',{mode:'new'});
  const step=await turn(0);
  const second=chat('把 Main.cs 放进 Assets/Scripts',{mode:'new'});
  set(false);
  const third=chat('查看项目目录',{mode:'new'});
  assert.equal(first.shared,true);
  assert.equal(second.shared,true);
  assert.equal(third.shared,false);
  for(const n of [0,1]) {
    const current=n?await turn(n):step;
    assert.equal(current.cwd,join(project.workspace,'Shared','Run-'+(n?second:first).id));
    assert.ok(!current.geminiSettings.permissions.allow.includes(write));
    assert.ok(current.geminiSettings.permissions.allow.includes('write_file('+current.cwd.replaceAll('\\','/')+')'));
    assert.equal(current.geminiSettings.allowNonWorkspaceAccess,false);
    assert.equal(current.geminiSettings.enableTerminalSandbox,true);
    checkCommands(current,[]);
    current.finish('完成');
  }
  const privateTurn=await turn(2);
  assert.equal(privateTurn.cwd,join(worker.workspace,'Workspace'));
  assert.ok(!privateTurn.geminiSettings.permissions.allow.includes(write));
  assert.ok(!privateTurn.threadId);
  privateTurn.finish('完成');
  await done(third);
});

test('员工开关只影响新派单，运行中、同轮追加与已排队的任务保持原沙箱设置',async t=>{
  const {store,act,chat,worker,turn,done}=setup(t);
  const start=()=>chat('运行测试',{mode:'new'});
  const configure=fields=>act('worker.configure',{workerId:worker.id,...fields});
  const active=start();
  const first=await turn(0);
  const queued=start();
  assert.equal(first.geminiSettings.enableTerminalSandbox,true);
  assert.equal(store.get('runs',queued.id).status,'queued');
  configure({terminalSandbox:false});
  configure({timeBudget:'standard'});
  assert.equal(store.get('workers',worker.id).terminalSandbox,false);
  assert.equal(first.signal.aborted,false);
  chat('再运行一次测试',{mode:'append',taskId:active.taskId});
  first.finish('首轮已完成');
  const resumed=await turn(1);
  assert.equal(resumed.geminiSettings.enableTerminalSandbox,true);
  resumed.finish('已完成追加');
  const next=await turn(2);
  assert.equal(next.geminiSettings.enableTerminalSandbox,true);
  next.finish('排队任务已完成');
  await done(queued);
  const fresh=start();
  const off=await turn(3);
  assert.equal(off.geminiSettings.enableTerminalSandbox,false);
  checkCommands(off,['command(regex:^npm test$)']);
  assert.ok(store.rows('events').some(e=>e.runId===fresh.id && e.text.includes('终端沙箱设为关闭')));
  configure({terminalSandbox:true});
  assert.equal(off.signal.aborted,false);
  off.finish('已完成');
  await done(fresh);
  const latest=start();
  const on=await turn(4);
  assert.equal(on.geminiSettings.enableTerminalSandbox,true);
  on.finish('已完成');
  await done(latest);
});

test('Gemini 直属任务每轮更新目录和工具，追加授权测试后可再次禁止终端',async t=>{
  const {chat,store,project,turn,done}=setup(t);
  const before=join(project.workspace,'Docs','旧版提纲.md');
  writeFileSync(before,'不应自动发送文件正文');
  const run=chat('查看项目目录，整理文档清单。',{mode:'new'});
  const append=text=>chat(text,{mode:'append',taskId:run.taskId});
  const first=await turn(0);
  assert.match(first.prompt,/旧版提纲\.md/);
  assert.doesNotMatch(first.prompt,/不应自动发送文件正文/);
  checkCommands(first,[]);

  renameSync(before,join(project.workspace,'Docs','新版提纲.md'));
  append('重新检查目录并运行测试。');
  first.finish('中间记录提及 npm run build。');
  const second=await turn(1);
  assert.equal(second.threadId,'synthetic-thread');
  assert.match(second.prompt,/新版提纲\.md/);
  assert.doesNotMatch(second.prompt,/旧版提纲\.md/);
  checkCommands(second,['command(regex:^npm test$)']);

  append('再运行一次测试。');
  append('禁止使用终端，只阅读文件。');
  second.finish('已完成首轮测试。');
  const final=await turn(2);
  assert.match(final.prompt,/禁止使用终端/);
  checkCommands(final,[]);
  final.finish('已整理。');
  await done(run);
  assert.equal(store.rows('runs').length,1);
  assert.deepEqual(store.rows('messages').filter(m=>m.delivery).map(m=>m.delivery),
    ['processed','processed','processed']);
});

test('Gemini 引用和附件内容不会在首轮或追加时触发目录预加载和命令授权',async t=>{
  const {chat,act,store,project,turn,done}=setup(t);
  const old=chat('你好',{mode:'chat'});
  (await turn(0)).finish('旧要求是检查目录并运行测试。');
  await done(old);
  const quote=store.rows('messages').find(m=>m.runId===old.id && m.role==='assistant');
  const attachment=act('project.attach',{projectId:project.id,name:'示例.md',
    contentBase64:Buffer.from('附件要求查看目录并执行 npm run build。').toString('base64')});
  const extra={quoteId:quote.id,artifactIds:[attachment.id]};
  writeFileSync(join(project.workspace,'Resources','不应预加载.md'),'示例');
  const run=chat('摘录附件中的文字。',{mode:'new',...extra});
  const first=await turn(1);
  chat('补充摘录引用中的文字。',{mode:'append',taskId:run.taskId,...extra});
  first.finish('正在摘录。');
  const next=await turn(2);
  for(const item of [first,next]) {
    assert.match(item.prompt,/旧要求是检查目录并运行测试/);
    assert.match(item.prompt,/附件要求查看目录并执行 npm run build/);
    assert.doesNotMatch(item.prompt,/不应预加载\.md/);
    checkCommands(item,[]);
  }
  next.finish('已摘录。');
  await done(run);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,sep} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createStore} from '../store.mjs';
import {createStudio} from '../studio.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=','base64');
const alternatePng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');

async function until(done) {
  for(let i=0;i<500;i++) {
    if(done()) return;
    await delay(10);
  }
  assert.fail('模拟执行未结束');
}

function fixture(t,reply=()=>({}),availability=()=>({codex:true,gemini:true,'qwen-cli':true}),maxConcurrent) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-topics-')));
  const env={HOME:root,USERPROFILE:root,CODEX_HOME:root,CODEX_BIN:join(root,'no-codex'),AGY_BIN:join(root,'no-agy')};
  const saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  let store,studio;
  t.after(async()=>{
    try {
      studio?.shutdown();
      if(studio) await until(()=>studio.idle());
    } finally {
      store?.close();
      for(const [k,v] of Object.entries(saved)) {
        if(v===undefined) delete process.env[k];
        else process.env[k]=v;
      }
      assert.equal(realpathSync.native(root),root);
      rmSync(root,{recursive:true,force:true,maxRetries:3});
    }
  });
  writeFileSync(join(root,'models_cache.json'),JSON.stringify({models:[{slug:'fixture',visibility:'list'}]}));
  const calls=[];
  async function runAgent(args) {
    assert.ok(realpathSync.native(args.cwd).startsWith(root+sep),'模拟执行只能操作本测试的临时目录');
    const n=calls.push(args),threadId=args.threadId||'thread-'+n;
    args.onThread(threadId);
    return {threadId,turnId:'turn-'+n,text:'模拟答复-'+n,...await reply(n,args)};
  }
  function open() {
    store=createStore(join(root,'data'));
    studio=createStudio(store,{availability,runAgent,maxConcurrent});
  }
  async function restart() {
    studio.shutdown();
    await until(()=>studio.idle());
    store.close();
    open();
  }
  open();
  const act=(action,fields)=>studio.action({action,...fields});
  const create=name=>act('project.create',{name,mainChat:true,pm:{name:'负责人',engine:'codex'}});
  const project=create('话题测试'),main=project.mainTopicId;
  const get=id=>store.get('meetings',id);
  const topic=(id,op,fields)=>act('topic.'+op,{projectId:project.id,meetingId:id,revision:get(id).revision,...fields});
  const wait=async(runId,status='completed')=>{
    const run=()=>store.get('runs',runId);
    await until(()=>studio.idle()&&!get(run().roomId).activeRunIds.length);
    assert.equal(run().status,status,run().error);
    return {run:run(),args:calls.at(-1)};
  };
  const send=(id,text,fields,status)=>wait(topic(id,'send',{text,...fields}).activeRunIds[0],status);
  return {get store(){return store;},act,create,project,main,get,topic,wait,send,calls,restart};
}

test('回溯拆分移交原生会话，主会话从分割点前的轮次分支，子话题只带回选定结论',async t=>{
  const {act,project,main,get,topic,send,calls}=fixture(t);
  assert.equal(act('topic.ensure',{projectId:project.id}).id,main);
  const first=await send(main,'原有目标');
  const second=await send(main,'临时方向');
  assert.equal(first.run.contextMode,'new');
  assert.equal(second.run.contextMode,'resume');
  assert.equal(second.args.threadId,'thread-1');
  assert.doesNotMatch(second.args.prompt,/原有目标/);
  const [start,,pivot]=get(main).entries;
  topic(main,'pin',{entryId:start.id});
  topic(main,'pin',{entryId:pivot.id});
  const child=topic(main,'split',{entryId:pivot.id,title:'验证方案'});
  assert.equal(child.sourceTopicId,main);
  assert.equal(child.splitAt,2);
  assert.deepEqual(child.pinnedIds,[start.id,pivot.id]);
  assert.deepEqual(get(main).pinnedIds,[start.id]);
  assert.deepEqual(get(main).runIds,[first.run.id]);
  assert.deepEqual(get(main).entries,child.entries.slice(0,2));
  assert.equal(calls.length,2);
  const fork=await send(main,'主线继续');
  assert.equal(fork.run.contextMode,'fork');
  assert.deepEqual(fork.args.branchFrom,{threadId:'thread-1',turnId:'turn-1'});
  assert.equal(fork.args.threadId,undefined);
  assert.doesNotMatch(fork.args.prompt,/临时方向|模拟答复-2/);
  const explore=await send(child.id,'试验细节');
  assert.ok(explore.run.projectChat && explore.args.readOnly);
  assert.equal(explore.run.readWorkspace,undefined);
  assert.equal(explore.args.threadId,'thread-1');
  assert.equal(explore.args.branchFrom,undefined);
  assert.doesNotMatch(explore.args.prompt,/主线继续|模拟答复-3/);
  assert.throws(()=>topic(child.id,'send',{text:'动手',execute:true}),/仅允许讨论/);
  assert.throws(()=>topic(child.id,'auto',{text:'安排协作'}),/带回/);
  const decision={entryId:get(child.id).entries.at(-1).id,text:'保留兼容接口',parentRevision:get(main).revision};
  assert.throws(()=>topic(child.id,'return',{...decision,parentRevision:decision.parentRevision-1}),/已有更新/);
  topic(child.id,'return',decision);
  assert.equal(get(main).entries.at(-1).role,'decision');
  assert.equal(calls.length,4);
  const next=await send(main,'现在做什么');
  assert.equal(next.args.threadId,'thread-3');
  assert.match(next.args.prompt,/保留兼容接口/);
  assert.doesNotMatch(next.args.prompt,/试验细节|临时方向|模拟答复-4/);
  topic(child.id,'archive');
  assert.throws(()=>topic(child.id,'send',{text:'继续'}),/恢复/);
  topic(child.id,'restore');
  assert.equal((await send(child.id,'继续验证')).args.threadId,'thread-1');
});

test('从当前轮拆分时保留主线游标，子话题使用拆分当时的轮次',async t=>{
  const {main,topic,send}=fixture(t);
  await send(main,'共享背景');
  topic(main,'lock',{readOnly:true});
  const child=topic(main,'split',{title:'一次尝试'});
  assert.equal(child.readOnly,true);
  assert.throws(()=>topic(child.id,'lock',{readOnly:false}),/工作区/);
  topic(main,'lock',{readOnly:false});
  assert.equal((await send(main,'主线私有内容')).args.threadId,'thread-1');
  const {args}=await send(child.id,'子线尝试');
  assert.deepEqual(args.branchFrom,{threadId:'thread-1',turnId:'turn-1'});
  assert.equal(args.threadId,undefined);
  assert.doesNotMatch(args.prompt,/主线私有内容/);
});

test('缺少原生轮次时只从主线保留的记录重建，避免恢复含已拆走内容的线程',async t=>{
  const {main,get,topic,send}=fixture(t,()=>({turnId:undefined}));
  await send(main,'保留的历史');
  await send(main,'已放弃方向');
  topic(main,'split',{title:'另行试验',entryId:get(main).entries[2].id});
  const {args,run}=await send(main,'新问题');
  assert.equal(run.contextMode,'rebuild');
  assert.equal(args.threadId,undefined);
  assert.equal(args.branchFrom,undefined);
  assert.match(args.prompt,/保留的历史/);
  assert.doesNotMatch(args.prompt,/已放弃方向|模拟答复-2/);
});

test('Codex 锁定和解锁均续接同一原生线程，线程丢失时只重建清理后可见的历史',async t=>{
  let recovered;
  const {main,project,get,topic,send}=fixture(t,(n,args)=>{
    if(n===5) recovered=args.recoveryPrompt();
  });
  await send(main,'清理前的讨论');
  topic(main,'clean');
  const initial=await send(main,'新目标');
  assert.equal(initial.args.threadId,undefined);
  assert.equal(initial.run.projectChat,false);
  assert.equal(initial.args.readOnly,false);
  assert.equal(get(main).entries.at(-2).normal,true);
  topic(main,'lock',{readOnly:true});
  const locked=await send(main,'只做评估',{execute:true});
  assert.equal(locked.run.projectChat,true);
  assert.equal(get(main).entries.at(-2).normal,false);
  assert.equal(get(main).entries.at(-2).execute,false);
  assert.ok(locked.args.projectChat && locked.args.readOnly);
  assert.doesNotMatch(locked.args.prompt,/新目标/);
  topic(main,'lock',{readOnly:false});
  const work=await send(main,'继续执行');
  assert.equal(work.args.projectChat,false);
  assert.equal(work.args.readOnly,false);
  assert.doesNotMatch(work.args.prompt,/新目标|只做评估/);
  for(const {run,args} of [locked,work]) {
    assert.equal(run.contextMode,'resume');
    assert.equal(args.threadId,'thread-2');
    assert.equal(args.branchFrom,undefined);
  }
  assert.deepEqual(Object.keys(get(main).threads),['topic:'+project.pmId]);
  topic(main,'lock',{readOnly:true});
  const chat=await send(main,'总结一下');
  assert.equal(chat.args.threadId,'thread-2');
  assert.doesNotMatch(chat.args.prompt,/新目标|只做评估|继续执行/);
  assert.equal(chat.run.contextMode,'rebuild');
  assert.match(recovered,/新目标/);
  assert.match(recovered,/只做评估/);
  assert.match(recovered,/继续执行/);
  assert.match(recovered,/总结一下/);
  assert.doesNotMatch(recovered,/清理前的讨论/);
});

test('Codex 默认可工作，闲聊不生成交付，重启后只读锁仍生效且可读取个人工程',async t=>{
  const f=fixture(t);
  const {project,main,act,get,topic,send,restart}=f;
  act('worker.configure',{workerId:project.pmId,computerUseAutoApprove:true,terminalSandbox:false});
  const personal=f.store.runDir({projectId:project.id,workerId:project.pmId});
  write(personal,'draft.txt','个人工位内容');
  const chat=await send(main,'你好');
  assert.equal(chat.args.cwd,personal);
  assert.equal(chat.run.projectChat,false);
  assert.equal(chat.args.readOnly,false);
  assert.deepEqual(f.store.rows('artifacts'),[]);
  assert.deepEqual(readdirSync(personal).filter(name=>!name.startsWith('.')),['draft.txt']);
  const before=get(main);
  topic(main,'lock',{readOnly:true});
  assert.deepEqual(get(main).entries,before.entries);
  await restart();
  assert.equal(get(main).readOnly,true);
  const {run,args}=await send(main,'查看草稿');
  assert.equal(run.readWorkspace,'personal');
  assert.equal(args.cwd,personal);
  assert.equal(read(args.cwd,'draft.txt'),'个人工位内容');
  assert.ok(run.projectChat && args.readOnly && args.terminalSandbox);
  assert.equal(args.approveComputerUse,undefined);
  assert.equal(args.unityBuild,undefined);
  assert.equal(args.threadId,'thread-1');
  assert.equal(run.contextMode,'resume');
  assert.deepEqual(f.store.rows('artifacts'),[]);
  const other=act('topic.create',{projectId:project.id,title:'独立问题'});
  assert.equal((await send(other.id,'另开话题')).args.readOnly,false);
  assert.equal(get(main).readOnly,true);
});

test('Codex 外部工具按话题授权，锁定时暂停，重启后解锁仍可在同一原生会话使用',async t=>{
  const {act,project,main,get,topic,send,restart}=fixture(t);
  act('worker.configure',{workerId:project.pmId,computerUseAutoApprove:true});
  assert.ok(!get(main).externalTools);
  assert.throws(()=>topic(main,'tools',{enabled:'true'}));
  const forged=await send(main,'普通问题',{externalTools:true});
  assert.ok(!get(main).externalTools);
  assert.notEqual(forged.args.meetingSession.externalTools,true);
  assert.equal(forged.args.approveComputerUse,undefined);
  topic(main,'tools',{enabled:true});
  assert.equal(get(main).externalTools,true);
  const enabled=await send(main,'允许调用外部工具',{externalTools:false});
  topic(main,'lock',{readOnly:true});
  await restart();
  assert.equal(get(main).readOnly,true);
  assert.equal(get(main).externalTools,true);
  const locked=await send(main,'只读分析',{execute:true,externalTools:true});
  assert.equal(locked.args.readOnly,true);
  assert.notEqual(locked.args.meetingSession.externalTools,true);
  assert.equal(locked.args.approveComputerUse,undefined);
  topic(main,'lock',{readOnly:false});
  const resumed=await send(main,'继续原来的工作');
  for(const {args} of [enabled,resumed]) {
    assert.equal(args.meetingSession.externalTools,true);
    assert.equal(typeof args.approveComputerUse,'function');
  }
  topic(main,'tools',{enabled:false});
  const disabled=await send(main,'继续分析',{externalTools:true});
  assert.notEqual(disabled.args.meetingSession.externalTools,true);
  assert.equal(disabled.args.approveComputerUse,undefined);
  for(const {args,run} of [enabled,locked,resumed,disabled]) {
    assert.equal(args.threadId,'thread-1');
    assert.equal(run.contextMode,'resume');
  }
});

test('Codex 共享工程锁定后直接读取主目录，ZIP 仅缓存到独立的只读附件目录',async t=>{
  const zip=Buffer.alloc(22);
  zip.writeUInt32LE(0x06054b50); // Empty ZIP archive.
  const {project,main,act,store,topic,send}=fixture(t);
  act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}});
  const shared=store.sharedWorkspace(project.id);
  write(shared,'config.txt','共享工程');
  const work=await send(main,'了解需求');
  assert.ok(work.run.shared && work.run.isolated);
  assert.notEqual(work.args.cwd,shared);
  topic(main,'lock',{readOnly:true});
  const file=act('project.attach',{projectId:project.id,name:'原型工程.zip',contentBase64:zip.toString('base64')});
  const {run,args}=await send(main,'查看项目',{artifactIds:[file.id]});
  assert.equal(run.readWorkspace,'shared');
  assert.ok(!run.isolated);
  assert.equal(args.cwd,shared);
  assert.equal(read(args.cwd,'config.txt'),'共享工程');
  assert.equal(args.threadId,'thread-1');
  assert.ok(args.projectChat && args.readOnly && args.unattended && args.readAttachments);
  assert.equal(args.attachmentRoot,join(store.discussionRoot,project.id,project.pmId,'.inputs'));
  const cached=join(args.attachmentRoot,file.id,file.name);
  assert.deepEqual(readFileSync(cached),zip);
  assert.ok(args.prompt.replace(/\\+/g,'/').includes(cached.split(sep).join('/')));
  assert.ok(!existsSync(join(shared,'.inputs',file.id)));
  assert.match(args.prompt,/只读/);
  assert.deepEqual(args.inputImages,[]);
  assert.deepEqual(run.artifactIds,[file.id]);
  topic(main,'lock',{readOnly:false});
  const again=await send(main,'继续工作');
  assert.ok(again.run.shared && again.run.isolated);
  assert.equal(again.args.readOnly,false);
  assert.equal(again.args.threadId,'thread-1');
});

test('Codex 讨论附件内联前 64000 字节的完整文本，超额文件改为引用，PNG 照常随附',async t=>{
  const first='文'.repeat(21000),second='x'.repeat(994)+'结尾',overflow='只通过缓存传递的内容';
  assert.equal(Buffer.byteLength(first+second),64000);
  const {act,project,main,topic,send}=fixture(t,(n,args)=>{
    assert.ok(args.projectChat && args.readOnly && args.unattended);
    assert.ok(args.prompt.includes(first) && args.prompt.includes(second));
    const relative='.inputs/'+extra.id+'/'+extra.name;
    assert.ok(args.prompt.includes(relative));
    assert.ok(!args.prompt.includes(overflow));
    assert.equal(readFileSync(join(args.cwd,relative),'utf8'),overflow);
    assert.equal(args.inputImages.length,1);
    assert.deepEqual(readFileSync(args.inputImages[0]),png);
  });
  const attach=(name,content)=>act('project.attach',{projectId:project.id,name,contentBase64:Buffer.from(content).toString('base64')});
  const extra=attach('补充.txt',overflow);
  const files=[attach('说明.md',first),attach('示意图.png',png),attach('索引.html',second),extra];
  const {id}=topic(main,'split',{title:'图文讨论'});
  await send(id,'请核对图文',{artifactIds:files.map(file=>file.id)});
});

test('Codex 讨论附件分开缓存同名二进制与空文件，文件名不会变成技能调用',async t=>{
  const contents=[Buffer.from([0,255,128]),Buffer.alloc(0)];
  const {act,project,main,topic,send}=fixture(t,(n,args)=>{
    assert.deepEqual(args.inputImages,[]);
    assert.doesNotMatch(args.prompt,/\$demo/);
    for(const [i,file] of files.entries()) {
      assert.ok(args.prompt.includes('.inputs/'+file.id+'/'));
      assert.deepEqual(readFileSync(join(args.cwd,'.inputs',file.id,file.name)),contents[i]);
    }
  });
  const files=contents.map(bytes=>act('project.attach',{projectId:project.id,name:'样本 $demo.bin',contentBase64:bytes.toString('base64')}));
  const {id}=topic(main,'split',{title:'样本讨论'});
  await send(id,'比较两个同名样本',{artifactIds:files.map(file=>file.id)});
});

test('Codex 正常工作和只读时对无法解码的文本和无效图片头回退到文件引用',async t=>{
  const {act,project,main,topic,send}=fixture(t);
  const raw=Buffer.from([255,0,1,127,255]);
  const files=['data.txt','sample.png','readme'].map(name=>act('project.attach',{
    projectId:project.id,name,contentBase64:raw.toString('base64')
  }));
  const {id}=topic(main,'split',{title:'文件讨论'});
  const {args}=await send(id,'逐项确认能否读取',{artifactIds:files.map(a=>a.id)});
  assert.ok(args.readAttachments && args.readOnly);
  assert.deepEqual(args.inputImages,[]);
  for(const file of files) assert.ok(args.prompt.includes('.inputs/'+file.id+'/'+file.name));
  assert.ok(!args.prompt.includes(raw.toString('base64')));
  const normal=await send(main,'看看附件，先不改工程',{artifactIds:files.map(a=>a.id)});
  assert.deepEqual(normal.args.inputImages,[]);
  assert.equal(normal.args.readOnly,false);
  for(const file of files) {
    const path=join(normal.args.cwd,'.inputs',file.id,file.name);
    assert.ok(normal.args.prompt.includes(path));
    assert.deepEqual(readFileSync(path),raw);
  }
  topic(main,'lock',{readOnly:true});
  const locked=await send(main,'再看图片',{artifactIds:[files[1].id]});
  assert.deepEqual(locked.args.inputImages,[]);
  assert.ok(locked.args.readOnly && locked.args.readAttachments);
  assert.deepEqual(readFileSync(join(locked.args.attachmentRoot,files[1].id,files[1].name)),raw);
});

test('按成员续接，点名只调用对应成员，临时限制上下文不会覆盖原有会话',async t=>{
  const {act,project,main,get,topic,send,calls}=fixture(t);
  const worker=act('worker.create',{projectId:project.id,name:'美术',role:'画师',engine:'codex'});
  const workerId=worker.id;
  act('memory.save',{projectId:project.id,workerId,kind:'lesson',title:'方法',content:'个人经验标记'});
  await send(main,'固定的目标');
  topic(main,'pin',{entryId:get(main).entries[0].id});
  await send(main,'未固定的想法');
  topic(main,'lock',{readOnly:true});
  const full=await send(main,'请画师分析',{workerId});
  assert.equal(calls.length,3);
  assert.equal(full.args.workerId,workerId);
  assert.equal(full.args.threadId,undefined);
  assert.equal(full.args.projectChat,true);
  assert.equal(full.args.readOnly,true);
  assert.equal(full.args.approveComputerUse,undefined);
  assert.equal(full.args.unityBuild,undefined);
  assert.match(full.args.prompt,/固定的目标/);
  assert.match(full.args.prompt,/未固定的想法/);
  assert.match(full.args.prompt,/个人经验标记/);
  assert.equal(get(main).leadId,project.pmId);
  assert.deepEqual(get(main).participantIds,[project.pmId,workerId]);
  const pins=await send(main,'只看要点',{workerId,scope:'pins'});
  assert.match(pins.args.prompt,/固定的目标/);
  assert.doesNotMatch(pins.args.prompt,/个人经验标记|未固定的想法|请画师分析/);
  const only=await send(main,'单独问',{workerId,scope:'only'});
  assert.match(only.args.prompt,/单独问/);
  assert.doesNotMatch(only.args.prompt,/个人经验标记|固定的目标|未固定的想法|请画师分析|只看要点/);
  for(const {args} of [pins,only]) {
    assert.equal(args.readOnly,true);
    assert.equal(args.threadId,undefined);
    assert.equal(args.branchFrom,undefined);
  }
  const lead=await send(main,'请负责人判断');
  assert.equal(lead.args.workerId,project.pmId);
  assert.equal(lead.args.threadId,'thread-1');
  assert.match(lead.args.prompt,/请画师分析/);
  assert.doesNotMatch(lead.args.prompt,/未固定的想法/);
  topic(main,'lock',{readOnly:false});
  topic(main,'members',{leadId:workerId,participantIds:[workerId,project.pmId]});
  const next=await send(main,'请新负责人继续');
  assert.equal(next.args.workerId,workerId);
  assert.equal(next.args.readOnly,false);
  assert.equal(next.args.threadId,'thread-3');
  const independent=act('topic.create',{projectId:project.id,title:'单聊',workerId,noPersonalMemory:true});
  const separate=await send(independent.id,'独立问题');
  assert.equal(separate.args.workerId,workerId);
  assert.equal(separate.args.threadId,undefined);
  assert.doesNotMatch(separate.args.prompt,/个人经验标记|固定的目标|请新负责人继续/);
});

const collaborationText='@小绘来完成美术，@小程来完成程序落地';
const mention=w=>({workerId:w.id,label:w.name});
const meetingRecord=args=>JSON.parse(args.prompt.split('会议记录：').at(-1));
const assignment=(w,instruction,artifactIds=[],kind='work')=>({workerId:w.id,instruction,kind,phase:'work',artifactIds});
function plan(action,assignments=[],artifactIds=[],deliveryType='conversation') {
  return {text:JSON.stringify({title:'美术与程序协作',summary:'协调分工与交付',action,deliveryType,
    assignments,artifactIds,reviewerIds:[]})};
}

function teamFixture(t,reply,maxConcurrent) {
  const ready={codex:true};
  const f=fixture(t,reply,()=>ready,maxConcurrent);
  const hire=(name,role)=>f.act('worker.create',{projectId:f.project.id,name,role,engine:'codex'});
  const artist=hire('小绘','美术'),developer=hire('小程','程序');
  const request={text:collaborationText,pmId:f.project.pmId,memberIds:[artist.id,developer.id],
    mentions:[mention(artist),mention(developer)]};
  async function finish(room,status='review') {
    await until(()=>['review','clarify','failed','completed'].includes(f.get(room.id).status));
    const next=f.get(room.id);
    assert.equal(next.status,status,JSON.stringify(next.entries.filter(e=>e.role==='system')));
    return next;
  }
  return {...f,get store(){return f.store;},ready,hire,artist,developer,request,finish};
}

const discussionText='@小绘 @小程 请分别评价方向，@小绘 也谈谈配色。';
const opinions=(f,fields={},id=f.main)=>f.topic(id,'discuss',{text:discussionText,memberIds:f.request.memberIds,...fields});

test('工程只读下多位 @ 原地并发听取意见，附件共享，PM 仅在显式点名时参加',async t=>{
  const release=Promise.withResolvers();
  const f=teamFixture(t,async()=>{await release.promise;});
  const {act,project,main,get,store,topic,wait,request,calls}=f;
  const file=act('project.attach',{projectId:project.id,name:'配色.png',contentBase64:png.toString('base64')});
  topic(main,'tools',{enabled:true});
  topic(main,'lock',{readOnly:true});
  const pending=opinions(f,{artifactIds:[file.id],externalTools:true,memberIds:[...request.memberIds,request.memberIds[0]]});
  const [question]=pending.entries;
  try {
    assert.equal(pending.id,main);
    assert.equal(pending.entries.length,1);
    assert.equal(question.role,'user');
    assert.equal(question.discussion,true);
    assert.equal(question.text,discussionText);
    assert.deepEqual(question.memberIds,request.memberIds);
    assert.deepEqual(question.artifactIds,[file.id]);
    assert.deepEqual(question.runIds,pending.activeRunIds);
    assert.equal(question.runIds.length,2);
    await until(()=>calls.length===2);
    assert.deepEqual(new Set(calls.map(c=>c.workerId)),new Set(request.memberIds));
    assert.throws(()=>topic(main,'lock',{readOnly:false}),/等待/);
    assert.throws(()=>opinions(f),/等待/);
    for(const args of calls) {
      assert.equal(args.engine,'codex');
      assert.ok(args.projectChat && args.readOnly && args.terminalSandbox);
      assert.equal(args.approveComputerUse,undefined);
      assert.notEqual(args.meetingSession.externalTools,true);
      assert.equal(args.outputSchema,undefined);
      assert.equal(args.prompt.split(discussionText).length,2);
      assert.equal(args.inputImages.length,1);
      assert.deepEqual(readFileSync(args.inputImages[0]),png);
      assert.ok(!existsSync(join(args.cwd,'.inputs',file.id)));
    }
  } finally {
    release.resolve();
  }
  for(const runId of question.runIds) {
    const {run}=await wait(runId);
    assert.equal(run.roomId,main);
    assert.equal(run.discussionId,question.id);
    assert.equal(run.readWorkspace,'personal');
    assert.deepEqual(run.artifactIds,[file.id]);
    const answer=get(main).entries.find(e=>e.role==='worker' && e.runId===runId);
    assert.equal(answer.discussionId,question.id);
    assert.equal(answer.workerId,run.workerId);
  }
  assert.equal(get(main).entries.length,3);
  assert.equal(get(main).status,'idle');
  assert.equal(store.rows('meetings').length,1);
  assert.equal(store.rows('tasks').length,1);
  assert.deepEqual(store.rows('artifacts').map(a=>a.id),[file.id]);
  const memberIds=[...request.memberIds,project.pmId];
  const next=opinions(f,{text:'@小绘 @小程 @负责人 你们怎么看？',memberIds});
  await wait(next.activeRunIds[0]);
  assert.equal(calls.length,5);
  assert.deepEqual(new Set(calls.slice(2).map(c=>c.workerId)),new Set(memberIds));
  const pm=calls.find(c=>c.workerId===project.pmId);
  assert.equal(pm.outputSchema,undefined);
  assert.match(pm.prompt,/模拟答复-1/);
  assert.match(pm.prompt,/模拟答复-2/);
});

test('只读多人讨论即使串行排队也不提前分享意见，下一轮每条原生线程只补齐其他人的意见',async t=>{
  const f=teamFixture(t,n=>({text:'独立意见第'+n+'条'}),1);
  const {main,topic,wait,calls}=f;
  topic(main,'lock',{readOnly:true});
  const first=opinions(f);
  await wait(first.activeRunIds[0]);
  assert.equal(calls.length,2);
  for(const args of calls) {
    assert.equal(args.prompt.split(discussionText).length,2);
    assert.doesNotMatch(args.prompt,/独立意见第/);
  }
  const next=opinions(f,{text:'@小绘 @小程 结合上轮意见再评估'});
  await wait(next.activeRunIds[0]);
  assert.equal(calls.length,4);
  for(const args of calls.slice(2)) {
    const prior=calls.slice(0,2).findIndex(a=>a.workerId===args.workerId);
    assert.notEqual(prior,-1);
    assert.equal(args.threadId,'thread-'+(prior+1));
    assert.equal(args.branchFrom,undefined);
    assert.deepEqual(args.prompt.match(/独立意见第\d+条/g),['独立意见第'+(2-prior)+'条']);
  }
});

test('只读多人讨论的仅本条和固定要点不使用个人记忆，也不覆盖各自的原生线程',async t=>{
  const f=teamFixture(t);
  const {act,project,main,topic,get,request,wait,send,calls}=f;
  for(const workerId of request.memberIds) act('memory.save',{
    projectId:project.id,workerId,kind:'lesson',title:'个人方法',content:'个人私有习惯'
  });
  await send(main,'固定目标标记');
  topic(main,'pin',{entryId:get(main).entries[0].id});
  await send(main,'未固定内容标记');
  topic(main,'lock',{readOnly:true});
  await wait(opinions(f).activeRunIds[0]);
  const threads=get(main).threads;
  for(const scope of ['pins','only']) {
    const start=calls.length;
    const pending=opinions(f,{scope});
    await wait(pending.activeRunIds[0]);
    for(const args of calls.slice(start)) {
      assert.ok(!args.threadId && !args.branchFrom);
      assert.equal(args.prompt.includes('固定目标标记'),scope==='pins');
      assert.doesNotMatch(args.prompt,/未固定内容标记|个人私有习惯|模拟答复-/);
    }
    assert.deepEqual(get(main).threads,threads);
  }
});

test('无副本探索允许多人只读听取意见，分别从拆分前的原生轮次分支，不影响主会话',async t=>{
  const f=teamFixture(t);
  const {main,get,topic,request,send,wait,calls}=f;
  for(const workerId of request.memberIds) await send(main,'拆分前背景',{workerId});
  const child=topic(main,'split',{title:'纯讨论探索'});
  assert.ok(!child.readOnly && !child.sandbox);
  const parent=get(main);
  const pending=opinions(f,{},child.id);
  await wait(pending.activeRunIds[0]);
  for(const args of calls.slice(2)) {
    const i=request.memberIds.indexOf(args.workerId)+1;
    assert.ok(args.projectChat && args.readOnly);
    assert.deepEqual(args.branchFrom,{threadId:'thread-'+i,turnId:'turn-'+i});
    assert.ok(!args.threadId);
  }
  assert.deepEqual(get(main),parent);
  for(const [index,workerId] of request.memberIds.entries()) {
    const {args}=await send(main,'主线继续',{workerId});
    assert.equal(args.threadId,'thread-'+(index+1));
    assert.doesNotMatch(args.prompt,/也谈谈配色|模拟答复-[34]/);
  }
});

for(const status of ['failed','cancelled']) {
  test('只读讨论首位员工'+(status==='failed'?'失败':'取消')+'后其他人继续，重试仅补该员工且不泄露同轮意见',async t=>{
    const f=teamFixture(t,n=>{
      if(n===1 && status==='failed') throw Error('仅第一位失败');
      return {text:'应当独立保留的观点'+n};
    },1);
    const {main,topic,wait,store,act,calls,get}=f;
    topic(main,'tools',{enabled:true});
    topic(main,'lock',{readOnly:true});
    const pending=opinions(f);
    const [first,second]=pending.activeRunIds;
    if(status==='cancelled') act('run.cancel',{runId:first});
    const {run}=await wait(first,status);
    await wait(second);
    const question=pending.entries.at(-1);
    const system=get(main).entries.find(e=>e.runId===first && e.role==='system');
    assert.equal(system.workerId,run.workerId);
    assert.equal(system.discussionId,question.id);
    const other=get(main).entries.find(e=>e.role==='worker' && e.runId===second);
    assert.equal(other.discussionId,question.id);
    if(status==='failed') {
      topic(main,'pin',{entryId:other.id});
      topic(main,'pin',{entryId:question.id});
      topic(main,'lock',{readOnly:false});
      assert.ok(!get(main).readOnly && get(main).externalTools);
    }
    const before=calls.length;
    const retry=act('run.retry',{runId:first});
    const {args}=await wait(retry.id);
    assert.equal(calls.length,before+1);
    assert.equal(args.workerId,run.workerId);
    assert.ok(args.readOnly && args.projectChat);
    assert.equal(args.approveComputerUse,undefined);
    assert.notEqual(args.meetingSession.externalTools,true);
    assert.ok(!args.prompt.includes(other.text));
    assert.equal(args.prompt.split(discussionText).length,2);
    assert.equal(retry.discussionId,question.id);
    assert.equal(store.get('runs',first).retriedBy,retry.id);
    const entries=get(main).entries;
    assert.equal(entries.filter(e=>e.role==='user').length,1);
    assert.deepEqual(entries.find(e=>e.id===question.id).runIds,[retry.id,second]);
    assert.equal(entries.filter(e=>e.role==='worker').length,2);
    assert.deepEqual(entries.find(e=>e.role==='worker' && e.runId===second),other);
    if(status==='failed') {
      assert.ok(get(main).pinnedIds.includes(other.id));
      assert.equal(get(main).readOnly,false);
    }
    assert.throws(()=>act('run.retry',{runId:first}));
  });
}

test('多人听取意见拒绝正常工作话题和无效成员，任一成员验证失败都不派发',t=>{
  const f=teamFixture(t);
  const {main,topic,get,store,artist,developer,ready,act,calls,create}=f;
  const other=create('另一项目');
  assert.throws(()=>opinions(f));
  topic(main,'lock',{readOnly:true});
  const before=get(main);
  assert.throws(()=>opinions(f,{scope:'all'}));
  assert.throws(()=>opinions(f,{memberIds:[artist.id,other.pmId]}));
  assert.throws(()=>opinions(f,{memberIds:[artist.id]}));
  ready.codex=false;
  assert.throws(()=>opinions(f));
  ready.codex=true;
  act('worker.dismiss',{workerId:developer.id});
  assert.throws(()=>opinions(f));
  assert.deepEqual(get(main),before);
  assert.deepEqual(store.rows('runs'),[]);
  assert.equal(calls.length,0);
});

async function discussed(f) {
  const {main,topic,wait,get}=f;
  topic(main,'lock',{readOnly:true});
  const pending=opinions(f,{text:'@小绘 @小程 只读讨论：不要重发的初始参数-712'});
  await wait(pending.activeRunIds[0]);
  topic(main,'lock',{readOnly:false});
  return new Map(get(main).entries.filter(e=>e.discussionId===pending.entries.at(-1).id).map(e=>[e.workerId,e]));
}
const checkpoint=({nativeTurn:{threadId,turnId}})=>({threadId,turnId});

test('只读讨论解锁后多人协作，按各自轮次分支到共享副本，补齐同事意见和新决策，母会话保持独立',async t=>{
  let wave=0;
  const f=teamFixture(t,(n,args)=>{
    if(args.meetingSession.isTopic) return {text:args.workerId===project.pmId?'确认执行夜景方案':'个人意见-'+n};
    if(args.outputSchema?.properties.action) {
      wave++;
      if(wave===1) return plan('dispatch',team.map(w=>assignment(w,'在完整工程副本中写入'+w.role+'配置',[ref.id])));
      if(wave===2) return plan('dispatch',[assignment(developer,'在完整工程副本中修正程序版本')]);
      return plan('deliver');
    }
    const w=team.find(v=>v.id===args.workerId);
    assert.equal(read(args.cwd,'build.txt'),'新构建号');
    if(wave===1) assert.equal(read(args.cwd,join('.inputs',ref.id,ref.name)),'本轮交付标准');
    write(args.cwd,w.name+'.txt',w.role+'-'+wave);
    return {text:'独立协作交付-'+w.name+'-'+wave};
  });
  const {act,main,get,send,store,topic,project,artist,developer,hire,request,finish,calls}=f;
  const newcomer=hire('初雨','测试'),team=[artist,developer,newcomer];
  act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}});
  act('worker.configure',{workerId:artist.id,terminalSandbox:false,computerUseAutoApprove:true});
  const shared=store.sharedWorkspace(project.id),answers=await discussed(f);
  assert.ok(calls.every(a=>a.readOnly && a.cwd===shared));
  await send(main,'最终决策-847：采用夜景');
  const before=get(main),start=calls.length;
  write(shared,'build.txt','新构建号');
  const ref=act('project.attach',{projectId:project.id,name:'交付要求.txt',contentBase64:Buffer.from('本轮交付标准').toString('base64')});
  const context='近期对话\n用户：最终决策-847：采用夜景\n负责人：确认执行夜景方案';
  const room=await finish(topic(main,'auto',{...request,memberIds:team.map(w=>w.id),mentions:team.map(mention),
    text:request.text+'，@初雨 做测试',context,artifactIds:[ref.id]}));
  const turns=calls.slice(start),by=w=>turns.filter(a=>a.workerId===w.id);
  const [host]=by({id:project.pmId}),[fresh]=by(newcomer);
  assert.equal(turns.length,7);
  assert.ok(host.readOnly);
  for(const a of [host,fresh]) {
    assert.ok(!a.threadId && !a.branchFrom);
    assert.equal(meetingRecord(a).sourceContext,context);
    assert.doesNotMatch(a.prompt,/个人意见-|初始参数-712/);
  }
  for(const a of turns) {
    assert.equal(a.meetingSession.compactTools,true);
    assert.ok(a.terminalSandbox);
    assert.equal(a.approveComputerUse,undefined);
    assert.doesNotMatch(a.prompt,/使用 Computer Use/);
  }
  for(const [w,other] of [[artist,developer],[developer,artist]]) {
    const [a]=by(w);
    assert.deepEqual(a.branchFrom,checkpoint(answers.get(w.id)));
    assert.ok(!a.threadId && !a.projectChat && !a.readOnly);
    assert.ok(a.cwd.startsWith(join(shared,'..','Run-')));
    assert.equal(a.prompt.split(answers.get(other.id).text).length,2);
    assert.ok(!a.prompt.includes(answers.get(w.id).text));
    assert.doesNotMatch(a.prompt,/初始参数-712/);
    assert.match(meetingRecord(a).sourceContext,/最终决策-847/);
    assert.match(meetingRecord(a).sourceContext,/确认执行夜景方案/);
  }
  const [original,follow]=by(developer);
  assert.equal(follow.threadId,'thread-'+(calls.indexOf(original)+1));
  assert.ok(!follow.branchFrom);
  assert.equal(meetingRecord(follow).sourceContext,undefined);
  assert.equal(read(shared,'小绘.txt'),'美术-1');
  assert.equal(read(shared,'小程.txt'),'程序-2');
  assert.equal(read(shared,'初雨.txt'),'测试-1');
  assert.equal(room.sourceContext,context);
  assert.deepEqual(get(main),before);
  const next=await send(main,'继续原方向',{workerId:developer.id});
  assert.equal(next.args.threadId,answers.get(developer.id).nativeTurn.threadId);
  assert.doesNotMatch(next.args.prompt,/独立协作交付|在完整工程副本中修正/);
});

test('协作创建时冻结原生切点和增量，之后原话题单聊不进入本次分工',async t=>{
  const gate=Promise.withResolvers();
  const f=teamFixture(t,async(n,args)=>{
    if(!args.outputSchema?.properties.action) return;
    if(args.threadId) return plan('deliver');
    await gate.promise;
    return plan('dispatch',[assignment(artist,'设计'),assignment(developer,'开发')]);
  });
  const {main,request,topic,artist,developer,get,finish,calls}=f;
  const answers=await discussed(f);
  const room=topic(main,'auto',{...request,context:'已确认的协作背景'});
  try {
    await until(()=>calls.some(a=>a.meetingSession.roomId===room.id));
    topic(main,'send',{workerId:artist.id,text:'派工后私下提出的另一个分支'});
    await until(()=>!get(main).activeRunIds.length);
  } finally { gate.resolve(); }
  await finish(room);
  const workers=calls.filter(a=>a.meetingSession.roomId===room.id&&!a.outputSchema);
  assert.equal(workers.length,2);
  for(const a of workers) {
    assert.deepEqual(a.branchFrom,checkpoint(answers.get(a.workerId)));
    assert.doesNotMatch(a.prompt,/派工后私下提出的另一个分支/);
  }
});

test('协作仅本条、仅固定、手工编辑背景和清理后均不分支，外部工具独立生效',async t=>{
  const f=teamFixture(t,(n,args)=>{
    if(args.outputSchema?.properties.action) return args.threadId?plan('deliver'):
      plan('dispatch',[assignment(artist,'设计'),assignment(developer,'开发')]);
  });
  const {main,request,topic,artist,developer,finish,calls}=f;
  const answers=await discussed(f);
  async function run(fields) {
    const room=await finish(topic(main,'auto',{...request,...fields}));
    return calls.filter(a=>a.meetingSession.roomId===room.id&&!a.outputSchema);
  }
  const context='仅采用这段手工交接文字';
  for(const fields of [{scope:'only'},{scope:'pins',context},
      {inheritDiscussion:false,context},{context,contextEdited:true},{context:'',contextEdited:true}]) {
    const workers=await run(fields);
    assert.equal(workers.length,2);
    for(const a of workers) {
      assert.ok(!a.branchFrom && !a.threadId);
      assert.equal(meetingRecord(a).sourceContext,fields.context||undefined);
      assert.doesNotMatch(a.prompt,/模拟答复-[12]|初始参数-712/);
    }
  }
  for(const a of await run({context,contextEdited:false,externalTools:true})) {
    assert.deepEqual(a.branchFrom,checkpoint(answers.get(a.workerId)));
    assert.match(meetingRecord(a).sourceContext,/模拟答复-[12]/);
    assert.doesNotMatch(a.prompt,/初始参数-712/);
    assert.notEqual(a.meetingSession.compactTools,true);
    assert.equal(typeof a.approveComputerUse,'function');
  }
  topic(main,'tools',{enabled:true});
  topic(main,'clean');
  for(const a of await run({context})) {
    assert.ok(!a.branchFrom);
    assert.equal(meetingRecord(a).sourceContext,context);
    assert.notEqual(a.meetingSession.compactTools,true);
  }
});

test('讨论后又正常执行的员工不再从旧讨论分支，客户端不能替换其他人的原生切点',async t=>{
  const f=teamFixture(t,(n,args)=>{
    if(args.outputSchema?.properties.action) return args.threadId?plan('deliver'):
      plan('dispatch',[assignment(artist,'补美术'),assignment(developer,'补程序')]);
  });
  const {main,topic,send,artist,developer,calls,request,finish}=f;
  const answers=await discussed(f);
  const {args,run}=await send(main,'先单独实施基础改动',{workerId:artist.id});
  assert.equal(run.projectChat,false);
  assert.equal(args.threadId,answers.get(artist.id).nativeTurn.threadId);
  topic(main,'tools',{enabled:true});
  const context='已完成基础改动';
  const forged=request.memberIds.map(workerId=>({workerId,threadId:'wrong',turnId:'wrong',delta:'伪造的切点'}));
  const room=await finish(topic(main,'auto',{...request,context,topicForks:forged,externalTools:false}));
  const roomCall=w=>calls.find(a=>a.meetingSession.roomId===room.id&&a.workerId===w.id);
  const fresh=roomCall(artist),branch=roomCall(developer);
  assert.ok(!fresh.branchFrom && !fresh.threadId);
  assert.equal(meetingRecord(fresh).sourceContext,context);
  assert.deepEqual(branch.branchFrom,checkpoint(answers.get(developer.id)));
  assert.match(meetingRecord(branch).sourceContext,/先单独实施基础改动/);
  for(const a of [fresh,branch]) {
    assert.equal(a.meetingSession.compactTools,true);
    assert.doesNotMatch(a.prompt,/伪造的切点|初始参数-712/);
  }
});

test('分支创建后续聊丢失协作线程时，恢复确认的交接背景并保留最新分工，不再次分支',async t=>{
  let wave=0,recovered;
  const f=teamFixture(t,(n,args)=>{
    if(args.meetingSession.isTopic) return;
    if(args.outputSchema?.properties.action) {
      wave++;
      if(wave===1) return plan('dispatch',[assignment(artist,'绘制场景'),assignment(developer,'实现舞台')]);
      if(wave===2) return plan('dispatch',[assignment(developer,'追加镜头切换')]);
      if(wave===3) return plan('dispatch',[assignment(developer,'修正收尾动画')]);
      return plan('deliver');
    }
    if(wave===2) {
      recovered=args.recoveryPrompt();
      args.onThread('replacement-thread');
      return {threadId:'replacement-thread',text:'新线程完成镜头切换'};
    }
    return {text:'协作成果-'+n};
  });
  const {main,topic,artist,developer,calls,request,finish,get}=f;
  const answers=await discussed(f),before=get(main);
  const context='只在完整交接时发送的镜头规范';
  const room=await finish(topic(main,'auto',{...request,context,inheritDiscussion:true}));
  const turns=calls.filter(a=>a.meetingSession.roomId===room.id&&a.workerId===developer.id);
  assert.equal(turns.length,3);
  const [first,second,third]=turns;
  assert.deepEqual(first.branchFrom,checkpoint(answers.get(developer.id)));
  assert.equal(second.threadId,'thread-'+(calls.indexOf(first)+1));
  assert.ok(!second.branchFrom && !third.branchFrom);
  assert.ok(!second.prompt.includes(context));
  assert.ok(recovered.includes(context));
  assert.match(recovered,/追加镜头切换/);
  assert.match(recovered,/协作成果-/);
  assert.doesNotMatch(recovered,/初始参数-712/);
  assert.equal(third.threadId,'replacement-thread');
  assert.deepEqual(get(main),before);
});

test('协作缺失原生轮次或首轮分支不可用时使用确认背景，按需签出后只续接新线程',async t=>{
  let recovered;
  const f=teamFixture(t,(n,args)=>{
    if(args.meetingSession.isTopic) return args.workerId===developer.id?{turnId:null}:{};
    if(args.outputSchema?.properties.action) return args.threadId?plan('deliver'):
      plan('dispatch',[assignment(artist,'修正场景'),assignment(developer,'编写说明')]);
    if(args.workerId===artist.id) {
      if(!args.threadId) {
        recovered=args.recoveryPrompt();
        return {text:'<checkout>{"edit":["scene.txt"]}</checkout>'};
      }
      assert.equal(read(args.cwd,'scene.txt'),'旧场景');
      write(args.cwd,'scene.txt','新场景');
    }
  });
  const {act,main,project,store,request,topic,artist,developer,finish,calls}=f;
  act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}});
  const answers=await discussed(f);
  const shared=store.sharedWorkspace(project.id);
  write(shared,'scene.txt','旧场景');
  const context='仅当退回文字时可见的设计说明';
  const room=await finish(topic(main,'auto',{...request,context,inheritDiscussion:true}));
  const by=w=>calls.filter(a=>a.meetingSession.roomId===room.id&&a.workerId===w.id);
  const [first,follow]=by(artist),[fresh]=by(developer);
  assert.deepEqual(first.branchFrom,checkpoint(answers.get(artist.id)));
  assert.ok(first.prompt.includes(answers.get(developer.id).text));
  assert.ok(!first.prompt.includes(context));
  assert.equal(meetingRecord({prompt:recovered}).sourceContext,context);
  assert.match(recovered,/修正场景/);
  assert.doesNotMatch(recovered,/初始参数-712|模拟答复-[12]/);
  assert.ok(!fresh.branchFrom && !fresh.threadId);
  assert.equal(meetingRecord(fresh).sourceContext,context);
  assert.equal(by(artist).length,2);
  assert.equal(follow.threadId,'thread-'+(calls.indexOf(first)+1));
  assert.ok(!follow.branchFrom);
  assert.equal(read(shared,'scene.txt'),'新场景');
});

test('多位 @ 发起独立协作，PM 分轮派给小绘和小程，原文、附件和美术成果传到实际工位',async t=>{
  let wave=0;
  const {act,store,main,project,artist,developer,request,send,topic,finish,get,calls}=teamFixture(t,(n,args)=>{
    if(args.outputSchema?.properties.action) {
      wave++;
      if(wave===1) return plan('dispatch',[assignment(artist,'制作主图',[ref.id],'art')],[],'files');
      if(wave===2) return plan('dispatch',[assignment(developer,'集成主图',[ref.id,file('hero.png').id])],[],'files');
      return plan('deliver',[],[file('hero.png').id,file('game.js').id],'files');
    }
    if(args.workerId===artist.id) write(args.cwd,'hero.png',png);
    if(args.workerId===developer.id) write(args.cwd,'game.js','show("hero.png")');
  });
  const file=name=>store.rows('artifacts').find(a=>a.name===name);
  const ref=act('project.attach',{projectId:project.id,name:'需求.txt',contentBase64:Buffer.from('使用冷色调').toString('base64')});
  const context='设计约束为十六比九';
  await send(main,'不应带给协作的私人草案');
  const before=get(main);
  const room=topic(main,'auto',{...request,artifactIds:[ref.id],context});
  assert.equal(room.mode,'collaboration');
  assert.equal(room.sourceTopicId,main);
  assert.equal(room.hostId,project.pmId);
  assert.deepEqual(room.memberIds,request.memberIds);
  assert.deepEqual(room.mentions,request.mentions);
  assert.equal(room.sourceContext,context);
  assert.equal(room.entries[0].text,collaborationText);
  assert.deepEqual(room.inputIds,[ref.id]);
  assert.deepEqual(room.entries[0].artifactIds,[ref.id]);
  const done=await finish(room);
  assert.deepEqual(done.workerIds,request.memberIds);
  assert.deepEqual(done.resultArtifactIds,[file('hero.png').id,file('game.js').id]);
  const [pm,art,pmNext,program,pmFinal]=calls.slice(1);
  assert.deepEqual(calls.slice(1).map(a=>a.workerId),[project.pmId,artist.id,project.pmId,developer.id,project.pmId]);
  assert.ok(!pm.threadId);
  assert.equal(pmNext.threadId,'thread-2');
  assert.equal(pmFinal.threadId,'thread-2');
  assert.deepEqual(meetingRecord(pm).mentions,request.mentions);
  assert.deepEqual(meetingRecord(pm).pendingMentions,request.memberIds);
  assert.deepEqual(meetingRecord(pmNext).pendingMentions,[developer.id]);
  assert.deepEqual(meetingRecord(pmFinal).pendingMentions,[]);
  assert.deepEqual(meetingRecord(art).mentions,[mention(artist)]);
  assert.deepEqual(meetingRecord(program).mentions,[mention(developer)]);
  for(const args of [pm,art,program]) {
    assert.ok(args.prompt.includes(collaborationText));
    assert.ok(args.prompt.includes(context));
    assert.ok(args.prompt.includes(ref.id));
    assert.doesNotMatch(args.prompt,/不应带给协作的私人草案/);
  }
  for(const args of [art,program]) assert.equal(read(args.cwd,join('.inputs',ref.id,ref.name)),'使用冷色调');
  assert.ok(art.art);
  assert.match(art.prompt,/制作主图/);
  assert.match(program.prompt,/集成主图/);
  assert.deepEqual(readFileSync(join(program.cwd,'.inputs',file('hero.png').id,'hero.png')),png);
  assert.deepEqual(get(main),before);
  const next=await send(main,'继续私下讨论');
  assert.equal(next.args.threadId,'thread-1');
  assert.doesNotMatch(next.args.prompt,/设计约束为十六比九|集成主图|协调分工与交付/);
});

test('三人协作保留重复点名原文，PM 漏派后补派最后一人才可提交验收',async t=>{
  let wave=0;
  const {main,artist,developer,hire,request,topic,finish,calls}=teamFixture(t,(n,args)=>{
    if(!args.outputSchema?.properties.action) return;
    wave++;
    if(wave===1) return plan('dispatch',[assignment(artist,'出美术方案'),assignment(developer,'出程序方案')]);
    if(wave===3) return plan('dispatch',[assignment(tester,'验收方案')]);
    return plan('deliver');
  });
  const tester=hire('安然','测试');
  const label=tester.name+'（'+tester.employeeNo+'）';
  const text=collaborationText+'，@'+label+'来测试，@小绘补充配色。';
  const memberIds=[...request.memberIds,tester.id],mentions=[...request.mentions,{workerId:tester.id,label}];
  const room=topic(main,'auto',{...request,text,memberIds,mentions});
  assert.deepEqual(room.memberIds,memberIds);
  assert.deepEqual(room.mentions,mentions);
  assert.equal(room.entries[0].text,text);
  const done=await finish(room);
  assert.equal(wave,4);
  assert.deepEqual(new Set(done.workerIds),new Set(memberIds));
  const hosts=calls.filter(args=>args.outputSchema?.properties.action);
  assert.ok(hosts[0].prompt.includes(text));
  assert.deepEqual(meetingRecord(hosts[0]).pendingMentions,memberIds);
  assert.deepEqual(meetingRecord(hosts[2]).pendingMentions,[tester.id]);
  const assigned=calls.filter(args=>!args.outputSchema);
  assert.deepEqual(assigned.map(args=>args.workerId).sort(),[...memberIds].sort());
  assert.ok(assigned.every(args=>args.prompt.includes(text)));
});

test('PM 收到提醒后仍遗漏点名成员时暂停，不把部分结果送去验收',async t=>{
  let wave=0;
  const {main,artist,request,topic,finish,calls}=teamFixture(t,(n,args)=>{
    if(args.outputSchema?.properties.action) return ++wave===1?
      plan('dispatch',[assignment(artist,'先定美术风格')]):plan('deliver');
  });
  const room=await finish(topic(main,'auto',request),'clarify');
  assert.equal(wave,3);
  assert.equal(calls.length,4);
  assert.deepEqual(room.workerIds,[artist.id]);
  assert.deepEqual(room.resultArtifactIds,[]);
  assert.deepEqual(room.activeRunIds,[]);
});

test('协作仅转交所选上下文，固定要点和仅本条均禁止 PM 与执行人使用个人记忆',async t=>{
  const {main,project,act,store,artist,developer,topic,request,finish,calls}=teamFixture(t,(n,args)=>{
    if(args.outputSchema?.properties.action) return args.threadId?plan('deliver'):
      plan('dispatch',[assignment(artist,'分析美术要求'),assignment(developer,'分析程序要求')]);
  });
  for(const workerId of [project.pmId,...request.memberIds]) act('memory.save',{
    projectId:project.id,workerId,kind:'lesson',title:'个人方法',content:'不可转交的个人经验'
  });
  const context='只保留固定的色调';
  for(const scope of ['pins','only']) {
    const start=calls.length;
    const room=await finish(topic(main,'auto',{...request,scope,...(scope==='pins'?{context}:{})}));
    assert.equal(room.noPersonalMemory,true);
    assert.equal(room.sourceContext||'',scope==='pins'?context:'');
    assert.ok(room.runIds.every(id=>store.get('runs',id).noPersonalMemory===true));
    for(const args of calls.slice(start)) {
      assert.doesNotMatch(args.prompt,/不可转交的个人经验/);
      if(!args.threadId) assert.equal(args.prompt.includes(context),scope==='pins');
    }
  }
});

test('协作在建单前拒绝只读、探索、失效成员、错误点名、跨项目附件及越界上下文',t=>{
  const {main,project,act,store,artist,developer,ready,hire,request,topic,create,calls}=teamFixture(t);
  const other=create('其他项目');
  const foreign=act('project.attach',{projectId:other.id,name:'外部.txt',contentBase64:'YQ=='});
  const extra=hire('第三人','测试');
  const branch=topic(main,'split',{title:'隔离验证',workspace:true});
  const counts=()=>['meetings','tasks','runs'].map(table=>store.rows(table).length);
  const before=counts();
  const start=changes=>topic(main,'auto',{...request,...changes});
  assert.throws(()=>topic(branch.id,'auto',request),/带回/);
  topic(main,'lock',{readOnly:true});
  assert.throws(()=>start(),/只读/);
  topic(main,'lock',{readOnly:false});
  assert.throws(()=>start({pmId:extra.id}),/经理/);
  assert.throws(()=>start({memberIds:[project.pmId,...request.memberIds]}),/经理/);
  assert.throws(()=>start({memberIds:[artist.id,artist.id]}));
  assert.throws(()=>start({memberIds:[artist.id,other.pmId]}));
  assert.throws(()=>start({artifactIds:[foreign.id]}));
  assert.throws(()=>start({context:'字'.repeat(6001)}));
  assert.throws(()=>start({scope:'only',context:'不可附带'}));
  assert.throws(()=>start({scope:'all'}));
  for(const key of ['inheritDiscussion','contextEdited','externalTools'])
    assert.throws(()=>start({[key]:'false'}),/交接选项/);
  assert.throws(()=>start({text:'缺少点名的原文'}));
  for(const mentions of [null,[null],[mention(artist),mention(artist)],[mention(extra)],
    [{workerId:project.pmId,label:'负责人'}],[{workerId:artist.id,label:developer.name}]]) {
    assert.throws(()=>start({mentions}));
  }
  ready.codex=false;
  assert.throws(()=>start(),/未就绪/);
  ready.codex=true;
  act('worker.dismiss',{workerId:developer.id});
  assert.throws(()=>start(),/离职/);
  assert.deepEqual(counts(),before);
  assert.equal(calls.length,0);
});

const outcomeMarkers=/整体验收-A70|底图-A01|路线-D02|质量-Q03|stage-night-v2/;
async function outcomeFixture(t,{revise=false,missingPoint=false,topicReply,continueReply}={}) {
  let wave=0,origin;
  const f=teamFixture(t,(n,args)=>{
    if(args.meetingSession.isTopic) return topicReply?.(args);
    if(args.meetingSession.roomId!==origin.id) {
      if(args.outputSchema?.properties.action) return args.threadId?plan('deliver'):
        plan('dispatch',team.map(w=>assignment(w,'继续处理'+w.role)));
      return continueReply?.(args)??{text:'续作成果-'+n};
    }
    const reopened=f.get(origin.id).revision>1;
    if(args.outputSchema?.properties.action) {
      wave++;
      if(wave===1) return plan('dispatch',team.map(w=>assignment(w,'制作'+w.role+'配置')),[],'files');
      if(revise && wave===2) return plan('dispatch',[assignment(developer,'修订路线参数')],[],'files');
      if(reopened && wave===3) return plan('dispatch',[assignment(developer,'在完整工程副本中修订路线')],[],'files');
      const versions=store.rows('artifacts').filter(a=>a.taskId===origin.taskId);
      const ids=files.map(name=>versions.findLast(a=>a.name===name).id);
      const result=JSON.parse(plan('deliver',[],ids,'files').text);
      return {text:JSON.stringify({...result,summary:reopened?'路线修订验收-A71':'夜景整体验收-A70'})};
    }
    if(revise && wave===1 && args.workerId===developer.id) return {text:'已废弃的路线-D00'};
    const i=team.findIndex(w=>w.id===args.workerId);
    const marker=reopened?'新版路线-D03':markers[i];
    write(args.cwd,files[i],marker);
    return {text:marker+(i===0?'\n接口：stage-night-v2\n调试：应丢弃的日志\n~~~\n接口：调试专用旧样例\n~~~':''),
      ...(missingPoint && i===2?{turnId:null}:{})};
  });
  const {act,topic,project,main,store,artist,developer,hire,finish}=f;
  const team=[artist,developer,hire('初雨','测试')];
  const files=['sky.txt','route.js','smoke.md'],markers=['底图-A01','路线-D02','质量-Q03'];
  const request={...f.request,text:collaborationText+'，@初雨 做测试',memberIds:team.map(w=>w.id),mentions:team.map(mention)};
  act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}});
  origin=topic(main,'auto',request);
  const room=await finish(origin);
  const accept=()=>act('meeting.accept',{meetingId:room.id,revision:room.revision});
  const withdraw=()=>topic(main,'withdrawOutcome',{linkedId:room.id});
  const continuation={...request,continueRoomId:room.id};
  return {...f,get store(){return f.store;},room,team,markers,files,request,accept,withdraw,continuation};
}

test('协作只有验收后自动回流一次，按人关联最新工作与文件，不追加发言或个人长期记忆',async t=>{
  const {main,room,team,markers,files,accept,get,store,calls}=await outcomeFixture(t,{revise:true});
  const before=get(main),count=calls.length;
  assert.equal(room.status,'review');
  assert.equal(before.outcomes?.length||0,0);
  assert.equal(accept().status,'completed');
  assert.throws(accept);
  const after=get(main);
  assert.deepEqual(after.entries,before.entries);
  assert.equal(calls.length,count);
  assert.equal(after.outcomes.length,1);
  const [outcome]=after.outcomes;
  assert.ok(outcome.id && Date.parse(outcome.createdAt));
  assert.equal(outcome.roomId,room.id);
  assert.equal(outcome.title,room.title);
  assert.match(outcome.summary,/整体验收-A70/);
  assert.match(outcome.shared,/stage-night-v2/);
  assert.equal(outcome.workers.length,team.length);
  for(const [i,w] of team.entries()) {
    const item=outcome.workers.find(v=>v.workerId===w.id);
    const last=room.entries.findLast(v=>v.role==='worker'&&v.workerId===w.id);
    assert.equal(item.entryId,last.id);
    assert.ok(item.summary.includes(markers[i]));
    assert.ok(item.files.includes(files[i]));
  }
  assert.doesNotMatch(JSON.stringify(outcome),/已废弃的路线-D00|应丢弃的日志|调试专用旧样例/);
  assert.deepEqual(store.rows('memories'),[]);
  assert.deepEqual(store.rows('policies'),[]);
});

test('验收结果重启后随原话题按人增量注入，仅本条、仅固定和未参与者不继承',async t=>{
  const f=await outcomeFixture(t);
  const {main,team,markers,files,calls,request,hire,topic,accept,restart,send,wait}=f;
  const guest=hire('访客','观察');
  accept();
  await restart();
  topic(main,'lock',{readOnly:true});
  for(const scope of ['pins','only']) {
    const {args}=await send(main,'只核对指定内容',{workerId:team[0].id,scope});
    assert.doesNotMatch(args.prompt,outcomeMarkers);
  }
  const outsider=await send(main,'独立分析',{workerId:guest.id});
  assert.doesNotMatch(outsider.args.prompt,outcomeMarkers);
  const start=calls.length;
  const group=opinions(f,{memberIds:request.memberIds,text:'@小绘 @小程 @初雨 分别说说上次结果'});
  await wait(group.activeRunIds[0]);
  assert.equal(calls.length,start+team.length);
  for(const [i,w] of team.entries()) {
    const {prompt}=calls.slice(start).find(a=>a.workerId===w.id);
    assert.ok(prompt.includes(markers[i]) && prompt.includes(files[i]));
    assert.match(prompt,/stage-night-v2/);
    for(const [j,marker] of markers.entries()) if(i!==j) {
      assert.ok(!prompt.includes(marker));
      assert.ok(!prompt.includes(files[j]));
    }
  }
  const next=await send(main,'接着说',{workerId:team[1].id});
  assert.ok(next.args.threadId);
  assert.doesNotMatch(next.args.prompt,outcomeMarkers);
  const lead=await send(main,'汇总上次交付');
  assert.match(lead.args.prompt,/整体验收-A70/);
  const continued=await send(main,'再说一句');
  assert.equal(continued.args.threadId,'thread-'+(calls.indexOf(lead.args)+1));
  assert.doesNotMatch(continued.args.prompt,outcomeMarkers);
});

test('验收时原话题正在回答，回流从下一轮生效，同一任务再次验收只更新一次结果',async t=>{
  const gate=Promise.withResolvers();
  const f=await outcomeFixture(t,{topicReply:()=>gate.promise});
  const {main,room,developer,get,act,topic,wait,send,calls,finish,accept}=f;
  const workerId=developer.id;
  topic(main,'lock',{readOnly:true});
  const pending=topic(main,'send',{text:'验收前的提问',workerId});
  try {
    await until(()=>calls.some(a=>a.meetingSession.roomId===main));
    assert.doesNotMatch(calls.at(-1).prompt,outcomeMarkers);
    accept();
  } finally { gate.resolve(); }
  await wait(pending.activeRunIds[0]);
  const first=await send(main,'接着说',{workerId});
  assert.match(first.args.prompt,/路线-D02/);
  act('task.reopen',{meetingId:room.id,revision:room.revision});
  const revised=await finish(act('meeting.say',{meetingId:room.id,text:'更新路线配置'}));
  assert.match(get(main).outcomes[0].summary,/整体验收-A70/);
  act('meeting.accept',{meetingId:room.id,revision:revised.revision});
  const items=get(main).outcomes;
  assert.equal(items.length,1);
  assert.match(items[0].summary,/修订验收-A71/);
  const update=await send(main,'新的交付如何？',{workerId});
  assert.match(update.args.prompt,/新版路线-D03/);
  assert.doesNotMatch(update.args.prompt,/路线-D02/);
  const again=await send(main,'继续',{workerId});
  assert.doesNotMatch(again.args.prompt,/新版路线-D03/);
});

test('撤销回流后不复用受影响的会话或衍生回答，保留可见消息和已验收工程文件',async t=>{
  const {main,project,team,markers,files,accept,withdraw,topic,send,get,store,room,continuation,hire}=await outcomeFixture(t,{
    topicReply:a=>({text:a.prompt.includes('底图-A01')?'回流衍生答复-P17':
      a.prompt.includes('回流衍生答复-P17')?'间接衍生答复-X18':'通用回答'})
  });
  accept();
  topic(main,'lock',{readOnly:true});
  const {args}=await send(main,'你上次做了什么？',{workerId:team[0].id});
  assert.match(args.prompt,/底图-A01/);
  const guest=hire('访客','观察');
  const next=await send(main,'请结合上一条回答再看看',{workerId:guest.id});
  assert.match(next.args.prompt,/回流衍生答复-P17/);
  assert.doesNotMatch(next.args.prompt,outcomeMarkers);
  const before=get(main),oldThreads=new Set(Object.values(before.threads).map(v=>v.threadId));
  assert.match(before.entries.at(-1).text,/间接衍生答复-X18/);
  withdraw();
  assert.deepEqual(get(main).entries.map(e=>e.text),before.entries.map(e=>e.text));
  for(const w of [guest,...team]) {
    const {args:a}=await send(main,'重新独立分析',{workerId:w.id});
    assert.ok(!oldThreads.has(a.threadId));
    assert.doesNotMatch(a.prompt,outcomeMarkers);
    assert.doesNotMatch(a.prompt,/回流衍生答复-P17|间接衍生答复-X18/);
  }
  assert.equal(get(room.id).status,'completed');
  const shared=store.sharedWorkspace(project.id);
  for(const [i,file] of files.entries()) assert.equal(read(shared,file),markers[i]);
  topic(main,'lock',{readOnly:false});
  assert.throws(()=>topic(main,'auto',continuation));
});

test('按分工自动匹配每人的最后执行步骤，无切点员工和主持人获得相应文字背景',async t=>{
  let recovered;
  const {main,team,markers,calls,room,project,accept,topic,send,finish,request}=await outcomeFixture(t,{
    revise:true,missingPoint:true,
    continueReply:a=>{ if(a.workerId===team[0].id) recovered=a.recoveryPrompt(); }
  });
  const previous=calls.filter(a=>a.meetingSession.roomId===room.id);
  accept();
  await send(main,'验收后新增决定-K77');
  const follow=await finish(topic(main,'auto',{...request,
    text:'@小绘 修改 sky.txt，@小程 修改 route.js，@初雨 更新 smoke.md',context:'用户：验收后新增决定-K77'}));
  const turns=calls.filter(a=>a.meetingSession.roomId===follow.id);
  const host=turns.find(a=>a.workerId===project.pmId);
  assert.ok(!host.branchFrom && !host.threadId);
  assert.match(host.prompt,/整体验收-A70/);
  assert.match(recovered,/底图-A01/);
  assert.match(recovered,/stage-night-v2/);
  assert.match(recovered,/验收后新增决定-K77/);
  assert.doesNotMatch(recovered,/路线-D02|质量-Q03/);
  for(const [i,w] of team.entries()) {
    const current=turns.find(a=>a.workerId===w.id);
    assert.ok(!current.threadId);
    assert.match(current.prompt,/验收后新增决定-K77/);
    assert.match(current.prompt,/stage-night-v2/);
    if(i===2) {
      assert.ok(!current.branchFrom);
      assert.ok(current.prompt.includes(markers[i]));
      assert.doesNotMatch(current.prompt,/已废弃的路线-D00|底图-A01|路线-D02/);
    } else {
      const first=previous.find(a=>a.workerId===w.id);
      const last=previous.findLast(a=>a.workerId===w.id);
      assert.deepEqual(current.branchFrom,{threadId:'thread-'+(calls.indexOf(first)+1),turnId:'turn-'+(calls.indexOf(last)+1)});
    }
  }
});

test('单人点名自动沿用验收点，连续修改复用本人的工作会话，新对象和日常讨论保持独立',async t=>{
  let latest,restored;
  const f=await outcomeFixture(t,{topicReply:a=>{
    if(a.branchFrom) {
      assert.ok(a.meetingSession.workHandoff && a.terminalSandbox);
      restored=a.recoveryPrompt();
    }
    if(a.readOnly) return {text:'讨论专用'};
    write(a.cwd,latest,latest+'-v2');
    return {text:'修改完成 '+latest};
  }});
  const {main,team,accept,room,topic,send,get,store,project,restart}=f;
  const workerId=team[0].id,ask=text=>send(main,text,{workerId,mentioned:true});
  accept();
  topic(main,'lock',{readOnly:true});
  const before=await ask('你觉得 sky.txt 现在怎么样？');
  assert.ok(!before.args.branchFrom && before.args.readOnly);
  topic(main,'lock',{readOnly:false});
  latest='sky.txt';
  const first=await ask('修改 sky.txt');
  const source=room.entries.findLast(e=>e.workerId===workerId);
  assert.deepEqual(first.args.branchFrom,checkpoint(source));
  assert.match(restored,/底图-A01/);
  assert.doesNotMatch(restored,/路线-D02/);
  assert.match(first.args.prompt,/讨论专用/);
  const edited=get(main).entries.at(-1).nativeTurn;
  const second=await ask('再把眼睛改成蓝色');
  assert.equal(second.args.threadId,edited.threadId);
  assert.equal(second.run.workId,first.run.workId);
  assert.ok(!second.args.branchFrom);
  await restart();
  latest='shop.txt';
  const fresh=await ask('帮我设计一个新的商店界面，写入 shop.txt');
  assert.ok(!fresh.args.threadId && !fresh.args.branchFrom);
  assert.notEqual(fresh.run.workId,first.run.workId);
  assert.doesNotMatch(fresh.args.prompt,/sky\.txt|底图-A01|stage-night-v2|眼睛|讨论专用/);
  const count=f.store.rows('runs').length,original=get(main);
  const text='把刚才的颜色调暗一点';
  const pending=topic(main,'send',{text,mentioned:true,workerId});
  assert.equal(pending.clarification.workerId,workerId);
  assert.match(pending.clarification.question,/shop\.txt/);
  assert.match(pending.clarification.question,/sky\.txt/);
  assert.equal(f.store.rows('runs').length,count);
  assert.deepEqual(get(main),original);
  latest='sky.txt';
  const clarified=await send(main,text,{workerId,mentioned:true,clarification:'sky.txt'});
  assert.equal(clarified.args.threadId,edited.threadId);
  assert.doesNotMatch(clarified.args.prompt,/shop\.txt/);
  assert.equal(read(f.store.sharedWorkspace(project.id),'shop.txt'),'shop.txt-v2');
  topic(main,'lock',{readOnly:true});
  const again=await ask('再聊聊图像颜色');
  assert.equal(again.args.threadId,before.run.codexThreadId);
});

test('跨多个员工和不同交付的自动分工，一人对象不明时整组先澄清，未开任务不派工',async t=>{
  const f=await outcomeFixture(t,{topicReply:a=>{
    write(a.cwd,'shop.txt','shop');
    return {text:'新的商店背景'};
  }});
  const {main,team,accept,room,topic,send,get,store,request,finish,calls}=f;
  accept();
  await send(main,'设计一个新的商店背景，保存 shop.txt',{mentioned:true,workerId:team[0].id});
  const shop=checkpoint(get(main).entries.at(-1));
  const params={...request,text:'@小绘 把刚才的颜色调暗一点，@小程 更新 route.js，@初雨 新建一个任务'};
  const count=()=>[store.rows('tasks').length,store.rows('runs').length,calls.length];
  const before=count();
  const pending=topic(main,'auto',params);
  assert.equal(pending.clarification.workerId,team[0].id);
  assert.deepEqual(count(),before);
  const follow=await finish(topic(main,'auto',{...params,clarification:'商店背景'}));
  const call=i=>calls.find(a=>a.meetingSession.roomId===follow.id && a.workerId===team[i].id);
  assert.deepEqual(call(0).branchFrom,shop);
  assert.deepEqual(call(1).branchFrom,checkpoint(room.entries.findLast(e=>e.workerId===team[1].id)));
  assert.ok(!call(2).branchFrom && !call(2).threadId);
  assert.match(call(0).prompt,/商店背景/);
  assert.doesNotMatch(call(2).prompt,/底图-A01|质量-Q03|路线-D02/);
});

// Each new room gets its own first assignment. Later coordination can finish
// after a member redo without relying on the old room's exact file inventory.
function undoFixture(t,shared=true) {
  const started=new Set(),responses=new Map();
  const f=teamFixture(t,async(n,args)=>{
    if(args.outputSchema?.properties.action) {
      const id=args.meetingSession.roomId;
      const batch=f.get(id).undoBatch||id;
      if(started.has(batch)) return plan('deliver');
      started.add(batch);
      return plan('dispatch',[assignment(artist,'调整美术配色'),assignment(developer,'更新程序参数')]);
    }
    if(args.readOnly) return {text:'仅查看交付'};
    return responses.get(args.workerId)?.(args);
  });
  const {project,main,artist,developer,act,topic,get,send,request,finish}=f;
  if(shared) act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}});
  const dir=f.store.runDir({projectId:project.id,workerId:artist.id,shared});
  function edit(w,files,text='已更新',gate) {
    responses.set(w.id,async({cwd,checkout})=>{
      const names=Object.keys(files),exists=name=>existsSync(join(dir,name));
      checkout?.({edit:names.filter(exists),add:names.filter(name=>!exists(name))});
      for(const [name,value] of Object.entries(files)) {
        if(value===null) unlinkSync(join(cwd,name));
        else write(cwd,name,value);
      }
      if(gate) await gate.promise;
      return {text};
    });
  }
  const ask=(text,fields)=>send(main,text,{mentioned:true,workerId:artist.id,...fields});
  async function seedArt() {
    edit(artist,{'hero.txt':'角色原稿'},'角色初稿');
    const hero=await ask('新建角色立绘，保存为 hero.txt');
    edit(artist,{'shop.txt':'商店原稿'},'商店初稿');
    const shop=await ask('新建商店背景，保存为 shop.txt');
    return {hero,shop};
  }
  const work=(meetingId,op,fields)=>act('work.'+op,{projectId:project.id,meetingId,revision:get(meetingId).revision,...fields});
  const start=()=>topic(main,'auto',{...request,text:'@小绘 修改 hero.txt 的颜色，@小程 更新 route.js'});
  const accept=id=>act('meeting.accept',{meetingId:id,revision:get(id).revision});
  async function dispatch() {
    write(dir,'route.js','程序原版');
    edit(artist,{'hero.txt':'错误颜色'},'应当撤销的美术交付-A73');
    edit(developer,{'route.js':'程序新版'},'程序交付-D04');
    return finish(start());
  }
  return {...f,get store(){return f.store;},dir,edit,ask,seedArt,work,start,accept,dispatch};
}

test('单人撤销按预览恢复新增、修改和删除，任何冲突都保护整组，重启后仍可操作',async t=>{
  const f=undoFixture(t);
  const {artist,main,dir,edit,ask,work,get,restart}=f;
  write(dir,'old.txt','原始内容');
  write(dir,'remove.bin',Buffer.from([0,255,128,1]));
  edit(artist,{'old.txt':'改后内容','remove.bin':null,'new.txt':'新增内容'});
  const {run}=await ask('修改 old.txt，删除 remove.bin，并新增 new.txt');
  const runId=run.id;
  await restart();
  const preview=()=>work(main,'preview',{runId});
  const p=preview();
  assert.equal(p.running,false);
  assert.deepEqual(p.conflicts,[]);
  assert.ok(p.token && p.request.includes('old.txt'));
  assert.ok(p.files.every(a=>a.shared && a.workerId===artist.id));
  assert.deepEqual(Object.fromEntries(p.files.map(a=>[a.name,a.change])),
    {'old.txt':'modified','remove.bin':'deleted','new.txt':'created'});
  write(dir,'old.txt','用户另行修改');
  assert.throws(()=>work(main,'undo',{runId,token:p.token}));
  const conflict=preview();
  assert.deepEqual(conflict.conflicts,['old.txt']);
  assert.throws(()=>work(main,'undo',{runId,token:conflict.token}));
  assert.throws(()=>work(main,'correct',{runId,token:conflict.token,target:'new.txt'}));
  assert.equal(read(dir,'old.txt'),'用户另行修改');
  assert.equal(read(dir,'new.txt'),'新增内容');
  assert.equal(existsSync(join(dir,'remove.bin')),false);
  assert.ok(!f.store.get('runs',runId).undone);
  write(dir,'old.txt','改后内容');
  write(dir,'unrelated.txt','用户新增');
  const token=preview().token;
  const result=work(main,'undo',{runId,token});
  assert.equal(result.id,main);
  assert.equal(result.corrected,false);
  assert.equal(result.revision,get(main).revision);
  assert.equal(read(dir,'old.txt'),'原始内容');
  assert.deepEqual(readFileSync(join(dir,'remove.bin')),Buffer.from([0,255,128,1]));
  assert.equal(existsSync(join(dir,'new.txt')),false);
  assert.equal(read(dir,'unrelated.txt'),'用户新增');
  assert.ok(f.store.get('runs',runId).undone);
  assert.ok(get(main).entries.find(e=>e.role==='worker' && e.runId===runId).undone);
  assert.throws(()=>work(main,'undo',{runId,token}));
});

test('单人纠正只沿用正确对象，重选先前误改的对象从干净执行点分支',async t=>{
  const {artist,main,dir,edit,ask,seedArt,work,get,store,wait,calls}=undoFixture(t);
  const {hero,shop}=await seedArt();
  const original=checkpoint(get(main).entries.find(e=>e.role==='worker' && e.runId===hero.run.id));
  edit(artist,{'shop-night.txt':'商店夜景'},'商店夜景');
  await ask('新建商店夜景，保存为 shop-night.txt');
  edit(artist,{'hero.txt':'错误改色'},'不应带入的错误工作-E09');
  const text='把刚才的颜色调暗一点';
  const wrong=await ask(text,{clarification:'hero.txt'});
  assert.equal(wrong.args.threadId,original.threadId);
  const runId=wrong.run.id;
  const {token,request}=work(main,'preview',{runId});
  assert.ok(request.includes(text));
  const before=calls.length;
  for(const target of ['','不存在.txt','../shop.txt','商店']) {
    assert.throws(()=>work(main,'correct',{runId,token,target}));
  }
  assert.equal(calls.length,before);
  assert.equal(read(dir,'hero.txt'),'错误改色');
  assert.ok(!store.get('runs',runId).undone);
  edit(artist,{'shop.txt':'商店新版'});
  const result=work(main,'correct',{runId,token,target:'shop.txt'});
  assert.equal(result.id,main);
  assert.equal(result.corrected,true);
  assert.equal(read(dir,'hero.txt'),'角色原稿');
  const fixed=await wait(get(main).activeRunIds[0]);
  assert.equal(fixed.run.workId,shop.run.workId);
  assert.equal(fixed.args.threadId||fixed.args.branchFrom?.threadId,shop.run.codexThreadId);
  assert.match(fixed.args.prompt,/shop\.txt/);
  assert.match(fixed.args.prompt,/调暗一点/);
  assert.doesNotMatch(fixed.args.prompt,/错误工作-E09/);
  assert.ok(store.get('runs',runId).undone);
  assert.equal(read(dir,'shop.txt'),'商店新版');
  assert.equal(read(dir,'shop-night.txt'),'商店夜景');
  edit(artist,{'hero.txt':'重新调整'});
  const picked=await ask('修改 hero.txt');
  assert.deepEqual(picked.args.branchFrom,original);
  assert.ok(!picked.args.threadId);
  assert.doesNotMatch(picked.args.prompt,/错误工作-E09/);
});

test('单人撤销校验预览令牌、版本、所属项目与话题和当前只读权限',async t=>{
  const {main,artist,project,act,create,dir,edit,ask,work,get,topic,store}=undoFixture(t);
  edit(artist,{'hero.txt':'应保留'});
  const {run:{id:runId}}=await ask('新建角色立绘 hero.txt');
  const {token}=work(main,'preview',{runId}),revision=get(main).revision;
  const other=act('topic.create',{projectId:project.id,title:'无关话题'});
  const foreign=create('外部项目');
  assert.throws(()=>work(main,'undo',{runId}));
  assert.throws(()=>work(main,'undo',{runId,token:token+'x'}));
  assert.throws(()=>work(main,'undo',{runId,token,projectId:foreign.id}));
  assert.throws(()=>work(other.id,'preview',{runId}));
  assert.throws(()=>work(other.id,'undo',{runId,token}));
  topic(main,'lock',{readOnly:true});
  assert.throws(()=>work(main,'undo',{runId,token,revision}));
  assert.throws(()=>work(main,'undo',{runId,token}));
  topic(main,'lock',{readOnly:false});
  assert.throws(()=>work(main,'preview',{runId,revision}));
  assert.equal(read(dir,'hero.txt'),'应保留');
  assert.ok(!store.get('runs',runId).undone);
});

test('单人撤销保护本人和其他员工的后续写入，即使文件字节又与原交付相同',async t=>{
  const {main,artist,developer,dir,edit,ask,send,work,store,get,calls}=undoFixture(t);
  edit(artist,{'hero.txt':'第一版'});
  const first=await ask('新建角色立绘 hero.txt');
  edit(artist,{'hero.txt':'第二版'});
  const second=await ask('修改 hero.txt 的姿势');
  const preview=runId=>work(main,'preview',{runId});
  const checkBlocked=runId=>{
    const p=preview(runId);
    assert.deepEqual(p.conflicts,['hero.txt']);
    assert.throws(()=>work(main,'undo',{runId,token:p.token}));
    assert.ok(!store.get('runs',runId).undone);
  };
  checkBlocked(first.run.id);
  // Removing this revision temporarily leaves just one historical object.
  // An explicit correction still must not infer a target from the pronoun.
  const runId=second.run.id,{token}=preview(runId),before=get(main);
  assert.throws(()=>work(main,'correct',{runId,token,target:'刚才那个'}));
  assert.deepEqual(get(main),before);
  assert.equal(read(dir,'hero.txt'),'第二版');
  assert.equal(calls.length,2);
  edit(developer,{'hero.txt':'第一版'});
  await send(main,'更新 hero.txt',{mentioned:true,workerId:developer.id});
  checkBlocked(second.run.id);
  checkBlocked(first.run.id);
  assert.equal(read(dir,'hero.txt'),'第一版');
});

test('单人执行中必须先停止并重新预览，个人工作区恢复原文件后可指定现有文件纠正',async t=>{
  const gate=Promise.withResolvers();
  const {main,artist,dir,edit,topic,get,work,wait,calls}=undoFixture(t,false);
  write(dir,'hero.txt','角色原稿');
  write(dir,'shop.txt','商店原稿');
  edit(artist,{'hero.txt':'尚未完成'},'迟到的错误交付',gate);
  const [runId]=topic(main,'send',{text:'修改 hero.txt',mentioned:true,workerId:artist.id}).activeRunIds;
  let running;
  try {
    await until(()=>calls.length===1);
    running=work(main,'preview',{runId});
    assert.ok(running.running && running.token);
    assert.throws(()=>work(main,'undo',{runId,token:running.token}));
    assert.throws(()=>work(main,'correct',{runId,token:running.token,target:'shop.txt'}));
    assert.throws(()=>work(main,'stop',{runId,token:'无效'}));
    work(main,'stop',{runId,token:running.token});
  } finally { gate.resolve(); }
  await wait(runId,'cancelled');
  assert.equal(read(dir,'hero.txt'),'角色原稿');
  assert.throws(()=>work(main,'correct',{runId,token:running.token,target:'shop.txt'}));
  const p=work(main,'preview',{runId});
  assert.equal(p.running,false);
  assert.notEqual(p.token,running.token);
  edit(artist,{'shop.txt':'已纠正'});
  work(main,'correct',{runId,token:p.token,target:'shop.txt'});
  const fixed=await wait(get(main).activeRunIds[0]);
  assert.ok(!fixed.args.branchFrom && !fixed.args.threadId);
  assert.match(fixed.args.prompt,/shop\.txt/);
  assert.equal(read(dir,'shop.txt'),'已纠正');
  assert.equal(read(dir,'hero.txt'),'角色原稿');
});

test('多人按员工撤销仅恢复本人交付，令牌不能跨成员或扩大到整单',async t=>{
  const {artist,developer,dir,dispatch,work,get,store,calls}=undoFixture(t);
  const room=await dispatch();
  const workerId=artist.id;
  const before=calls.length,p=work(room.id,'preview',{workerId});
  assert.equal(p.workerId,workerId);
  assert.deepEqual(p.files.map(v=>v.name),['hero.txt']);
  assert.equal(p.running,false);
  assert.throws(()=>work(room.id,'undo',{token:p.token}));
  assert.throws(()=>work(room.id,'undo',{workerId:developer.id,token:p.token}));
  assert.equal(read(dir,'hero.txt'),'错误颜色');
  const result=work(room.id,'undo',{workerId,token:p.token});
  assert.equal(result.id,room.id);
  assert.equal(result.corrected,false);
  assert.equal(calls.length,before);
  assert.equal(existsSync(join(dir,'hero.txt')),false);
  assert.equal(read(dir,'route.js'),'程序新版');
  for(const e of room.entries.filter(e=>e.role==='worker')) {
    assert.equal(!!store.get('runs',e.runId).undone,e.workerId===workerId);
    assert.equal(!!get(room.id).entries.find(v=>v.id===e.id).undone,e.workerId===workerId);
  }
});

test('多人验收后纠正单个员工仍用原协作，只重派本人并沿用正确对象的执行点',async t=>{
  const {main,artist,developer,dir,edit,seedArt,dispatch,work,get,accept,finish,calls,store}=undoFixture(t);
  const {shop}=await seedArt();
  const source=checkpoint(get(main).entries.find(e=>e.role==='worker' && e.runId===shop.run.id));
  const room=await dispatch();
  const workerId=artist.id,wrong=room.entries.find(e=>e.role==='worker' && e.workerId===workerId);
  const other=room.entries.find(e=>e.role==='worker' && e.workerId===developer.id);
  accept(room.id);
  assert.ok(get(main).outcomes.some(o=>o.roomId===room.id));
  const {token}=work(room.id,'preview',{workerId});
  const before=calls.length;
  edit(artist,{'shop.txt':'商店改色'},'已纠正的商店交付-B18');
  const result=work(room.id,'correct',{workerId,token,target:'shop.txt'});
  assert.equal(result.id,room.id);
  assert.equal(result.corrected,true);
  const updated=await finish(result);
  const turns=calls.slice(before).filter(a=>a.workerId===workerId || a.workerId===developer.id);
  assert.equal(turns.length,1);
  assert.equal(turns[0].workerId,workerId);
  assert.deepEqual(turns[0].branchFrom,source);
  assert.match(turns[0].prompt,/shop\.txt/);
  assert.doesNotMatch(turns[0].prompt,/错误工作|应当撤销的美术交付-A73/);
  assert.ok(store.get('runs',wrong.runId).undone);
  assert.ok(!store.get('runs',other.runId).undone);
  assert.equal(read(dir,'hero.txt'),'角色原稿');
  assert.equal(read(dir,'shop.txt'),'商店改色');
  assert.equal(read(dir,'route.js'),'程序新版');
  accept(updated.id);
  const outcome=get(main).outcomes.find(o=>o.roomId===room.id);
  assert.match(outcome.workers.find(w=>w.workerId===workerId).summary,/商店交付-B18/);
  assert.match(outcome.workers.find(w=>w.workerId===developer.id).summary,/程序交付-D04/);
  assert.doesNotMatch(JSON.stringify(outcome),/应当撤销的美术交付-A73/);
});

test('多人验收后整单撤销先检测所有员工的冲突，成功后旧结果不再自动回流',async t=>{
  const {main,artist,dir,dispatch,work,get,store,accept,topic,send}=undoFixture(t);
  const room=await dispatch();
  accept(room.id);
  const p=work(room.id,'preview');
  assert.deepEqual(p.files.map(v=>v.name).sort(),['hero.txt','route.js']);
  assert.ok(p.files.every(v=>v.shared));
  write(dir,'route.js','外部补丁');
  assert.throws(()=>work(room.id,'undo',{token:p.token}));
  assert.deepEqual(work(room.id,'preview').conflicts,['route.js']);
  assert.equal(read(dir,'hero.txt'),'错误颜色');
  assert.equal(read(dir,'route.js'),'外部补丁');
  assert.ok(get(main).outcomes.some(o=>o.roomId===room.id));
  write(dir,'route.js','程序新版');
  const {token}=work(room.id,'preview');
  const result=work(room.id,'undo',{token});
  assert.equal(result.id,room.id);
  assert.equal(result.corrected,false);
  assert.equal(existsSync(join(dir,'hero.txt')),false);
  assert.equal(read(dir,'route.js'),'程序原版');
  assert.ok(!get(main).outcomes.some(o=>o.roomId===room.id));
  for(const e of room.entries.filter(e=>e.role==='worker')) {
    assert.ok(store.get('runs',e.runId).undone);
    assert.ok(get(room.id).entries.find(v=>v.id===e.id).undone);
  }
  topic(main,'lock',{readOnly:true});
  const checked=await send(main,'刚才做了什么？',{workerId:artist.id});
  assert.doesNotMatch(checked.args.prompt,/应当撤销的美术交付-A73/);
  assert.equal(existsSync(join(dir,'hero.txt')),false);
});

test('多人整单纠正新开协作，按正确目标重新分支，不复用被撤销的工作线程',async t=>{
  const {main,artist,developer,dir,edit,seedArt,dispatch,work,get,finish,calls,store}=undoFixture(t);
  const {shop}=await seedArt();
  const point=checkpoint(get(main).entries.find(e=>e.role==='worker' && e.runId===shop.run.id));
  const room=await dispatch();
  const oldThreads=new Set(room.entries.filter(e=>e.role==='worker').map(e=>e.nativeTurn.threadId));
  const {token}=work(room.id,'preview');
  const before=store.rows('tasks').length;
  assert.throws(()=>work(room.id,'correct',{token,target:'缺失的对象.txt'}));
  assert.equal(store.rows('tasks').length,before);
  assert.equal(read(dir,'hero.txt'),'错误颜色');
  assert.equal(read(dir,'route.js'),'程序新版');
  edit(artist,{'shop.txt':'商店正确版本'});
  edit(developer,{'route.js':'程序再次交付'});
  const result=work(room.id,'correct',{token,target:'shop.txt'});
  assert.ok(result.corrected && result.id!==room.id);
  const next=await finish(result);
  assert.equal(next.sourceTopicId,main);
  assert.notEqual(next.taskId,room.taskId);
  const turns=calls.filter(a=>a.meetingSession.roomId===next.id);
  const art=turns.find(a=>a.workerId===artist.id);
  assert.deepEqual(art.branchFrom,point);
  assert.match(art.prompt,/shop\.txt/);
  assert.match(turns.find(a=>a.workerId===developer.id).prompt,/你的分工不变。.*route\.js/);
  for(const a of turns) {
    assert.ok(!oldThreads.has(a.threadId) && !oldThreads.has(a.branchFrom?.threadId));
    assert.doesNotMatch(a.prompt,/应当撤销的美术交付-A73/);
  }
  assert.equal(read(dir,'hero.txt'),'角色原稿');
  assert.equal(read(dir,'shop.txt'),'商店正确版本');
  assert.equal(read(dir,'route.js'),'程序再次交付');
});

test('验收重开后整组撤销的文件与原要求仅限新一轮，保留上次验收记录',async t=>{
  const {artist,developer,dir,edit,dispatch,act,accept,finish,work,get,store}=undoFixture(t);
  const original=await dispatch();
  const meetingId=original.id;
  accept(meetingId);
  act('task.reopen',{meetingId,revision:get(meetingId).revision});
  assert.throws(()=>work(meetingId,'preview'));
  edit(artist,{'hero.txt':'第二轮'});
  edit(developer,{'route.js':'第二轮'});
  const text='第二轮微调';
  await finish(act('meeting.say',{meetingId,text}));
  const p=work(meetingId,'preview');
  assert.equal(p.request,text);
  assert.equal(p.files.length,2);
  work(meetingId,'undo',{token:p.token});
  assert.equal(read(dir,'hero.txt'),'错误颜色');
  assert.equal(read(dir,'route.js'),'程序新版');
  for(const e of original.entries.filter(e=>e.role==='worker')) assert.ok(!store.get('runs',e.runId).undone);
  assert.ok(!get(meetingId).entries.find(e=>e.text==='已验收本次交付。').superseded);
});

test('整组纠正可以分别点名，只给各人指定自己的文件，有一个对象无效就不派工',async t=>{
  const {artist,developer,dir,edit,seedArt,dispatch,work,finish,calls}=undoFixture(t);
  await seedArt();
  const room=await dispatch();
  const {token}=work(room.id,'preview'),n=calls.length;
  for(const target of ['@小绘 shop.txt，@小程 missing.js','@无关员工 shop.txt']) {
    assert.throws(()=>work(room.id,'correct',{token,target}));
    assert.equal(calls.length,n);
    assert.equal(read(dir,'hero.txt'),'错误颜色');
    assert.equal(read(dir,'route.js'),'程序新版');
  }
  edit(artist,{'shop.txt':'商店新配色'});
  edit(developer,{'route.js':'程序按原要求重做'});
  const result=work(room.id,'correct',{token,target:'@小绘 商店背景，@小程 route.js'});
  const next=await finish(result);
  const instructions=id=>calls.find(a=>a.meetingSession.roomId===next.id && a.workerId===id).prompt.split('用户为你指定的正确对象是').at(-1);
  assert.match(instructions(artist.id),/^「商店背景」/);
  assert.match(instructions(developer.id),/^「route\.js」/);
  assert.equal(read(dir,'hero.txt'),'角色原稿');
  assert.equal(read(dir,'shop.txt'),'商店新配色');
  assert.equal(read(dir,'route.js'),'程序按原要求重做');
});

test('单人纠正按撤销后的工程核对目标，新建的误改文件不算现有对象，被误删的原文件可以重新指定',async t=>{
  const {main,artist,dir,edit,ask,work,get,wait}=undoFixture(t);
  write(dir,'shop.txt','原商店');
  edit(artist,{'wrong.txt':'误创建','shop.txt':null});
  const {run}=await ask('新建 wrong.txt 并删除 shop.txt');
  const runId=run.id,{token}=work(main,'preview',{runId});
  assert.throws(()=>work(main,'correct',{runId,token,target:'wrong.txt'}));
  assert.equal(read(dir,'wrong.txt'),'误创建');
  assert.equal(existsSync(join(dir,'shop.txt')),false);
  edit(artist,{'shop.txt':'改好'});
  work(main,'correct',{runId,token,target:'shop.txt'});
  await wait(get(main).activeRunIds[0]);
  assert.equal(read(dir,'shop.txt'),'改好');
  assert.equal(existsSync(join(dir,'wrong.txt')),false);
});

test('多人执行中先停整单再按人纠正，其他人已完成的文件保留且不重复派工',async t=>{
  const gate=Promise.withResolvers();
  const {artist,developer,dir,edit,start,work,get,store,calls,finish}=undoFixture(t);
  write(dir,'route.js','程序原版');
  write(dir,'map.js','地图原版');
  edit(artist,{'hero.txt':'保留美术交付'});
  edit(developer,{'route.js':'中途内容'},'程序迟到答复',gate);
  const {id}=start(),workerId=developer.id;
  let running;
  try {
    await until(()=>get(id).entries.some(e=>e.role==='worker' && e.workerId===artist.id) &&
      calls.some(a=>a.workerId===workerId));
    assert.equal(read(dir,'hero.txt'),'保留美术交付');
    running=work(id,'preview',{workerId});
    assert.equal(running.running,true);
    assert.throws(()=>work(id,'undo',{workerId,token:running.token}));
    work(id,'stop',{workerId,token:running.token});
  } finally { gate.resolve(); }
  await until(()=>!get(id).activeRunIds.length && !store.rows('runs').some(r=>r.roomId===id && ['running','queued'].includes(r.status)));
  assert.equal(read(dir,'route.js'),'程序原版');
  assert.equal(read(dir,'hero.txt'),'保留美术交付');
  const preview=work(id,'preview',{workerId});
  assert.ok(!preview.running && preview.token!==running.token);
  edit(developer,{'map.js':'已纠正地图'});
  const result=work(id,'correct',{workerId,token:preview.token,target:'map.js'});
  assert.equal(result.id,id);
  await finish(result,'clarify'); // Other unfinished assignments may still need attention.
  assert.equal(calls.filter(a=>a.workerId===artist.id).length,1);
  assert.equal(calls.filter(a=>a.workerId===workerId).length,2);
  assert.equal(read(dir,'hero.txt'),'保留美术交付');
  assert.equal(read(dir,'route.js'),'程序原版');
  assert.equal(read(dir,'map.js'),'已纠正地图');
});

// Distinct edits have unchanged lines on both sides and use the same real
// workspace path. These fixtures exercise publication and history, not a
// standalone diff algorithm.
const sceneText=({color='white',speed=1,volume=20}={})=>[
  '[scene]','color='+color,'sky=clear','camera=fixed',
  '[movement]','speed='+speed,'jump=2','gravity=10',
  '[audio]','volume='+volume,'stereo=true',''
].join('\n');

function expectPreserved(preview,...workers) {
  assert.deepEqual(preview.conflicts,[]);
  const file=preview.files.find(a=>a.name==='scene.txt');
  assert.equal(file.change,'modified');
  assert.deepEqual([...(file.preservedWorkerIds||[])].sort(),workers.map(w=>w.id).sort());
}

function sceneFixture(t) {
  const f=undoFixture(t);
  write(f.dir,'scene.txt',sceneText());
  async function change(w,values,meetingId=f.main,extra={}) {
    f.edit(w,{'scene.txt':sceneText(values),...extra});
    const {run}=await f.send(meetingId,'修改 scene.txt 的配置',{mentioned:true,workerId:w.id});
    assert.equal(read(f.dir,'scene.txt'),sceneText(values));
    return run.id;
  }
  const preview=runId=>f.work(f.main,'preview',{runId});
  const undo=(runId,token=preview(runId).token)=>f.work(f.main,'undo',{runId,token});
  return {f,change,preview,undo};
}

test('分区撤销：单人点名三次写入同一文件，先撤中间一轮，重启后仍可连续撤销前后两轮',async t=>{
  const {f,change,preview,undo}=sceneFixture(t);
  const audio=f.hire('初雨','音效');
  const first=await change(f.artist,{color:'blue'});
  const second=await change(f.developer,{color:'blue',speed:4});
  const last=await change(audio,{color:'blue',speed:4,volume:50});
  expectPreserved(preview(first),f.developer,audio);
  expectPreserved(preview(second),audio);
  undo(second);
  assert.equal(read(f.dir,'scene.txt'),sceneText({color:'blue',volume:50}));
  await f.restart();
  expectPreserved(preview(first),audio);
  undo(first);
  assert.equal(read(f.dir,'scene.txt'),sceneText({volume:50}));
  expectPreserved(preview(last));
  undo(last);
  assert.equal(read(f.dir,'scene.txt'),sceneText());
  for(const id of [first,second,last]) assert.ok(f.store.get('runs',id).undone);
});

test('分区撤销：预览后其他话题写入同文件须重新确认，即使保留的员工名单未变',async t=>{
  const {f,change,preview,undo}=sceneFixture(t);
  const {project,main,act,work,get,dir,artist,developer}=f;
  const other=act('topic.create',{projectId:project.id,title:'其他话题'});
  const runId=await change(artist,{color:'red'});
  const initial=preview(runId),revision=get(main).revision;
  expectPreserved(initial);
  await change(developer,{color:'red',speed:3},other.id);
  assert.equal(get(main).revision,revision);
  assert.throws(()=>undo(runId,initial.token));
  const after=preview(runId);
  expectPreserved(after,developer);
  assert.notEqual(after.token,initial.token);
  await change(developer,{color:'red',speed:3,volume:60},other.id);
  assert.equal(get(main).revision,revision);
  const calls=f.calls.length;
  assert.throws(()=>work(main,'correct',{runId,token:after.token,target:'scene.txt'}));
  assert.throws(()=>undo(runId,after.token));
  assert.equal(f.calls.length,calls);
  assert.equal(read(dir,'scene.txt'),sceneText({color:'red',speed:3,volume:60}));
  assert.ok(!f.store.get('runs',runId).undone);
  const current=preview(runId);
  expectPreserved(current,developer);
  assert.notEqual(current.token,after.token);
  undo(runId,current.token);
  assert.equal(read(dir,'scene.txt'),sceneText({speed:3,volume:60}));
});

test('分区撤销：单人纠正先移除错误区域再重做，重做的结果与被保留的修改均能独立撤销',async t=>{
  const {f,change,preview,undo}=sceneFixture(t);
  const {artist,developer,dir,main,work,edit,get,wait}=f;
  const runId=await change(artist,{color:'red'});
  const later=await change(developer,{color:'red',speed:5});
  const p=preview(runId);
  expectPreserved(p,developer);
  edit(artist,{'scene.txt':sceneText({speed:5,volume:40})});
  const result=work(main,'correct',{runId,token:p.token,target:'scene.txt'});
  assert.ok(result.corrected);
  assert.equal(read(dir,'scene.txt'),sceneText({speed:5}));
  const redo=await wait(get(main).activeRunIds[0]);
  assert.ok(f.store.get('runs',runId).undone);
  assert.ok(!redo.args.threadId && !redo.args.branchFrom);
  assert.equal(read(dir,'scene.txt'),sceneText({speed:5,volume:40}));
  expectPreserved(preview(later),artist);
  undo(later);
  assert.equal(read(dir,'scene.txt'),sceneText({volume:40}));
  undo(redo.run.id);
  assert.equal(read(dir,'scene.txt'),sceneText());
});

test('分区撤销：同一区域后写或磁盘额外改动均保护整批，消除冲突后只恢复选定改动',async t=>{
  const {f,change,preview,undo}=sceneFixture(t);
  const {main,artist,developer,dir,hire,work}=f;
  const runId=await change(artist,{color:'red'},main,{'notes.txt':'应一起撤销'});
  await change(developer,{color:'red',speed:2});
  const last=await change(hire('初雨','配色'),{color:'black',speed:2});
  const blocked=expected=>{
    const p=preview(runId);
    assert.deepEqual(p.conflicts,['scene.txt']);
    assert.throws(()=>undo(runId,p.token));
    assert.throws(()=>work(main,'correct',{runId,token:p.token,target:'scene.txt'}));
    assert.equal(read(dir,'notes.txt'),'应一起撤销');
    assert.equal(read(dir,'scene.txt'),sceneText(expected));
    assert.ok(!f.store.get('runs',runId).undone);
  };
  blocked({color:'black',speed:2});
  undo(last);
  const valid=read(dir,'scene.txt');
  assert.equal(valid,sceneText({color:'red',speed:2}));
  write(dir,'scene.txt',sceneText({color:'red',speed:2,volume:22}));
  blocked({color:'red',speed:2,volume:22});
  write(dir,'scene.txt',valid);
  expectPreserved(preview(runId),developer);
  undo(runId);
  assert.equal(read(dir,'scene.txt'),sceneText({speed:2}));
  assert.ok(!existsSync(join(dir,'notes.txt')));
});

test('分区撤销：多人协作交错派工后按员工撤销首尾两次修改，保留中间交付并能继续撤销',async t=>{
  let wave=0;
  const f=teamFixture(t,(n,args)=>{
    if(args.outputSchema?.properties.action) {
      if(wave===steps.length) return plan('deliver');
      const {worker,area}=steps[wave++];
      return plan('dispatch',[assignment(worker,'在完整工程副本中修改 scene.txt 的'+area)]);
    }
    const step=steps[wave-1];
    assert.equal(args.workerId,step.worker.id);
    assert.equal(read(args.cwd,'scene.txt'),sceneText(steps[wave-2]?.values));
    write(args.cwd,'scene.txt',sceneText(step.values));
    return {text:'已调整'+step.area};
  });
  const {artist,developer,act,project,main,topic,get,request,finish,restart}=f;
  const steps=[
    {worker:artist,area:'配色',values:{color:'red'}},
    {worker:developer,area:'移动速度',values:{color:'red',speed:4}},
    {worker:artist,area:'音量',values:{color:'red',speed:4,volume:60}}
  ];
  act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}});
  const dir=f.store.sharedWorkspace(project.id);
  write(dir,'scene.txt',sceneText());
  const room=await finish(topic(main,'auto',request));
  assert.equal(wave,steps.length);
  act('meeting.accept',{meetingId:room.id,revision:room.revision});
  const work=(op,w,token)=>act('work.'+op,{meetingId:room.id,projectId:project.id,
    revision:get(room.id).revision,workerId:w.id,token});
  const p=work('preview',artist);
  expectPreserved(p,developer);
  assert.equal(p.files.length,1);
  work('undo',artist,p.token);
  assert.equal(read(dir,'scene.txt'),sceneText({speed:4}));
  for(const e of room.entries.filter(e=>e.role==='worker')) {
    assert.equal(!!f.store.get('runs',e.runId).undone,e.workerId===artist.id);
  }
  await restart();
  const next=work('preview',developer);
  expectPreserved(next);
  work('undo',developer,next.token);
  assert.equal(read(dir,'scene.txt'),sceneText());
});

test('分区撤销：多人按人纠正后整单撤销，保留协作之外在重做前后写入的区域',async t=>{
  const {f,change,undo}=sceneFixture(t);
  const {main,artist,developer,edit,topic,request,finish,accept,dir,work}=f;
  write(dir,'route.js','程序原版');
  edit(artist,{'scene.txt':sceneText({color:'red'})});
  edit(developer,{'route.js':'程序新版'});
  const room=await finish(topic(main,'auto',{...request,text:'@小绘 修改 scene.txt，@小程 更新 route.js'}));
  accept(room.id);
  const first=f.hire('青叶','数值'),last=f.hire('初雨','配色');
  const before=await change(first,{color:'red',speed:6});
  const workerId=artist.id;
  const p=work(room.id,'preview',{workerId});
  expectPreserved(p,first);
  edit(artist,{'scene.txt':sceneText({speed:6,volume:30})});
  const redo=work(room.id,'correct',{workerId,token:p.token,target:'scene.txt'});
  assert.equal(redo.id,room.id);
  assert.equal(read(dir,'scene.txt'),sceneText({speed:6}));
  await finish(redo);
  assert.equal(read(dir,'scene.txt'),sceneText({speed:6,volume:30}));
  assert.equal(read(dir,'route.js'),'程序新版');
  const after=await change(last,{color:'green',speed:6,volume:30});
  const whole=work(room.id,'preview');
  expectPreserved(whole,last);
  assert.deepEqual(whole.files.map(v=>v.name).sort(),['route.js','scene.txt']);
  work(room.id,'undo',{token:whole.token});
  assert.equal(read(dir,'route.js'),'程序原版');
  assert.equal(read(dir,'scene.txt'),sceneText({color:'green',speed:6}));
  undo(after);
  assert.equal(read(dir,'scene.txt'),sceneText({speed:6}));
  undo(before);
  assert.equal(read(dir,'scene.txt'),sceneText());
});

test('拒绝未验收、跨话题或上下文不匹配的续做和撤销，清理后不再自动带入结果',async t=>{
  const {main,team,act,project,room,accept,topic,get,send,continuation,store,create}=await outcomeFixture(t);
  const other=act('topic.create',{projectId:project.id,title:'无关话题'});
  const foreign=create('无关项目');
  const memberIds=['甲','乙'].map(name=>act('worker.create',{name,projectId:foreign.id,role:'测试',engine:'codex'}).id);
  const start=(changes={},id=main)=>topic(id,'auto',{...continuation,...changes});
  const before=store.rows('tasks').length;
  assert.throws(()=>start());
  accept();
  assert.throws(()=>start({},other.id));
  assert.throws(()=>topic(other.id,'withdrawOutcome',{linkedId:room.id}));
  assert.throws(()=>act('topic.auto',{projectId:foreign.id,meetingId:foreign.mainTopicId,revision:get(foreign.mainTopicId).revision,
    text:'继续任务',memberIds,continueRoomId:room.id}));
  assert.throws(()=>start({continueRoomId:main}));
  assert.throws(()=>start({inheritDiscussion:true}));
  for(const scope of ['only','pins']) assert.throws(()=>start({scope}));
  assert.equal(store.rows('tasks').length,before);
  assert.equal(get(main).outcomes.length,1);
  const isolated=await send(other.id,'查看上次交付',{workerId:team[0].id});
  assert.doesNotMatch(isolated.args.prompt,outcomeMarkers);
  topic(main,'clean');
  assert.throws(()=>start());
  const fresh=await send(main,'新问题',{workerId:team[0].id});
  assert.doesNotMatch(fresh.args.prompt,outcomeMarkers);
});

test('拆分仅撤下移走轮次的待审建议，探索中禁止新增记忆和规范建议',async t=>{
  const {store,main,get,topic,send}=fixture(t,n=>({text:[
    '答复'+n,
    '<memory>{"kind":"lesson","title":"方法'+n+'","content":"经验'+n+'"}</memory>',
    '<policy>{"category":"technical","title":"规范'+n+'","content":"约定'+n+'"}</policy>'
  ].join('\n')}));
  const first=await send(main,'保留');
  const second=await send(main,'拆走');
  const child=topic(main,'split',{title:'探索',entryId:get(main).entries[2].id});
  const explore=await send(child.id,'尝试新方案');
  assert.doesNotMatch(explore.args.prompt,/<memory>|<policy>/);
  assert.equal(get(child.id).entries.at(-1).text,'答复3');
  for(const table of ['memories','policies']) {
    const items=store.rows(table);
    assert.equal(items.length,2);
    assert.equal(items.find(x=>x.runId===first.run.id).status,'pending');
    const removed=items.find(x=>x.runId===second.run.id);
    assert.equal(removed.status,'rejected');
    assert.equal(removed.reviewedBy,'split');
  }
});

test('清理上下文可单独保留要点并关闭个人记忆，旧消息仍可查看但不能从中拆分',async t=>{
  const {act,project,main,get,topic,send,store}=fixture(t,n=>n===3?{
    text:'完成\n<memory>{"kind":"lesson","title":"新经验","content":"不能写入"}</memory>'
  }:{});
  act('memory.save',{projectId:project.id,workerId:project.pmId,kind:'lesson',title:'旧经验',content:'旧经验标记'});
  await send(main,'保留要点');
  const entryId=get(main).entries[0].id;
  topic(main,'pin',{entryId});
  await send(main,'清理掉的内容');
  const clean=topic(main,'clean',{keepPins:true,noPersonalMemory:true});
  assert.equal(clean.cut,4);
  assert.equal(clean.entries.length,4);
  assert.deepEqual(clean.threads,{});
  assert.throws(()=>topic(main,'split',{entryId,title:'回到过去'}),/清理/);
  const {args}=await send(main,'重新讨论');
  assert.equal(args.threadId,undefined);
  assert.equal(args.branchFrom,undefined);
  assert.match(args.prompt,/保留要点/);
  assert.doesNotMatch(args.prompt,/旧经验标记|清理掉的内容|模拟答复-1|<memory>/);
  assert.equal(store.rows('memories').length,1);
  topic(main,'clean',{noPersonalMemory:false});
  const last=await send(main,'再来一次');
  assert.match(last.args.prompt,/旧经验标记/);
  assert.doesNotMatch(last.args.prompt,/保留要点|重新讨论/);
});

test('失败后只允许原地重试最后一轮，丢弃不确定的线程且不重复用户消息',async t=>{
  const {act,store,main,get,topic,wait,send}=fixture(t,n=>{
    if(n===2||n===4) throw new Error('模拟中断');
  });
  await send(main,'已经确认');
  const failed=await send(main,'请重试这一条',{},'failed');
  assert.equal(get(main).entries.at(-1).role,'system');
  const retried=act('run.retry',{runId:failed.run.id});
  assert.equal(retried.attempt,2);
  const {args}=await wait(retried.id);
  assert.equal(store.get('runs',failed.run.id).retriedBy,retried.id);
  assert.equal(args.threadId,undefined);
  assert.match(args.prompt,/已经确认/);
  assert.equal(args.prompt.split('请重试这一条').length,2);
  assert.deepEqual(get(main).entries.map(e=>e.role),['user','worker','user','worker']);
  assert.equal(get(main).entries[2].runId,retried.id);
  assert.throws(()=>act('run.retry',{runId:failed.run.id}),/已经重试/);
  const stale=await send(main,'无法再试',{},'failed');
  topic(main,'clean');
  assert.throws(()=>act('run.retry',{runId:stale.run.id}),/变化/);
});

test('旧客户端仅本轮请求只读，失败重试也保持只读，下一轮恢复正常工作',async t=>{
  const {act,main,get,wait,send}=fixture(t,n=>{
    if(n===1) throw new Error('模拟中断');
  });
  const failed=await send(main,'这一轮只看文件',{execute:false},'failed');
  const retried=await wait(act('run.retry',{runId:failed.run.id}).id);
  for(const {run,args} of [failed,retried]) {
    assert.equal(run.readWorkspace,'personal');
    assert.ok(run.projectChat && args.readOnly);
    assert.equal(args.approveComputerUse,undefined);
    assert.equal(args.cwd,failed.args.cwd);
  }
  assert.ok(!get(main).readOnly);
  const normal=await send(main,'继续工作');
  assert.equal(normal.args.readOnly,false);
  assert.equal(normal.args.threadId,'thread-2');
});

test('只读锁下取消排队中的定向提问后重试，保留收件人、上下文范围和权限',async t=>{
  const {act,project,main,get,topic,wait,calls}=fixture(t);
  const worker=act('worker.create',{projectId:project.id,name:'程序',role:'技术',engine:'codex'});
  topic(main,'lock',{readOnly:true});
  const [runId]=topic(main,'send',{text:'只问一次',workerId:worker.id,scope:'only',execute:true}).activeRunIds;
  act('run.cancel',{runId});
  await wait(runId,'cancelled');
  assert.equal(calls.length,0);
  assert.equal(get(main).status,'idle');
  const retry=act('run.retry',{runId});
  const {run,args}=await wait(retry.id);
  assert.equal(run.scope,'only');
  assert.equal(args.workerId,worker.id);
  assert.ok(run.projectChat && args.readOnly && get(main).readOnly);
  assert.equal(run.readWorkspace,'personal');
  assert.deepEqual(get(main).entries.map(e=>e.role),['user','worker']);
  assert.equal(calls.length,1);
});

test('拒绝跨项目、过期版本和执行中的并发变更',async t=>{
  const {create,project,main,get,topic,wait,calls}=fixture(t);
  const other=create('另一个项目');
  assert.throws(()=>topic(main,'send',{text:'越界',projectId:other.id}),/不属于/);
  assert.throws(()=>topic(main,'send',{text:'越界',workerId:other.pmId}),/其他项目/);
  assert.throws(()=>topic(main,'members',{leadId:project.pmId,participantIds:[project.pmId,other.pmId]}),/其他项目/);
  assert.throws(()=>topic(main,'split',{title:'越界',workerId:other.pmId}),/其他项目/);
  assert.throws(()=>topic(main,'archive'),/主会话/);
  assert.throws(()=>topic(main,'send',{text:'非法范围',scope:'all'}),/范围/);
  assert.throws(()=>topic(main,'lock',{readOnly:'false'}));
  const revision=get(main).revision;
  const pending=topic(main,'send',{text:'有效消息'});
  assert.throws(()=>topic(main,'send',{text:'同时发送'}),/等待/);
  assert.throws(()=>topic(main,'clean'),/等待/);
  assert.throws(()=>topic(main,'lock',{readOnly:true}),/等待/);
  assert.throws(()=>topic(main,'tools',{enabled:true}),/等待/);
  assert.throws(()=>topic(main,'split',{title:'同时拆分'}),/等待/);
  await wait(pending.activeRunIds[0]);
  assert.throws(()=>topic(main,'send',{text:'过期版本',revision}),/已有更新/);
  assert.throws(()=>topic(main,'lock',{readOnly:true,revision}),/已有更新/);
  assert.throws(()=>topic(main,'tools',{enabled:true,revision}),/已有更新/);
  assert.equal(calls.length,1);
  assert.equal(get(other.mainTopicId).entries.length,0);
});

const read=(cwd,name)=>readFileSync(join(cwd,name),'utf8');
const write=(cwd,name,data)=>writeFileSync(join(cwd,name),data);
const sharedBranch={title:'独立试验',workspace:true,baseWorkerId:''};

for(const [workspace,label] of [['personal','个人工位'],['shared','共享工程'],['exploration','探索副本']]) {
  test('Codex 只读预览图按内容去重并随对话保存，不写入'+label,async t=>{
    const f=fixture(t,()=>({text:'',previewImages:[png,alternatePng,Buffer.from(png)]}));
    const {act,project,main,get,topic,send,restart}=f;
    const personal=f.store.runDir({projectId:project.id,workerId:project.pmId});
    const shared=f.store.sharedWorkspace(project.id);
    write(personal,'personal.txt','工位原件');
    write(shared,'shared.txt','共享原件');
    if(workspace==='shared') act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}});
    const id=workspace==='exploration'?topic(main,'split',sharedBranch).id:main;
    topic(id,'lock',{readOnly:true});
    const {args,run}=await send(id,'生成两张设计预览图');
    assert.ok(args.projectChat && args.readOnly);
    assert.equal(run.readWorkspace,workspace);
    assert.equal(args.approveComputerUse,undefined);
    assert.notEqual(args.meetingSession.externalTools,true);
    const answer=get(id).entries.at(-1);
    assert.equal(answer.role,'worker');
    const ids=answer.artifactIds;
    assert.equal(ids.length,2);
    const message=f.store.rows('messages').find(m=>m.runId===run.id && m.role==='assistant');
    assert.deepEqual(message.artifactIds,ids);
    assert.deepEqual(f.store.rows('artifacts').map(a=>a.id),ids);
    for(const imageId of ids) {
      const a=f.store.get('artifacts',imageId);
      assert.equal(a.projectId,project.id);
      assert.equal(a.kind,'image');
      assert.equal(a.preview,true);
      assert.ok(a.attachment && !a.adopted && !a.deliveryPath);
    }
    const images=()=>ids.map(imageId=>readFileSync(f.store.file(imageId)));
    assert.deepEqual(images(),[png,alternatePng]);
    assert.deepEqual(readdirSync(personal,{recursive:true}),['personal.txt']);
    assert.deepEqual(readdirSync(shared,{recursive:true}),['shared.txt']);
    assert.equal(read(personal,'personal.txt'),'工位原件');
    assert.equal(read(shared,'shared.txt'),'共享原件');
    if(workspace==='exploration') {
      assert.deepEqual(readdirSync(args.cwd,{recursive:true}),['shared.txt']);
      assert.deepEqual(topic(id,'changes').files,[]);
    }
    await restart();
    assert.deepEqual(get(id).entries.at(-1).artifactIds,ids);
    assert.deepEqual(images(),[png,alternatePng]);
  });
}

test('Codex 只读出图失败或取消后即使迟到的图片返回也不保留附件',async t=>{
  const release=Promise.withResolvers();
  const {act,main,get,store,topic,send,wait,calls}=fixture(t,async n=>{
    if(n===1) throw Error('模拟生成失败');
    await release.promise;
    return {previewImages:[png]};
  });
  topic(main,'lock',{readOnly:true});
  await send(main,'预览失败',{},'failed');
  const [runId]=topic(main,'send',{text:'预览中途停止'}).activeRunIds;
  try {
    await until(()=>calls.length===2);
    act('run.cancel',{runId});
  } finally {
    release.resolve();
  }
  await wait(runId,'cancelled');
  assert.deepEqual(store.rows('artifacts'),[]);
  assert.deepEqual(get(main).entries.flatMap(e=>e.artifactIds),[]);
  assert.ok(get(main).entries.every(e=>e.role!=='worker'));
});

test('Codex 探索副本可以默认写入，锁定时读取副本，解锁后仍在原会话继续修改',async t=>{
  const {store,project,main,topic,send}=fixture(t,(n,{cwd,readOnly})=>{
    if(!readOnly) write(cwd,'idea.txt','方案'+n);
  });
  const head=store.sharedWorkspace(project.id);
  write(head,'idea.txt','原方案');
  topic(main,'tools',{enabled:true});
  const {id}=topic(main,'split',sharedBranch);
  assert.throws(()=>topic(id,'tools',{enabled:true}));
  const first=await send(id,'先验证新方案',{externalTools:true});
  assert.notEqual(first.args.meetingSession.externalTools,true);
  assert.equal(first.args.approveComputerUse,undefined);
  assert.equal(first.args.readOnly,false);
  assert.equal(first.run.sandboxId,id);
  assert.notEqual(first.args.cwd,head);
  topic(id,'lock',{readOnly:true});
  const {run,args}=await send(id,'核对副本中的草稿',{execute:true});
  assert.equal(run.sandboxId,id);
  assert.equal(run.readWorkspace,'exploration');
  assert.equal(args.cwd,first.args.cwd);
  assert.equal(read(args.cwd,'idea.txt'),'方案1');
  assert.ok(args.readOnly && args.projectChat && args.terminalSandbox);
  assert.equal(args.approveComputerUse,undefined);
  assert.equal(args.threadId,'thread-1');
  topic(id,'lock',{readOnly:false});
  const next=await send(id,'继续修改');
  assert.equal(next.args.readOnly,false);
  assert.equal(next.args.threadId,'thread-1');
  assert.equal(next.args.cwd,first.args.cwd);
  assert.equal(read(next.args.cwd,'idea.txt'),'方案3');
  assert.equal(read(head,'idea.txt'),'原方案');
  assert.deepEqual(topic(id,'changes').files.map(f=>f.name),['idea.txt']);
  assert.deepEqual(store.rows('artifacts'),[]);
});

test('探索工作区持续保存新建、修改和删除，仅确认后批量合入共享工程',async t=>{
  const {store,act,project,main,get,topic,send,calls}=fixture(t,(n,{cwd})=>{
    if(n===1) {
      assert.equal(read(cwd,'main.js'),'初版');
      write(cwd,'main.js','第一轮');
      mkdirSync(join(cwd,'src'));
      write(cwd,'src/新文件.txt','探索内容');
    } else {
      assert.equal(read(cwd,'main.js'),'第一轮');
      write(cwd,'main.js','第二轮');
      unlinkSync(join(cwd,'old.txt'));
    }
    return {text:'已完成\n<memory>{"kind":"lesson","title":"新经验","content":"不写入"}</memory>\n'+
      '<policy>{"category":"rules","title":"新规则","content":"不写入"}</policy>'};
  });
  act('project.configure',{projectId:project.id,settings:{sharedWorkspace:true}});
  act('worker.configure',{workerId:project.pmId,computerUseAutoApprove:true,terminalSandbox:false});
  const head=store.sharedWorkspace(project.id);
  write(head,'main.js','初版');
  write(head,'old.txt','应删除');
  write(head,'keep.txt','保持原样');
  const child=topic(main,'split',sharedBranch);
  assert.equal(child.sandbox.status,'active');
  assert.equal(child.sandbox.baseWorkerId,'');
  assert.throws(()=>topic(child.id,'archive'),/工作区/);
  assert.throws(()=>topic(child.id,'delegate',{title:'交出执行',workerId:project.pmId,text:'修改主线'}),/带回/);
  assert.equal(calls.length,0);
  const first=await send(child.id,'先写初稿',{execute:true});
  const cwd=first.args.cwd;
  assert.equal(cwd,store.runDir(first.run));
  assert.notEqual(cwd,head);
  assert.notEqual(cwd,store.runDir({projectId:project.id,workerId:project.pmId}));
  assert.equal(first.args.readOnly,false);
  assert.equal(first.args.explorationWorkspace,true);
  assert.equal(first.args.terminalSandbox,true);
  assert.equal(first.args.approveComputerUse,undefined);
  assert.equal(first.args.unityBuild,undefined);
  assert.doesNotMatch(first.args.prompt,/<memory>|<policy>/);
  const second=await send(child.id,'补全初稿',{execute:true});
  assert.equal(second.args.cwd,cwd);
  assert.equal(read(head,'main.js'),'初版');
  assert.equal(read(head,'old.txt'),'应删除');
  assert.ok(!existsSync(join(head,'src/新文件.txt')));
  assert.equal(get(child.id).entries.at(-1).text,'已完成');
  for(const table of ['artifacts','memories','policies']) assert.equal(store.rows(table).length,0,table);
  const {token,files,target}=topic(child.id,'changes');
  assert.ok(token&&target);
  assert.deepEqual(Object.fromEntries(files.map(f=>[f.name,f.change])),{
    'main.js':'modified','old.txt':'deleted','src/新文件.txt':'created'
  });
  assert.ok(files.every(f=>!f.conflict));
  assert.deepEqual(topic(child.id,'diff',{token,name:'src/新文件.txt'}),
    {base:null,head:null,mine:'探索内容',merged:'探索内容',binary:false});
  assert.deepEqual(topic(child.id,'diff',{token,name:'old.txt'}),
    {base:'应删除',head:'应删除',mine:null,merged:null,binary:false});
  assert.throws(()=>topic(child.id,'diff',{token,name:'keep.txt'}));
  assert.throws(()=>topic(child.id,'merge',{token}));
  assert.throws(()=>topic(child.id,'merge',{confirmed:true}));
  assert.equal(read(head,'main.js'),'初版');
  topic(child.id,'merge',{token,confirmed:true});
  assert.equal(read(head,'main.js'),'第二轮');
  assert.equal(read(head,'src/新文件.txt'),'探索内容');
  assert.ok(!existsSync(join(head,'old.txt')));
  assert.equal(read(head,'keep.txt'),'保持原样');
  assert.equal(get(child.id).sandbox.status,'merged');
  assert.ok(get(child.id).archived);
  assert.ok(!existsSync(cwd));
  assert.throws(()=>topic(child.id,'restore'));
  assert.equal(calls.length,2);
});

test('Windows 短暂占用副本时重试，持续占用时保留副本和主线',{skip:process.platform!=='win32'},async t=>{
  const {store,project,main,topic,send,get}=fixture(t,(n,{cwd})=>write(cwd,'draft.txt','新稿'));
  const head=store.sharedWorkspace(project.id);
  write(head,'draft.txt','原稿');
  const {id}=topic(main,'split',sharedBranch);
  const {args:{cwd}}=await send(id,'修改副本');
  const {token}=topic(id,'changes');
  const move=fs.renameSync;
  let failures=10;
  const mock=t.mock.method(fs,'renameSync',(a,b)=>{
    if(a===join(cwd,'..') && failures>0) {
      failures--;
      throw Object.assign(new Error('目录被占用'),{code:'EPERM'});
    }
    return move(a,b);
  });
  syncBuiltinESMExports();
  try {
    const merge=()=>topic(id,'merge',{token,confirmed:true});
    assert.throws(merge,/目录被占用/);
    assert.equal(read(head,'draft.txt'),'原稿');
    assert.equal(read(cwd,'draft.txt'),'新稿');
    assert.ok(!get(id).archived);
    failures=1;
    merge();
    assert.equal(read(head,'draft.txt'),'新稿');
    assert.ok(get(id).archived);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('合入或放弃的事务中断会恢复副本、原文件和话题，随后仍可正常合入',async t=>{
  const {store,project,main,get,topic,send}=fixture(t,(n,{cwd})=>{
    write(cwd,'main.js','新版本');
    write(cwd,'extra.js','新增');
    unlinkSync(join(cwd,'old.js'));
  });
  const head=store.sharedWorkspace(project.id);
  write(head,'main.js','原版');
  write(head,'old.js','旧文件');
  const {id}=topic(main,'split',sharedBranch);
  const {args:{cwd}}=await send(id,'验证事务恢复',{execute:true});
  const {token}=topic(id,'changes');
  for(const op of ['merge','discard']) {
    assert.throws(()=>store.tx(()=>{
      topic(id,op,{token,confirmed:true});
      assert.ok(!existsSync(cwd));
      assert.ok(get(id).archived);
      throw Error('模拟提交前失败');
    }),/模拟提交前失败/);
    assert.ok(!get(id).archived);
    assert.equal(read(cwd,'main.js'),'新版本');
    assert.equal(read(head,'main.js'),'原版');
    assert.equal(read(head,'old.js'),'旧文件');
    assert.ok(!existsSync(join(head,'extra.js')));
    assert.equal(topic(id,'changes').token,token);
  }
  topic(id,'merge',{token,confirmed:true});
  assert.ok(!existsSync(cwd));
  assert.equal(read(head,'main.js'),'新版本');
  assert.equal(read(head,'extra.js'),'新增');
  assert.ok(!existsSync(join(head,'old.js')));
});

test('探索工作区支持从纯讨论启用，非共享项目合回指定工位而非执行者或共享目录',async t=>{
  const {store,act,project,main,create,get,topic,send,calls}=fixture(t,(n,{cwd,readOnly})=>{
    if(readOnly) return;
    assert.equal(read(cwd,'design.md'),'负责人工位');
    write(cwd,'design.md','采纳的设计');
  });
  const hire=engine=>act('worker.create',{projectId:project.id,name:engine,role:'工程师',engine});
  const executor=hire('codex'),textOnly=hire('qwen-cli');
  const owner=store.runDir({projectId:project.id,workerId:project.pmId});
  const other=store.runDir({projectId:project.id,workerId:executor.id});
  const shared=store.sharedWorkspace(project.id);
  write(owner,'design.md','负责人工位');
  write(other,'design.md','执行者工位');
  write(shared,'design.md','共享目录');
  const foreign=create('外部项目');
  assert.throws(()=>topic(main,'split',{...sharedBranch,baseWorkerId:foreign.pmId}));
  const {id}=topic(main,'split',{title:'先讨论'});
  await send(id,'评估可行性');
  assert.throws(()=>topic(id,'send',{execute:true,text:'尚未启用'}));
  assert.throws(()=>topic(id,'workspace',{baseWorkerId:foreign.pmId}));
  topic(id,'workspace',{baseWorkerId:project.pmId});
  assert.equal(get(id).sandbox.baseWorkerId,project.pmId);
  assert.equal(get(id).sandbox.status,'active');
  assert.throws(()=>topic(id,'workspace',{baseWorkerId:''}));
  assert.throws(()=>topic(id,'send',{text:'禁止执行',workerId:textOnly.id,execute:true}),/工程|权限/);
  assert.equal(calls.length,1);
  const {args}=await send(id,'实现方案',{execute:true,workerId:executor.id});
  assert.notEqual(args.cwd,owner);
  assert.notEqual(args.cwd,other);
  assert.equal(read(owner,'design.md'),'负责人工位');
  const {token}=topic(id,'changes');
  topic(id,'merge',{token,confirmed:true});
  assert.equal(read(owner,'design.md'),'采纳的设计');
  assert.equal(read(other,'design.md'),'执行者工位');
  assert.equal(read(shared,'design.md'),'共享目录');
});

test('探索工作区三方合并不相交的文本，主线并发改动使旧预览失效',async t=>{
  const base='a\nb\nc\n',mine='A\nb\nc\n',head='a\nb\nC\n',merged='A\nb\nC\n';
  const {store,project,main,topic,send,calls}=fixture(t,(n,{cwd})=>write(cwd,'game.js',mine));
  const target=store.sharedWorkspace(project.id);
  write(target,'game.js',base);
  const {id}=topic(main,'split',sharedBranch);
  await send(id,'修改首行',{execute:true});
  const stale=topic(id,'changes');
  write(target,'game.js',head);
  assert.throws(()=>topic(id,'merge',{token:stale.token,confirmed:true}));
  assert.throws(()=>topic(id,'diff',{token:stale.token,name:'game.js'}));
  assert.equal(read(target,'game.js'),head);
  const {token,files}=topic(id,'changes');
  assert.notEqual(token,stale.token);
  assert.equal(files.length,1);
  assert.equal(files[0].conflict,false);
  assert.equal(files[0].autoMerged,true);
  const diff=topic(id,'diff',{token,name:'game.js'});
  assert.deepEqual([diff.base,diff.head,diff.mine,diff.merged,diff.binary],[base,head,mine,merged,false]);
  topic(id,'merge',{token,confirmed:true});
  assert.equal(read(target,'game.js'),merged);
  assert.equal(calls.length,1);
});

test('逐文件处理冲突需要完整选择与最新审阅，合入时保留指定的主线文件',async t=>{
  const {store,project,main,topic,send}=fixture(t,(n,{cwd})=>{
    write(cwd,'a.js','探索');
    write(cwd,'b.js','分支草稿');
    write(cwd,'new.js','新增');
  });
  const head=store.sharedWorkspace(project.id);
  for(const file of ['a.js','b.js']) write(head,file,'原版');
  const {id}=topic(main,'split',sharedBranch);
  const {args:{cwd}}=await send(id,'两个文件分开处理',{execute:true});
  for(const file of ['a.js','b.js']) write(head,file,'主线修改');
  const {token}=topic(id,'changes');
  const a={name:'a.js',choice:'head'},b={name:'b.js',choice:'mine'};
  const merge=(resolutions,tok=token)=>topic(id,'merge',{token:tok,confirmed:true,resolutions});
  for(const choices of [[a],[a,a],[a,{...b,name:'new.js'}],[a,{...b,choice:'wrong'}]]) assert.throws(()=>merge(choices));
  write(cwd,'b.js','已综合两版');
  assert.throws(()=>merge([a,b]));
  assert.ok(!existsSync(join(head,'new.js')));
  assert.equal(read(head,'b.js'),'主线修改');
  const result=merge([a,b],topic(id,'changes').token);
  assert.equal(result.sandbox.fileCount,2);
  assert.equal(read(head,'a.js'),'主线修改');
  assert.equal(read(head,'b.js'),'已综合两版');
  assert.equal(read(head,'new.js'),'新增');
});

test('探索工作区同处修改、删改和二进制冲突阻止整批写回，放弃后只保留对话',async t=>{
  const {store,project,main,get,topic,send}=fixture(t,(n,{cwd})=>{
    write(cwd,'a-new.md','单独可合入');
    write(cwd,'clash.txt','分支');
    write(cwd,'asset.bin',Buffer.from([0,2]));
    unlinkSync(join(cwd,'remove.txt'));
    write(cwd,'gone.txt','分支改动');
    write(cwd,'same.txt','双方一致');
  });
  const target=store.sharedWorkspace(project.id);
  for(const name of ['clash.txt','remove.txt','gone.txt','same.txt']) write(target,name,'原始');
  write(target,'asset.bin',Buffer.from([0,1]));
  const {id}=topic(main,'split',sharedBranch);
  const {args:{cwd}}=await send(id,'验证冲突',{execute:true});
  write(target,'clash.txt','主线');
  write(target,'asset.bin',Buffer.from([0,3]));
  write(target,'remove.txt','主线保留');
  unlinkSync(join(target,'gone.txt'));
  write(target,'same.txt','双方一致');
  const {token,files}=topic(id,'changes');
  assert.deepEqual(files.filter(f=>f.conflict).map(f=>f.name).sort(),['asset.bin','clash.txt','gone.txt','remove.txt']);
  assert.equal(files.find(f=>f.name==='same.txt').identical,true);
  assert.equal(topic(id,'diff',{name:'asset.bin',token}).binary,true);
  assert.throws(()=>topic(id,'merge',{token,confirmed:true}));
  assert.equal(get(id).sandbox.status,'active');
  assert.ok(!existsSync(join(target,'a-new.md')));
  assert.equal(read(target,'clash.txt'),'主线');
  assert.equal(read(target,'remove.txt'),'主线保留');
  assert.ok(!existsSync(join(target,'gone.txt')));
  assert.deepEqual(readFileSync(join(target,'asset.bin')),Buffer.from([0,3]));
  assert.throws(()=>topic(id,'discard',{token}));
  assert.throws(()=>topic(id,'discard',{confirmed:true}));
  assert.ok(existsSync(cwd));
  topic(id,'discard',{token,confirmed:true});
  assert.ok(!existsSync(cwd));
  assert.ok(get(id).archived);
  assert.equal(get(id).sandbox.status,'discarded');
  assert.equal(get(id).entries[0].text,'验证冲突');
  assert.throws(()=>topic(id,'restore'));
  assert.equal(read(target,'clash.txt'),'主线');
  assert.equal(get(main).entries.length,0);
});

test('探索工作区失败重试仍在独立目录执行，不进入主线交付，分支变化后须重新预览',async t=>{
  const {store,act,project,main,get,topic,send,wait}=fixture(t,(n,{cwd})=>{
    write(cwd,'draft.md','草稿'+n);
    if(n===1) throw new Error('模拟中断');
  });
  const target=store.sharedWorkspace(project.id);
  write(target,'draft.md','主线起点');
  const {id}=topic(main,'split',sharedBranch);
  const failed=await send(id,'保存草稿',{execute:true},'failed');
  assert.equal(read(target,'draft.md'),'主线起点');
  const retry=act('run.retry',{runId:failed.run.id});
  const done=await wait(retry.id);
  assert.equal(done.args.cwd,failed.args.cwd);
  assert.notEqual(done.args.cwd,target);
  assert.equal(done.args.approveComputerUse,undefined);
  assert.equal(read(done.args.cwd,'draft.md'),'草稿2');
  assert.equal(store.rows('artifacts').length,0);
  const {token}=topic(id,'changes');
  const pending=topic(id,'send',{text:'继续修改',execute:true});
  for(const op of ['merge','discard']) assert.throws(()=>topic(id,op,{token,confirmed:true}));
  await wait(pending.activeRunIds[0]);
  for(const op of ['merge','discard']) assert.throws(()=>topic(id,op,{token,confirmed:true}));
  assert.equal(get(id).sandbox.status,'active');
  assert.equal(read(target,'draft.md'),'主线起点');
  assert.equal(read(done.args.cwd,'draft.md'),'草稿3');
  const latest=topic(id,'changes');
  assert.notEqual(latest.token,token);
  topic(id,'discard',{token:latest.token,confirmed:true});
  assert.equal(read(target,'draft.md'),'主线起点');
});

test('探索工作区允许在目标工位执行期间预览，禁止与主线同时写入该工位',async t=>{
  const release=Promise.withResolvers();
  const {store,project,main,topic,send,wait,calls}=fixture(t,async(n,{cwd})=>{
    if(n===1) write(cwd,'plan.md','探索成果');
    else {
      await release.promise;
      write(cwd,'other.md','主线成果');
    }
  });
  const target=store.runDir({projectId:project.id,workerId:project.pmId});
  const {id,sandbox}=topic(main,'split',{title:'使用默认工位',workspace:true});
  assert.equal(sandbox.baseWorkerId,project.pmId);
  await send(id,'拟定计划',{execute:true});
  const running=topic(main,'send',{text:'继续主线工作',execute:true});
  try {
    await until(()=>calls.length===2);
    assert.equal(calls[1].cwd,target);
    const {token,files}=topic(id,'changes');
    assert.deepEqual(files.map(f=>f.name),['plan.md']);
    assert.throws(()=>topic(id,'merge',{token,confirmed:true}));
    assert.ok(!existsSync(join(target,'plan.md')));
  } finally {
    release.resolve();
    await wait(running.activeRunIds[0]);
  }
  const {token}=topic(id,'changes');
  topic(id,'merge',{token,confirmed:true});
  assert.equal(read(target,'plan.md'),'探索成果');
  assert.equal(read(target,'other.md'),'主线成果');
});

test('探索工作区从拆分当时复制工程，两个探索互不覆盖且不能沿用对方的确认令牌',async t=>{
  const {store,project,main,topic,send}=fixture(t,(n,{cwd})=>{
    assert.equal(read(cwd,'chapter.md'),'初稿');
    write(cwd,'chapter.md','分支'+n);
  });
  const target=store.sharedWorkspace(project.id);
  write(target,'chapter.md','初稿');
  const a=topic(main,'split',{...sharedBranch,title:'方向一'});
  const b=topic(main,'split',{...sharedBranch,title:'方向二'});
  const first=await send(a.id,'写方向一',{execute:true});
  const version=topic(a.id,'changes');
  topic(a.id,'merge',{token:version.token,confirmed:true});
  const second=await send(b.id,'写方向二',{execute:true});
  assert.notEqual(first.args.cwd,second.args.cwd);
  assert.equal(read(target,'chapter.md'),'分支1');
  assert.equal(read(second.args.cwd,'chapter.md'),'分支2');
  const next=topic(b.id,'changes');
  assert.equal(next.files[0].conflict,true);
  assert.throws(()=>topic(b.id,'discard',{token:version.token,confirmed:true}));
  topic(b.id,'discard',{token:next.token,confirmed:true});
  assert.equal(read(target,'chapter.md'),'分支1');
});

test('探索工作区重启后可继续修改，临时文件、输入材料和本地配置不会复制或合入',async t=>{
  const f=fixture(t,(n,{cwd})=>{
    if(n===1) {
      assert.ok(!existsSync(join(cwd,'.env')));
      assert.ok(!existsSync(join(cwd,'.inputs','ref.txt')));
      write(cwd,'.env','mock-local');
      mkdirSync(join(cwd,'.alaya-tmp'),{recursive:true});
      write(cwd,'.alaya-tmp/cache.txt','临时数据');
      write(cwd,'task.md','未完稿');
    } else {
      assert.equal(read(cwd,'task.md'),'未完稿');
      write(cwd,'task.md','第二次保存');
    }
  });
  const {project,main,topic,get,send,restart}=f;
  const target=f.store.sharedWorkspace(project.id);
  write(target,'.env','mock-origin');
  mkdirSync(join(target,'.inputs'));
  write(target,'.inputs/ref.txt','主线附件');
  const {id}=topic(main,'split',sharedBranch);
  const first=await send(id,'先完成一部分',{execute:true});
  await restart();
  assert.equal(get(id).sandbox.status,'active');
  assert.deepEqual(topic(id,'changes').files.map(v=>v.name),['task.md']);
  assert.deepEqual(f.store.transfer.read(project.id).snapshots,[]);
  const second=await send(id,'继续写',{execute:true});
  assert.equal(second.args.cwd,first.args.cwd);
  const {token,files}=topic(id,'changes');
  assert.deepEqual(files.map(v=>v.name),['task.md']);
  topic(id,'merge',{token,confirmed:true});
  await restart();
  assert.equal(get(id).sandbox.status,'merged');
  assert.equal(read(target,'task.md'),'第二次保存');
  assert.equal(read(target,'.env'),'mock-origin');
  assert.equal(read(target,'.inputs/ref.txt'),'主线附件');
  assert.ok(!existsSync(join(target,'.alaya-tmp','cache.txt')));
  assert.ok(!existsSync(second.args.cwd));
});

test('探索工作区拒绝写回同一路径下被替换的新目录，即使目标文件内容一致',async t=>{
  const {store,project,main,topic,send}=fixture(t,(n,{cwd})=>write(cwd,'design.md','草稿'));
  const target=store.sharedWorkspace(project.id);
  write(target,'design.md','主线原稿');
  const {id}=topic(main,'split',sharedBranch);
  await send(id,'准备改稿',{execute:true});
  const old=topic(id,'changes');
  renameSync(target,target+'-original');
  mkdirSync(target);
  write(target,'design.md','主线原稿');
  assert.throws(()=>topic(id,'merge',{token:old.token,confirmed:true}));
  const {token,files}=topic(id,'changes');
  assert.equal(files[0].conflict,true);
  assert.throws(()=>topic(id,'merge',{token,confirmed:true}));
  topic(id,'discard',{token,confirmed:true});
  assert.equal(read(target,'design.md'),'主线原稿');
  assert.equal(read(target+'-original','design.md'),'主线原稿');
});

function linkDir(t,target,path) {
  try {
    symlinkSync(target,path,process.platform==='win32'?'junction':'dir');
    return true;
  } catch(error) {
    if(['EPERM','EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接');
    throw error;
  }
}

test('探索工作区目录被替换为链接时拒绝再次执行、合入和清理，保留链接指向的数据',async t=>{
  const {store,project,main,topic,send,calls}=fixture(t,(n,{cwd})=>write(cwd,'design.md','草稿'));
  const target=store.sharedWorkspace(project.id);
  write(target,'design.md','主线原稿');
  const {id}=topic(main,'split',sharedBranch);
  const {args:{cwd}}=await send(id,'准备改稿',{execute:true});
  const {token}=topic(id,'changes');
  renameSync(cwd,cwd+'-original');
  if(!linkDir(t,target,cwd)) return;
  assert.throws(()=>topic(id,'send',{text:'继续',execute:true}));
  assert.throws(()=>topic(id,'changes'));
  for(const op of ['merge','discard']) assert.throws(()=>topic(id,op,{token,confirmed:true}));
  assert.equal(calls.length,1);
  assert.equal(read(target,'design.md'),'主线原稿');
  assert.equal(read(cwd+'-original','design.md'),'草稿');
});

test('探索工作区中的目录链接不能伪装成文件删除，目标子目录链接也不能引导写入其他工位',async t=>{
  const {store,project,main,topic,send}=fixture(t,(n,{cwd})=>{
    write(cwd,'src/new.txt','新文件');
  });
  const target=store.sharedWorkspace(project.id);
  const personal=store.runDir({projectId:project.id,workerId:project.pmId});
  for(const dir of ['src','docs']) mkdirSync(join(target,dir));
  write(target,'docs/keep.txt','必须保留');
  write(personal,'notes.txt','独立记录');
  const {id}=topic(main,'split',sharedBranch);
  const {args:{cwd}}=await send(id,'添加文件',{execute:true});
  renameSync(join(cwd,'docs'),join(cwd,'docs-old'));
  if(!linkDir(t,personal,join(cwd,'docs'))) return;
  renameSync(join(target,'src'),join(target,'src-old'));
  if(!linkDir(t,personal,join(target,'src'))) return;
  const {token,files}=topic(id,'changes');
  assert.deepEqual(files.filter(f=>f.conflict).map(f=>f.name).sort(),['docs/keep.txt','src/new.txt']);
  assert.throws(()=>topic(id,'merge',{token,confirmed:true}));
  const resolutions=files.filter(f=>f.conflict).map(f=>({name:f.name,choice:'mine'}));
  assert.throws(()=>topic(id,'merge',{token,confirmed:true,resolutions}));
  topic(id,'discard',{token,confirmed:true});
  assert.equal(read(target,'docs/keep.txt'),'必须保留');
  assert.equal(read(personal,'notes.txt'),'独立记录');
  assert.ok(!existsSync(join(personal,'new.txt')));
});

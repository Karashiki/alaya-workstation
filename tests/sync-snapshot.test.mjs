import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../store.mjs';
import { createStudio } from '../studio.mjs';
import { exportProject, importProject, localFingerprint } from '../sync-snapshot.mjs';

function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-snap-')));
  const a=createStore(join(root,'a','.studio')), b=createStore(join(root,'b','.studio'));
  t.after(()=>{ a.close(); b.close(); rmSync(root,{recursive:true,force:true}); });
  const project=a.createProject('绘本',join(root,'自定义'));
  const id=project.id, game=a.sharedWorkspace(id);
  const worker=a.createWorkspace(a.add('workers',{projectId:id,name:'作者',engine:'codex',
    employeeNo:a.nextEmployeeNo(),threadId:'local-thread-private',terminalSandbox:false,computerUseAutoApprove:true}));
  a.patch('projects',id,{pmId:worker.id});
  const run=(status='completed')=>a.add('runs',{kind:'work',projectId:id,workerId:worker.id,shared:true,status,engine:'codex'});
  return {root,a,b,id,game,worker,run,dir:join(root,'package')};
}
const text=file=>readFileSync(file,'utf8');

test('新接入方式要求目标工作站支持新版驱动，工程权限和连接密钥保留在原设备',async t=>{
  const {a,b,id,worker,dir,game}=fixture(t);
  a.patch('workers',worker.id,{engine:'qwen-cli',model:'qwen4-max',cliWorkspace:true});
  a.add('deepseek',{id:worker.id,engine:'qwen-api',secret:'device-only'});
  const q=a.add('runs',{kind:'work',projectId:id,workerId:worker.id,status:'queued',engine:'qwen-cli',cliWorkspace:true});
  mkdirSync(join(game,'.qwen'));
  writeFileSync(join(game,'.qwen','settings.json'),'device-only');
  const {digest,metadata}=await exportProject(a,id,dir);
  assert.equal(metadata.minimumStudioVersion,'0.2.2');
  assert.equal(digest,await localFingerprint(a,id));
  const manifest=text(join(dir,'state','snapshot.json'));
  assert.doesNotMatch(manifest,/device-only|cliWorkspace|\.qwen/);
  assert.equal(JSON.parse(manifest).minimumStudioVersion,'0.2.2');
  await importProject(b,id,dir,digest);
  assert.equal(b.get('workers',worker.id).engine,'qwen-cli');
  assert.equal(b.get('workers',worker.id).cliWorkspace,undefined);
  assert.equal(b.get('runs',q.id).cliWorkspace,undefined);
  assert.equal(b.get('deepseek',worker.id),null);
});

test('导出、摘要扫描与接管预处理期间可以响应其他项目操作',async t=>{
  const {a,b,id,game,dir}=fixture(t);
  const other=b.createProject('其他项目');
  writeFileSync(join(game,'asset.bin'),Buffer.alloc(1024*1024,7));
  async function responsive(action) {
    let serviced=false;
    const pending=action();
    const turn=new Promise(resolve=>setImmediate(()=>{
      serviced=b.get('projects',other.id)?.name==='其他项目';
      resolve();
    }));
    const result=await pending;
    assert.ok(serviced,'后台文件处理期间主事件循环未能响应');
    await turn;
    return result;
  }
  const {digest}=await responsive(()=>exportProject(a,id,dir));
  assert.equal(await responsive(()=>localFingerprint(a,id)),digest);
  assert.equal((await responsive(()=>importProject(b,id,dir,digest))).digest,digest);
});

test('迁移项目记录、历史预览、员工文件及排队任务，排除敏感文件与其历史对象',async t=>{
  const {a,b,id,game,worker,run,dir}=fixture(t);
  const other=a.createProject('不同项目');
  a.add('tasks',{projectId:other.id,title:'not-shared-task'});
  a.add('deepseek',{id:worker.id,secret:'local-secret'});
  mkdirSync(join(game,'空目录'));
  mkdirSync(join(game,'.git'));
  writeFileSync(join(game,'.git','config'),'not-shared-git');
  for(const name of ['.alaya-tmp','.sworld-tmp']) {
    mkdirSync(join(game,name));
    writeFileSync(join(game,name,'profile'),'not-shared-profile');
  }
  mkdirSync(join(game,'ProjectSettings'));
  writeFileSync(join(game,'ProjectSettings','ProjectVersion.txt'),'2022.3');
  mkdirSync(join(game,'Library'));
  writeFileSync(join(game,'Library','cache'),'not-shared-cache');
  writeFileSync(join(worker.workspace,'Workspace','notes.txt'),'个人资料');
  const r=run();
  a.before(r);
  writeFileSync(join(game,'.env.local'),'not-shared-credentials');
  writeFileSync(join(game,'封面.png'),'image-v1');
  writeFileSync(join(game,'index.html'),'<img src="封面.png">');
  const artifacts=a.collect(r);
  const env=artifacts.find(a=>a.name==='.env.local'), page=artifacts.find(a=>a.name==='index.html');
  const version=a.adopt(page.id);
  a.add('events',{runId:r.id,text:'done'});
  const decision=a.add('approvals',{projectId:id,workerId:worker.id,runId:r.id,
    status:'approved',description:'not-shared-command '+game});
  a.add('messages',{projectId:id,workerId:worker.id,runId:r.id,content:'完成',artifactIds:artifacts.map(a=>a.id)});
  a.add('tasks',{projectId:id,threads:{host:'cli-task-thread'},title:'发版'});
  a.add('meetings',{projectId:id,mode:'collaboration',threads:{host:'cli-meeting-thread'},workerIds:[worker.id]});
  const q=run('queued');
  writeFileSync(join(game,'封面.png'),'image-v2');
  const {digest}=await exportProject(a,id,dir);
  assert.equal(digest,await localFingerprint(a,id));
  assert.equal(text(join(dir,'game','封面.png')),'image-v2');
  assert.ok(!existsSync(join(dir,'game','Library')));
  assert.ok(!existsSync(join(dir,'game','.git')));
  for(const name of ['.alaya-tmp','.sworld-tmp']) assert.ok(!existsSync(join(dir,'game',name)));
  assert.ok(!existsSync(join(dir,'game','.env.local')));
  assert.ok(!existsSync(join(dir,'state','blobs',env.hash)));
  const index=text(join(dir,'state','snapshot.json'));
  assert.doesNotMatch(index,/local-thread-private|cli-.*-thread|not-shared|local-secret|自定义|\.env\.local|computerUseAutoApprove/);
  assert.deepEqual(await importProject(b,id,dir,digest),{digest,backupDir:null});
  assert.equal(await localFingerprint(b,id),digest);
  assert.equal(b.rows('projects').length,1);
  assert.equal(b.rows('events')[0].text,'done');
  assert.equal(b.get('approvals',decision.id).status,'approved');
  assert.match(b.get('approvals',decision.id).description,/发起设备/);
  assert.deepEqual(b.rows('meetings')[0].threads,{});
  assert.equal(b.get('workers',worker.id).terminalSandbox,true);
  assert.equal(b.get('workers',worker.id).computerUseAutoApprove,false);
  assert.equal(b.get('workers',worker.id).threadId,null);
  assert.equal(b.queuedRuns()[0].id,q.id);
  assert.equal(b.rows('messages')[0].artifactIds.length,2);
  assert.equal(b.get('artifacts',env.id),null);
  assert.equal(text(b.relative(page.id,'封面.png')),'image-v1');
  assert.equal(text(join(b.projectDir(id),version.deliveryPath)),text(b.file(page.id)));
  assert.equal(text(join(b.workerDir(id,worker.id),'Workspace','notes.txt')),'个人资料');
  assert.ok(existsSync(join(b.sharedWorkspace(id),'空目录')));
  b.patch('workers',worker.id,{threadId:'new-machine'});
  b.add('deepseek',{id:worker.id,secret:'machine-only'});
  writeFileSync(join(b.sharedWorkspace(id),'.env'),'machine-only');
  assert.equal(await localFingerprint(b,id),digest);
  writeFileSync(join(b.sharedWorkspace(id),'封面.png'),'image-v3');
  assert.notEqual(await localFingerprint(b,id),digest);
});

test('重接管保留本机策略与凭据，备份原文件，刷新内存视图但不覆盖其他项目',async t=>{
  const {a,b,id,game,worker,run,dir,root}=fixture(t);
  writeFileSync(join(game,'a.txt'),'old');
  const r=run('queued');
  await exportProject(a,id,dir);
  await importProject(b,id,dir);
  assert.equal(b.desktopRuns()[0].status,'queued');
  const other=b.createProject('别的项目');
  const borrowed=b.add('tasks',{projectId:other.id,title:'不变'});
  b.add('deepseek',{id:worker.id,secret:'this-machine'});
  b.patch('workers',worker.id,{terminalSandbox:false,computerUseAutoApprove:true});
  const local=b.sharedWorkspace(id);
  writeFileSync(join(local,'.env'),'here');
  mkdirSync(join(local,'.git'));
  writeFileSync(join(local,'.git','config'),'local-repo');
  a.patch('runs',r.id,{status:'completed'});
  writeFileSync(join(game,'a.txt'),'new');
  const next=join(root,'next'), {digest}=await exportProject(a,id,next);
  const {backupDir}=await importProject(b,id,next,digest);
  assert.match(backupDir,/\.alaya-backup-/);
  assert.equal(text(join(backupDir,'project','Shared','Workspace','a.txt')),'old');
  assert.equal(JSON.parse(text(join(backupDir,'records.json'))).records.runs[0].status,'queued');
  assert.equal(text(join(local,'a.txt')),'new');
  assert.equal(text(join(local,'.env')),'here');
  assert.equal(text(join(local,'.git','config')),'local-repo');
  assert.equal(b.get('workers',worker.id).terminalSandbox,false);
  assert.equal(b.get('workers',worker.id).computerUseAutoApprove,true);
  assert.equal(b.get('deepseek',worker.id).secret,'this-machine');
  assert.equal(b.desktopRuns()[0].status,'completed');
  assert.deepEqual(b.get('tasks',borrowed.id),borrowed);
  assert.equal(await localFingerprint(b,id),digest);
});

test('阻止在途任务、跨项目引用、路径穿越、损坏的文件及未匹配版本',async t=>{
  const {a,b,id,game,run,dir}=fixture(t);
  const r=run('waiting');
  await assert.rejects(exportProject(a,id,dir),/审批/);
  a.patch('runs',r.id,{status:'completed'});
  writeFileSync(join(game,'game.txt'),'abc');
  await exportProject(a,id,dir);
  await assert.rejects(importProject(b,id,dir,'wrong'),/版本/);
  const index=join(dir,'state','snapshot.json'), original=text(index);
  const mutate=fn=>{const data=JSON.parse(original);fn(data);writeFileSync(index,JSON.stringify(data));};
  mutate(data=>data.records.runs[0].workerId='outside');
  await assert.rejects(importProject(b,id,dir),/跨项目/);
  mutate(data=>data.files[0].name='../elsewhere');
  await assert.rejects(importProject(b,id,dir),/路径/);
  writeFileSync(index,original);
  writeFileSync(join(dir,'game','game.txt'),'123');
  await assert.rejects(importProject(b,id,dir),/校验/);
  assert.equal(b.get('projects',id),null);
  assert.equal(existsSync(join(b.projectsRoot,id)),false);
});

test('外项目 ID 冲突时保留旧工程和数据库',async t=>{
  const {a,b,id,game,dir,root}=fixture(t);
  const asset=join(game,'Assets');
  mkdirSync(asset);
  writeFileSync(join(asset,'a.txt'),'old');
  await exportProject(a,id,dir);
  await importProject(b,id,dir);
  const other=b.createProject('其他');
  const task=b.add('tasks',{projectId:other.id});
  a.add('tasks',{projectId:id,id:task.id});
  writeFileSync(join(asset,'a.txt'),'new');
  const next=join(root,'second');
  await exportProject(a,id,next);
  const before=await localFingerprint(b,id);
  await assert.rejects(importProject(b,id,next),/编号.*冲突/);
  assert.equal(await localFingerprint(b,id),before);
  assert.deepEqual(b.get('tasks',task.id),task);
});

test('拒绝交接包中的目录联接',async t=>{
  const {a,b,id,game,dir}=fixture(t), asset=join(game,'Assets');
  mkdirSync(asset);
  writeFileSync(join(asset,'a.txt'),'test');
  await exportProject(a,id,dir);
  const external=join(dir,'game','Assets');
  rmSync(external,{recursive:true});
  try { symlinkSync(asset,external,process.platform==='win32'?'junction':'dir'); }
  catch (error) {
    if (['EPERM','EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试目录联接');
    throw error;
  }
  await assert.rejects(importProject(b,id,dir),/链接/);
  assert.equal(b.get('projects',id),null);
});

test('拒绝缺失的历史快照对象，事务提交失败时还原文件、数据库及本地凭据',async t=>{
  const {a,b,id,game,run,dir,root}=fixture(t);
  writeFileSync(join(game,'a.txt'),'old');
  await exportProject(a,id,dir);
  await importProject(b,id,dir);
  const local=b.sharedWorkspace(id), before=await localFingerprint(b,id);
  writeFileSync(join(local,'.env'),'private');
  const r=run();
  a.before(r);
  writeFileSync(join(game,'a.txt'),'new');
  const [artifact]=a.collect(r);
  const next=join(root,'second');
  const {digest}=await exportProject(a,id,next);
  const blob=join(next,'state','blobs',artifact.hash);
  rmSync(blob);
  await assert.rejects(importProject(b,id,next,digest),/缺失/);
  assert.equal(await localFingerprint(b,id),before);
  writeFileSync(blob,'new');
  const tx=b.tx;
  b.tx=fn=>tx(()=>{fn();throw new Error('模拟提交失败');});
  await assert.rejects(importProject(b,id,next,digest),/模拟提交失败/);
  b.tx=tx;
  assert.equal(text(join(local,'.env')),'private');
  assert.equal(text(join(local,'a.txt')),'old');
  assert.equal(b.get('runs',r.id),null);
  assert.equal(await localFingerprint(b,id),before);
});

test('工作站创建的项目可完整重建员工档案与项目资料',async t=>{
  const {a,b,dir}=fixture(t);
  const studio=createStudio(a,{availability:()=>({codex:true})});
  const project=studio.action({action:'project.create',name:'真实结构',pm:{name:'制作人',role:'管理',engine:'codex'}});
  const {digest}=await exportProject(a,project.id,dir);
  await importProject(b,project.id,dir,digest);
  assert.equal(await localFingerprint(b,project.id),digest);
  assert.equal(text(join(b.projectDir(project.id),'Management','PROJECT.md')).includes('制作人'),true);
});


test('接管项目保留历史交付及每次验收的文件内容',async t=>{
  const {a,b,id,game,run,dir}=fixture(t);
  const task=a.add('tasks',{projectId:id,title:'交付',status:'completed'});
  for(const version of ['v1','v2']){
    const r=run();
    a.before(r);
    writeFileSync(join(game,'release.txt'),version);
    const artifact=a.collect(r).find(item=>item.name==='release.txt');
    a.adopt(artifact.id);
    a.recordDelivery(task.id,{artifactIds:[artifact.id]});
  }
  const {digest}=await exportProject(a,id,dir);
  await importProject(b,id,dir,digest);
  const history=b.get('tasks',task.id).deliveries;
  assert.deepEqual(history.map(d=>text(b.file(d.artifactIds[0]))),['v1','v2']);
});

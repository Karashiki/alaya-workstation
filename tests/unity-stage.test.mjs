import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test from 'node:test';
import { publishUnityBuild, stageUnityProject, UnityStageError, verifyUnityStage } from '../unity-stage.mjs';

const version='6000.0.23f1';
const versionFile='ProjectSettings/ProjectVersion.txt';
const text=filename=>readFileSync(filename,'utf8');
const junction=(target,name)=>symlinkSync(target,name,process.platform==='win32'?'junction':'dir');
function put(base,name,content) {
  const file=join(base,name);
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,content);
  return file;
}

function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-stage-test-')));
  const profile=join(root,'profile'), temp=join(root,'temp');
  const workspace=join(root,'Workspace'),output=join(root,'output');
  mkdirSync(profile);
  mkdirSync(temp);
  const env={LOCALAPPDATA:profile,HOME:profile,USERPROFILE:profile,TEMP:temp,TMP:temp,TMPDIR:temp};
  const previous=Object.fromEntries(Object.keys(env).map(name=>[name,process.env[name]]));
  Object.assign(process.env,env);
  t.after(()=>{
    for(const [name,value] of Object.entries(previous)) {
      if(value===undefined) delete process.env[name];
      else process.env[name]=value;
    }
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  put(workspace,versionFile,'\uFEFFm_EditorVersion: '+version+'\r\nm_EditorVersionWithRevision: '+version+' (1234)\r\n');
  put(workspace,'Packages/manifest.json','{"dependencies":{"local":"file:../../external"}}');
  const script=put(workspace,'Assets/示例/Game.cs','// original');
  mkdirSync(join(workspace,'Assets','Empty'));
  put(workspace,'Library/cache.bin','ignored');
  put(workspace,'Builds/local.txt','previous');
  put(root,'external/private.txt','untouched');
  put(output,'Game.exe','player');
  put(output,'Game_Data/data.bin',Buffer.alloc(1024*1024+17,0x63));
  const safe=error=>error instanceof UnityStageError && !error.message.includes(root);
  return {root,workspace,script,profile,temp,output,safe};
}

test('隔离副本只读取三个 Unity 目录，稳定摘要覆盖路径、空目录和所有文件字节',async t=>{
  const {workspace,script,profile}=fixture(t);
  const first=await stageUnityProject(workspace);
  assert.equal(dirname(first.root),profile);
  assert.equal(first.projectDir,join(first.root,'project'));
  assert.deepEqual(readdirSync(first.projectDir).sort(),['Assets','Packages','ProjectSettings']);
  assert.equal(first.fileCount,3);
  assert.equal(first.version,version);
  assert.match(first.sourceHash,/^[a-f0-9]{64}$/);
  assert.equal(await verifyUnityStage(first),true);
  assert.ok(existsSync(join(first.projectDir,'Assets','Empty')));
  assert.equal(text(join(first.projectDir,'Packages','manifest.json')),text(join(workspace,'Packages','manifest.json')));
  assert.deepEqual(readdirSync(first.root),['project']);
  put(workspace,'Library/cache.bin','updated');
  const hash=async()=>{
    const stage=await stageUnityProject(workspace);
    await stage.cleanup();
    return stage.sourceHash;
  };
  assert.equal(await hash(),first.sourceHash);
  writeFileSync(script,'// modified');
  assert.notEqual(await hash(),first.sourceHash);
  assert.equal(text(join(first.projectDir,'Assets','示例','Game.cs')),'// original');
  assert.equal(await verifyUnityStage(first),true);
  writeFileSync(script,'// original');
  renameSync(script,join(dirname(script),'Other.cs'));
  assert.notEqual(await hash(),first.sourceHash);
  renameSync(join(dirname(script),'Other.cs'),script);
  mkdirSync(join(workspace,'Assets','Another'));
  assert.notEqual(await hash(),first.sourceHash);
  await first.cleanup();
  await first.cleanup();
  assert.deepEqual(readdirSync(profile),[]);
  assert.equal(text(script),'// original');
});

test('批准后拒绝脚本、包、设置、顶层新增目录和链接变化',async t=>{
  const {workspace,root,safe}=fixture(t);
  const stage=await stageUnityProject(workspace);
  for(const name of ['Assets/示例/Game.cs','Packages/manifest.json',versionFile]) {
    const path=join(stage.projectDir,name), original=readFileSync(path);
    writeFileSync(path,Buffer.alloc(original.length,65));
    await assert.rejects(verifyUnityStage(stage),safe);
    writeFileSync(path,original);
  }
  put(stage.projectDir,'Library/cache.dll','unexpected');
  await assert.rejects(verifyUnityStage(stage),safe);
  renameSync(join(stage.projectDir,'Library'),join(stage.root,'Library'));
  junction(join(root,'external'),join(stage.projectDir,'Assets','outside'));
  await assert.rejects(verifyUnityStage(stage),safe);
  await stage.cleanup();
  assert.equal(text(join(root,'external','private.txt')),'untouched');
});

test('源目录联接、硬链接、缺失目录和不合法的编辑器版本均不留副本或泄露绝对路径',async t=>{
  const {workspace,profile,root,safe}=fixture(t);
  const outside=join(root,'external'), linked=join(workspace,'Assets','linked');
  linkSync(join(outside,'private.txt'),linked);
  await assert.rejects(stageUnityProject(workspace),safe);
  unlinkSync(linked);
  junction(outside,linked);
  await assert.rejects(stageUnityProject(workspace),safe);
  renameSync(linked,join(root,'link'));
  put(workspace,versionFile,'m_EditorVersion: ../../tool.exe');
  await assert.rejects(stageUnityProject(workspace),safe);
  renameSync(join(workspace,'Packages'),join(workspace,'moved'));
  await assert.rejects(stageUnityProject(workspace),safe);
  assert.deepEqual(readdirSync(profile),[]);
  assert.equal(text(join(outside,'private.txt')),'untouched');
});

test('发布改名短暂受阻时重试同一批次，持续故障保留操作、错误码和相对路径',async t=>{
  const {workspace,output,safe}=fixture(t);
  const original=fsPromises.rename;
  let attempts=0;
  const mock=t.mock.method(fsPromises,'rename',async(from,to)=>{
    attempts++;
    if(attempts===2) return original(from,to);
    throw Object.assign(new Error('private '+from),{code:attempts===1?'EBUSY':'EXDEV',syscall:'rename',path:from,dest:to});
  });
  syncBuiltinESMExports();
  try {
    const events=[];
    const batch=await publishUnityBuild(workspace,output,undefined,msg=>events.push(msg));
    assert.ok(events.some(msg=>msg.includes('EBUSY')));
    assert.equal(attempts,2);
    await assert.rejects(publishUnityBuild(workspace,output),err=>safe(err) && err.message.includes('rename EXDEV') &&
      err.diagnostic.destination.startsWith('Workspace/Builds/Windows-x64/') && err.diagnostic.attempt===1);
    assert.equal(text(join(workspace,batch,'Game.exe')),'player');
    assert.equal(readdirSync(join(workspace,'Builds','Windows-x64')).length,1);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('交付完整批次，不覆盖旧版本，保留脱敏的构建报告',async t=>{
  const {workspace,output}=fixture(t);
  put(output,'build-report.txt','success');
  const old=put(workspace,'Builds/Windows-x64/previous/Game.exe','keep');
  const first=await publishUnityBuild(workspace,output);
  assert.match(first,/^Builds\/Windows-x64\/[^\\/]+$/);
  assert.equal(text(join(workspace,first,'Game.exe')),'player');
  assert.equal(text(join(workspace,first,'build-report.txt')),'success');
  assert.deepEqual(readFileSync(join(workspace,first,'Game_Data/data.bin')),readFileSync(join(output,'Game_Data/data.bin')));
  put(output,'Game.exe','new player');
  const second=await publishUnityBuild(workspace,output);
  assert.notEqual(first,second);
  assert.equal(text(join(workspace,first,'Game.exe')),'player');
  assert.equal(text(join(workspace,second,'Game.exe')),'new player');
  assert.equal(text(old),'keep');
  assert.equal(existsSync(join(workspace,'.alaya-tmp')),false);
});

test('拒绝向联接发布，拒绝带链接或原始 Editor 日志的构建，失败不留半包',async t=>{
  const {workspace,root,output,safe}=fixture(t);
  const outside=join(root,'external');
  const reject=async()=>{
    await assert.rejects(publishUnityBuild(workspace,output),safe);
    assert.equal(existsSync(join(workspace,'.alaya-tmp')),false);
    assert.deepEqual(readdirSync(outside),['private.txt']);
  };
  const log=put(output,'Editor.log','private');
  await reject();
  unlinkSync(log);
  const hard=join(output,'shared.bin');
  linkSync(join(outside,'private.txt'),hard);
  await reject();
  unlinkSync(hard);
  junction(outside,join(output,'linked'));
  await reject();
  renameSync(join(output,'linked'),join(root,'moved-link'));
  assert.deepEqual(readdirSync(join(workspace,'Builds')),['local.txt']);
  junction(outside,join(workspace,'Builds','Windows-x64'));
  await reject();
  junction(outside,join(workspace,'.alaya-tmp'));
  await assert.rejects(publishUnityBuild(workspace,output),safe);
  assert.deepEqual(readdirSync(outside),['private.txt']);
  await assert.rejects(publishUnityBuild(workspace,workspace),safe);
});

test('复制期间取消会清除未发布的副本，不影响已有文件',async t=>{
  const {workspace,profile,output}=fixture(t);
  // Cancel on a real copy boundary, independent of filesystem timing.
  function when(condition) {
    const controller=new AbortController(), signal=controller.signal;
    const check=signal.throwIfAborted.bind(signal);
    signal.throwIfAborted=()=>{
      if(condition()) controller.abort();
      check();
    };
    return signal;
  }
  await assert.rejects(stageUnityProject(workspace,when(()=>readdirSync(profile).length)),{name:'AbortError'});
  assert.deepEqual(readdirSync(profile),[]);
  const parent=join(workspace,'Builds','Windows-x64');
  await assert.rejects(publishUnityBuild(workspace,output,when(()=>existsSync(parent))),{name:'AbortError'});
  assert.equal(existsSync(parent),false);
  assert.equal(existsSync(join(workspace,'.alaya-tmp')),false);
  assert.equal(text(join(workspace,'Builds','local.txt')),'previous');
});

test('发布期间混入的目录不会被打包，也不会被当作临时文件删除',async t=>{
  const {workspace,output,safe}=fixture(t);
  const temp=join(workspace,'.alaya-tmp');
  const parent=join(workspace,'Builds','Windows-x64');
  const signal=new AbortController().signal;
  let unexpected;
  signal.throwIfAborted=()=>{
    if(unexpected || !existsSync(parent)) return;
    const [batch]=readdirSync(temp);
    unexpected=put(join(temp,batch),'other/file.txt','external');
  };
  await assert.rejects(publishUnityBuild(workspace,output,signal),safe);
  assert.equal(text(unexpected),'external');
  assert.deepEqual(readdirSync(dirname(dirname(unexpected))),['other']);
  assert.equal(existsSync(parent),false);
});

test('用户构建目录不能落在员工可写的工作区或临时目录内',async t=>{
  const {workspace,profile,safe}=fixture(t);
  process.env.TMPDIR=profile;
  await assert.rejects(stageUnityProject(workspace),safe);
  assert.deepEqual(readdirSync(profile),[]);
  Object.assign(process.env,{HOME:workspace,LOCALAPPDATA:workspace,USERPROFILE:workspace});
  await assert.rejects(stageUnityProject(workspace),safe);
  assert.ok(!readdirSync(workspace).some(name=>name.startsWith('alaya-unity-')));
});

test('清理拒绝删除被其他目录替换的暂存位置',async t=>{
  const {workspace,root,safe}=fixture(t);
  const stage=await stageUnityProject(workspace);
  assert.ok(stage.root.startsWith(root+sep));
  renameSync(stage.root,join(root,'original-stage'));
  const sentinel=put(stage.root,'must-stay','keep');
  await assert.rejects(stage.cleanup(),safe);
  assert.equal(text(sentinel),'keep');
});

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import test from 'node:test';
import {resolveUnityEditor,runUnityEditor,UnityEditorError} from '../unity-editor.mjs';

const version='2022.3.62f1', secret='never-forward-credentials';
async function fixture(t) {
  const temp=await realpath(tmpdir());
  const root=await mkdtemp(join(temp,'alaya-unity-mock-'));
  const stage=join(root,'stage'), projectDir=join(stage,'project'), outputDir=join(stage,'player');
  const hub=join(root,'AppData','UnityHub');
  const prior={};
  for(const [key,value] of Object.entries({SystemRoot:join(root,'Windows'),ProgramFiles:join(root,'Programs'),
    ProgramW6432:join(root,'Programs'),APPDATA:dirname(hub),ALAYA_UNITY_EDITOR:'',SWORLD_UNITY_EDITOR:'',
    DEEPSEEK_API_KEY:secret,NODE_OPTIONS:secret})) {
    prior[key]=process.env[key];
    process.env[key]=value;
  }
  t.after(async()=>{
    for(const [key,value] of Object.entries(prior)) {
      if(value===undefined) delete process.env[key]; else process.env[key]=value;
    }
    assert.equal(dirname(await realpath(root)),temp);
    assert.ok(basename(root).startsWith('alaya-unity-mock-'));
    await rm(root,{recursive:true,force:true});
  });
  await mkdir(hub,{recursive:true});
  await mkdir(join(projectDir,'ProjectSettings'),{recursive:true});
  await mkdir(join(projectDir,'Assets','Editor'),{recursive:true});
  await writeFile(join(projectDir,'ProjectSettings','ProjectVersion.txt'),'m_EditorVersion: '+version+'\r\n');
  await writeFile(join(projectDir,'Assets','Editor','Build.cs'),'original');
  async function install(folder) {
    const dir=join(folder,'Editor');
    await mkdir(join(dir,'Data','Managed'),{recursive:true});
    await writeFile(join(dir,'Data','Managed','UnityEditor.dll'),'mock');
    const file=join(dir,'Unity.exe');
    await writeFile(file,'not executable');
    return file;
  }
  const editor=await install(join(process.env.ProgramFiles,'Unity','Hub','Editor',version));
  const auth=[],calls=[],events=[];
  const state={root,hub,editor,projectDir,outputDir,install,auth,calls,events,version};
  // No editor, PowerShell, process management utility or project code runs in these tests.
  t.mock.method(childProcess,'execFile',(file,args,options,callback)=>{
    auth.push({file,args,options});
    queueMicrotask(()=>callback(state.unsigned?new Error(secret):null,state.version,''));
  });
  t.mock.method(childProcess,'spawn',(file,args,options)=>{
    const child=new EventEmitter();
    const call={file,args,options,child};
    calls.push(call);
    child.kill=signal=>{call.killed=signal; queueMicrotask(()=>child.emit('close',null));};
    setImmediate(async()=>{
      try {
        const status=await state.simulate?.(call);
        if(status!==null) child.emit('close',status ?? 0);
      } catch(error) { state.error=error; child.emit('error',error); }
    });
    return child;
  });
  state.run=async(signal,overrides={})=>{
    const result=await runUnityEditor({editor,projectDir,outputDir,signal,onEvent:event=>events.push(event),...overrides});
    if(state.error) throw state.error;
    return result;
  };
  return state;
}
test('editor paths come only from exact Hub versions, user install settings or an explicit host override',async t=>{
  const f=await fixture(t);
  assert.equal(await resolveUnityEditor(version),f.editor);
  assert.equal(f.calls.length,0);
  const other='2022.3.10f1';
  f.version='2022.3.10.142';
  const base=join(f.root,'外部 Hub & Editors');
  const custom=await f.install(join(base,other));
  await writeFile(join(f.hub,'secondaryInstallPath.json'),JSON.stringify(base));
  assert.equal(await resolveUnityEditor(other),custom);
  const registered=await f.install(join(f.root,'独立安装'));
  await writeFile(join(f.hub,'editors-v2.json'),JSON.stringify({data:[{version:'6000.0.1f1',location:registered}]}));
  f.version='6000.0.1f1';
  assert.equal(await resolveUnityEditor(f.version),registered);
  process.env.SWORLD_UNITY_EDITOR=registered;
  await assert.rejects(resolveUnityEditor(other),{code:'EDITOR_VERSION_MISMATCH'});
  assert.equal(await resolveUnityEditor(f.version),registered);
  process.env.ALAYA_UNITY_EDITOR=custom;
  f.version=other;
  assert.equal(await resolveUnityEditor(other),custom);
  for(const {file,args,options} of f.auth) {
    assert.equal(basename(file),'powershell.exe');
    assert.ok(args.at(-1).includes('Get-AuthenticodeSignature'));
    assert.ok(!args.at(-1).includes(f.root));
    assert.ok(options.windowsHide && !options.shell);
    assert.ok(!JSON.stringify(options.env).includes(secret));
  }
});
test('editor verification fails closed for invalid versions, unsigned binaries and workspace paths',async t=>{
  const f=await fixture(t);
  await assert.rejects(resolveUnityEditor('../'+version),{code:'INVALID_VERSION'});
  await assert.rejects(resolveUnityEditor('2022.3.1f1'),{code:'EDITOR_NOT_FOUND'});
  f.unsigned=true;
  await assert.rejects(resolveUnityEditor(version),err=>err instanceof UnityEditorError &&
    err.code==='EDITOR_UNTRUSTED' && !err.message.includes(secret));
  f.unsigned=false;
  process.env.ALAYA_UNITY_EDITOR=await f.install(join(f.root,'Shared','Workspace',version));
  await assert.rejects(resolveUnityEditor(version),{code:'EDITOR_UNTRUSTED'});
  delete process.env.ALAYA_UNITY_EDITOR;
  assert.equal((await f.run(undefined,{editor:join(f.projectDir,'Unity.exe')})).ok,false);
  assert.equal((await f.run(undefined,{editor:join(f.root,'other','Unity.exe')})).ok,false);
  assert.equal(f.calls.length,0);
});
const flag=(call,name)=>call.args[call.args.indexOf(name)+1];
const className=call=>flag(call,'-executeMethod').split('.')[0];
async function mockBuild(call,{token=className(call),data=true,arch=0x8664}={}) {
  const {ALAYA_BUILD_OUTPUT:dir,ALAYA_BUILD_RESULT:result}=call.options.env;
  const pe=Buffer.alloc(100);
  pe.write('MZ');pe.writeUInt32LE(64,60);pe.write('PE',64);pe.writeUInt16LE(arch,68);
  await writeFile(join(dir,'Control.exe'),pe);
  await writeFile(join(dir,'UnityPlayer.dll'),'runtime');
  if(data) {
    await mkdir(join(dir,'Control_Data','Managed'),{recursive:true});
    await writeFile(join(dir,'Control_Data','Managed','Core.dll'),'scripts');
    await writeFile(join(dir,'Control_Data','Managed','Core.pdb'),'debug');
    await mkdir(join(dir,'Control_Data','StreamingAssets'));
    await writeFile(join(dir,'Control_Data','StreamingAssets','story.log'),'scene content');
  }
  await mkdir(join(dir,'Control_BurstDebugInformation_DoNotShip'));
  await mkdir(join(dir,'Control_BackUpThisFolder_ButDontShipItWithYourGame'));
  await writeFile(join(dir,'Editor.log'),secret);
  await writeFile(result,token+':ok:Control.exe');
}
test('only a fresh x64 player and its runtime files are eligible for publishing',async t=>{
  const f=await fixture(t);
  f.simulate=mockBuild;
  const result=await f.run();
  assert.equal(result.ok,true,result.error);
  assert.equal(result.executable,'Control.exe');
  const [call]=f.calls;
  assert.equal(call.file,f.editor);
  assert.ok(call.options.windowsHide && !call.options.shell);
  assert.equal(call.options.stdio,'ignore');
  assert.ok(!JSON.stringify(call.options.env).includes(secret));
  assert.deepEqual(call.args,['-batchmode','-quit','-projectPath',f.projectDir,'-buildTarget','Win64','-executeMethod',
    className(call)+'.Build','-logFile',flag(call,'-logFile')]);
  assert.equal(dirname(dirname(flag(call,'-logFile'))),dirname(f.projectDir));
  const script=join(f.projectDir,'Assets',className(call),'Editor',className(call)+'.cs');
  const src=await readFile(script,'utf8');
  for(const token of ['EditorBuildSettings.scenes.Where(s => s.enabled)','StandaloneWindows64','PlayerSettings.productName',
    'Application.unityVersion','BuildPipeline.BuildPlayer','BuildResult.Succeeded']) assert.ok(src.includes(token));
  assert.equal(await readFile(join(f.projectDir,'Assets','Editor','Build.cs'),'utf8'),'original');
  assert.deepEqual((await readdir(f.outputDir)).sort(),['Control.exe','Control_Data','UnityPlayer.dll']);
  assert.deepEqual(await readdir(join(f.outputDir,'Control_Data','Managed')),['Core.dll']);
  assert.deepEqual(await readdir(join(f.outputDir,'Control_Data','StreamingAssets')),['story.log']);
});
test('zero exit code alone, a stale marker, a missing Data directory or the wrong architecture cannot publish',async t=>{
  const f=await fixture(t);
  for(const options of [null,{token:'stale'},{data:false},{arch:0x14c}]) {
    f.simulate=options?call=>mockBuild(call,options):undefined;
    assert.equal((await f.run()).ok,false);
    await assert.rejects(readdir(f.outputDir),{code:'ENOENT'});
  }
});
test('licensing, scene and compiler failures return only fixed diagnostics',async t=>{
  const f=await fixture(t);
  for(const [code,log,status,match] of [[199,'LicenseClient IPC','',/授权客户端/],
    [1,'Failed to resolve packages','',/项目包/],
    [1,'error CS1034','',/CS1034/],[1,'','no-scenes',/构建场景/],[1,'','wrong-version',/版本/]]) {
    f.simulate=async call=>{
      await writeFile(flag(call,'-logFile'),secret+' '+log+' '+f.root);
      if(status) await writeFile(call.options.env.ALAYA_BUILD_RESULT,className(call)+':'+status);
      return code;
    };
    const result=await f.run();
    assert.equal(result.ok,false);
    assert.equal(result.exitCode,code);
    assert.match(result.error,match);
    assert.ok(!JSON.stringify([f.events,result]).includes(secret));
    assert.ok(!result.error.includes(f.root));
  }
});
test('cancellation and timeout stop only the child owned by this build',async t=>{
  const f=await fixture(t);
  assert.equal((await f.run(AbortSignal.abort())).ok,false);
  assert.equal(f.calls.length,0);
  const controller=new AbortController();
  f.simulate=()=>{controller.abort(new Error(secret));return null;};
  assert.match((await f.run(controller.signal)).error,/取消/);
  t.mock.timers.enable({apis:['setTimeout']});
  f.simulate=()=>{t.mock.timers.tick(46*60_000);return null;};
  assert.match((await f.run()).error,/45 分钟/);
  assert.equal(f.calls.length,2);
  for(const call of f.calls) assert.equal(call.killed,'SIGKILL');
});

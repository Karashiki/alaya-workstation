import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {VERSION,compareVersions,isVersion} from './version.mjs';
import {OFFICIAL_REPO,openSource,releaseVersion,signer,sha256,archiveName} from './update-source.mjs';
import {repositoryName} from './sync-git.mjs';
import {inspectGit} from './git-update.mjs';

const exec=promisify(execFile);
const ensure=(ok,message)=>{if(!ok) throw Error(message);};
const now=()=>new Date().toISOString();
const runtimeFile=/^(?:[a-z][a-z0-9-]*\.mjs|public\/[a-z][a-z0-9-]*\.(?:js|css|html|svg)|public\/alaya\.(?:ico|png))$/;
const localFiles=['start.cmd','stop.bat','package.json'];
function jsonFile(file) {
  if(!existsSync(file)) return null;
  const info=lstatSync(file);
  ensure(info.isFile() && info.nlink===1 && info.size<1024*1024,'更新配置不是普通文件');
  return JSON.parse(readFileSync(file,'utf8'));
}
function save(file,value) {
  const temp=file+'.'+randomUUID();
  writeFileSync(temp,JSON.stringify(value),{flag:'wx',mode:0o600,flush:true});
  renameSync(temp,file);
}
const message=error=>error.code?'工作站更新失败，请检查磁盘、文件权限及网络（'+error.code+'）':
  error instanceof SyntaxError?'更新文件格式无效':String(error.message).slice(0,360);

// Look only at the application root. Installations can live inside another
// repository, and a linked Git worktree uses a file instead of a directory.
const gitRoot=root=>!!lstatSync(join(root,'.git'),{throwIfNoEntry:false});
const sameCheckout=(a,b)=>a && b && a.head===b.head && a.branch===b.branch &&
  a.upstream===b.upstream && a.identity===b.identity;
export async function programChanged(root) {
  if(gitRoot(root)) {
    try {return (await inspectGit(root)).dirty;} catch {return true;}
  }
  // A packaged installation contains a generated inventory. Parse as data;
  // never import a module to decide whether a local program was modified.
  try {
    const inventory=JSON.parse((await readFile(join(root,'build-state.mjs'),'utf8')).replace(/^export default /,''));
    if(inventory.version!==VERSION || !inventory.files['server.mjs'] || !inventory.files['update-worker.mjs']) return true;
    for(const [name,hash] of Object.entries(inventory.files)) {
      if(localFiles.includes(name)) continue;
      if(!runtimeFile.test(name)) return true;
      const path=join(root,name);
      if(!lstatSync(path).isFile() || relative(path,realpathSync.native(path)) || sha256(await readFile(path))!==hash) return true;
    }
    const pkg=jsonFile(join(root,'package.json'));
    return pkg.name!=='alaya' || pkg.version!==VERSION;
  } catch {return true;}
}

export async function unpack(folder,version,bytes) {
  ensure(releaseVersion(version),'更新版本无效');
  const file=join(folder,'package.zip'),name=archiveName(version).slice(0,-4);
  const tar=process.platform==='win32'?join(process.env.SystemRoot,'System32','tar.exe'):'tar';
  await writeFile(file,bytes,{flag:'wx'});
  const options={cwd:folder,timeout:60000,windowsHide:true,maxBuffer:1024*1024};
  const {stdout}=await exec(tar,['-tf',file],options);
  const entries=new Set();
  for(const line of stdout.trimEnd().split(/\r?\n/)) {
    ensure(line.startsWith(name+'/'),'安装包目录与所选版本不一致');
    const local=line.slice(name.length+1);
    if(['','program/','program/public/'].includes(local)) continue;
    const file=local.startsWith('program/')?local.slice('program/'.length):'';
    const allowed=runtimeFile.test(file) || localFiles.includes(file) ||
      ['update.mjs','update.cmd','README.txt','manifest.json'].includes(local);
    ensure(allowed && !entries.has(local.toLowerCase()),'安装包中存在额外路径或重名文件');
    entries.add(local.toLowerCase());
  }
  await exec(tar,['-xf',file,'-C',folder],options);
  const bundle=join(folder,name);
  const get=async path=>{
    const file=join(bundle,path),info=lstatSync(file);
    ensure(info.isFile() && info.nlink===1 && !relative(file,realpathSync.native(file)),'安装包包含链接或特殊文件');
    return readFile(file);
  };
  const manifest=JSON.parse(await get('manifest.json'));
  const pkg=JSON.parse(await get('program/package.json'));
  ensure(manifest.release===version && pkg.name==='alaya' && pkg.version===version,'安装包内部版本不匹配');
  for(const file of ['server.mjs','store.mjs','studio.mjs','version.mjs','update-key.mjs','update-worker.mjs',
    'public/index.html','public/brand.svg','public/alaya.ico','public/alaya.png'])
    ensure(manifest.files[file],'更新包缺少必要程序文件');
  for(const [file,hash] of Object.entries(manifest.files)){
    ensure(entries.has(('program/'+file).toLowerCase()) && sha256(await get('program/'+file))===hash,'程序文件未通过完整性校验');
  }
  return {bundle,updaterSha256:sha256(await get('update.mjs'))};
}
async function startWorker(folder,job) {
  const file=join(folder,'job.json');
  await writeFile(file,JSON.stringify(job),{flag:'wx',mode:0o600,flush:true});
  const child=spawn(process.execPath,[join(folder,'update-worker.mjs'),file],
    {cwd:folder,windowsHide:true,detached:true,stdio:'ignore'});
  await new Promise((ok,fail)=>{child.once('spawn',ok);child.once('error',fail);});
  child.unref();
}

export function createUpdates({root,dataDir,instance,port,stop,studio,store,sync,canClose,
  source=openSource,launch=startWorker,platform=process.platform}) {
  root=realpathSync.native(root);
  dataDir=realpathSync.native(dataDir);
  const home=join(dataDir,'Updates'),prefs=join(home,'settings.json'),resultPath=join(home,'result.json');
  const pointer=join(home,'rollback.json');
  function prepare() {
    mkdirSync(home,{recursive:true});
    ensure(!relative(home,realpathSync.native(home)) && !lstatSync(home).isSymbolicLink(),'更新目录包含链接');
  }
  const development=gitRoot(root);
  let git=null,plan=null;
  let config={repo:OFFICIAL_REPO,channel:'stable',autoCheck:false},error='',checked=null,entries=[],busy=false,installing=false,
    pending=false,closed=false,dirty=false,inspected=0,scan=null,scheduled;
  let latestTag=null,tagWarning='',visibility=null;
  if(existsSync(home)) try {
    prepare();
    const options=jsonFile(prefs);
    if(options) config={repo:options.repo?repositoryName(options.repo):'',channel:options.channel==='preview'?'preview':'stable',
      autoCheck:options.autoCheck===true,repositoryId:options.repositoryId};
  } catch {config.repo='';error='无法加载更新源，请检查本机更新配置';}

  function latest() {return entries.find(r=>r.downloadable);}
  function clearResults() {
    checked=null; entries=[]; latestTag=null; tagWarning=''; visibility=null; plan=null;
  }
  function previous() {
    const result=jsonFile(resultPath);
    if(development) return {result,rollback:null};
    const old=result?.ok?result:jsonFile(pointer);
    const rollback=old?.ok && old.action==='install' && old.toVersion===VERSION && releaseVersion(old.fromVersion) &&
      compareVersions(old.fromVersion,'0.2.0')>=0 && compareVersions(old.fromVersion,VERSION)<0 &&
      old.backupDir && old.backupSha256 ? old:null;
    return {result,rollback};
  }
  function busyReason() {
    if(!studio.idle() || !canClose() ||
      store.rows('approvals').some(a=>a.status==='pending' && !['art','support'].includes(a.kind)))
      return '请等待当前任务、审批、下载和文件操作完成';
    if(!sync.canUpdate()) return '请先等待项目同步或交接完成';
    if(store.queuedRuns().some(run=>!sync.gate(run.projectId))) return '请先完成或暂停排队中的任务';
    return '';
  }
  function gitBlock(info) {
    if(info?.repo && sync.usesRepo(info.repo)) return '程序仓库不能与项目交接仓库相同';
    if(info?.blockedReason) return info.blockedReason;
    if(info?.dirty) return '开发目录有未提交的修改或未跟踪文件，请先在 Git 中处理后再更新';
    return '';
  }
  function blocked() {
    if(development) {
      const reason=gitBlock(git) || plan?.blockedReason;
      if(reason) return reason;
    } else if(dirty) return '安装目录有本地修改或缺少校验清单，请先备份并核对程序文件';
    if((!development && platform!=='win32')||!stop) return '当前运行环境不支持原址更新';
    return busyReason();
  }
  async function inspect() {
    if(development) {
      if(busy || pending) return;
      scan??=inspectGit(root,{dataDir}).catch(err=>({blockedReason:message(err)})).finally(()=>{scan=null;});
      const local=await scan;
      if(busy || pending) return;
      if(plan && !sameCheckout(local,plan)) clearResults();
      git=local;
      dirty=!!local.dirty;
      return;
    }
    if(Date.now()-inspected<15000) return;
    scan??=programChanged(root).then(value=>{dirty=value;inspected=Date.now();}).finally(()=>{scan=null;});
    await scan;
  }
  async function state() {
    await inspect();
    return snapshot();
  }
  function snapshot() {
    const {result,rollback}=previous();
    const top=latest();
    const history=entries.slice(0,100);
    if(top && !history.includes(top)) history[history.length-1]=top;
    const common={instance,version:VERSION,repo:config.repo,channel:config.channel,autoCheck:config.autoCheck,
      mode:development?'development':'installed',dirty,blockedReason:blocked(),signer,checking:busy&&!installing,
      installing,lastChecked:checked,error,officialRepo:OFFICIAL_REPO,visibility,latestTag,tagWarning,
      latest:entries[0]?.version||null,installVersion:top?.version||null,available:!!top&&compareVersions(top.version,VERSION)>0,
      history:history.map(({zip,signature,...item})=>item),rollbackVersion:rollback?.fromVersion||null,
      result:result && {ok:result.ok,fromVersion:result.fromVersion,toVersion:result.toVersion,action:result.action,
        ...(result.action==='git'?{fromCommit:result.fromCommit,toCommit:result.toCommit}:{}),
        error:result.error,finishedAt:result.finishedAt}};
    if(!development) return common;
    const available=!!plan && plan.behind>0 && !plan.ahead && !plan.blockedReason;
    return {...common,repo:git?.repo||'',channel:'git',signer:null,latest:plan?.version||null,
      available,installVersion:available?plan.version:null,
      git:{branch:git?.branch||'',upstream:git?.upstream||'',head:git?.head||'',
        target:plan?.target||'',ahead:plan?.ahead||0,behind:plan?.behind||0}};
  }
  async function checkGit(expected) {
    clearResults();
    const beforeFetch=info=>{
      git=info;dirty=info.dirty;
      if(info.repo) ensure(!sync.usesRepo(info.repo),'程序仓库不能与项目交接仓库相同');
      if(expected) {
        ensure(sameCheckout(info,expected),'本地分支或上游已变化，请重新检查更新');
        ensure(!gitBlock(info),gitBlock(info));
      }
    };
    const info=await inspectGit(root,{dataDir,fetch:true,beforeFetch});
    git=info;dirty=!!info.dirty;
    ensure(info.target,info.blockedReason||'请检查开发目录的 Git 上游配置');
    ensure(isVersion(info.version),'上游的工作站版本号无效');
    if(info.behind && !info.ahead && compareVersions(info.version,VERSION)<0)
      info.blockedReason='上游程序版本低于当前工作站，已阻止自动降级';
    plan=info;
    checked=now();
  }
  async function check() {
    clearResults();
    ensure(config.repo,'请先填写工作站程序仓库');
    ensure(!sync.usesRepo(config.repo),'程序仓库不能与项目交接仓库相同');
    const github=await source(config.repo,root);
    ensure(!config.repositoryId || github.id===config.repositoryId,'仓库身份已变化，请重新核对更新源');
    const releases=await github.list(config.channel);
    // Tags may exist before a release is published. They never authorize an install.
    try {latestTag=(await github.tags(config.channel))[0]||null;}
    catch {tagWarning='暂时无法读取 Git 标签，仍可按发行记录检查更新。';}
    if(!config.repositoryId) {
      config.repositoryId=github.id;
      prepare(); save(prefs,config);
    }
    visibility=github.visibility;
    entries=releases;
    checked=now();
    return github;
  }
  async function pull(data) {
    const expected=plan;
    ensure(data.confirmed===true && expected && expected.behind>0 && !expected.ahead &&
      data.head===expected.head && data.target===expected.target && data.version===expected.version,
      '请先检查开发目录更新并确认目标提交');
    ensure(!blocked(),blocked());
    // The client may confirm a check, never choose a ref, remote or command.
    // Fetch again before stopping, then use only this exact object offline.
    await checkGit(expected);
    ensure(sameCheckout(plan,expected) && plan.target===expected.target && plan.version===expected.version &&
      plan.behind>0 && !plan.ahead,'分支或上游提交已变化，请重新检查更新');
    ensure(!closed && !blocked(),blocked()||'服务正在关闭');
    const {branch,upstream,head,target,version,identity}=plan;
    return handoff('git',version,async folder=>{
      const helper=await readFile(join(root,'git-update.mjs'));
      await writeFile(join(folder,'git-update.mjs'),helper,{flag:'wx'});
      git=await inspectGit(root,{dataDir});
      dirty=git.dirty;
      ensure(sameCheckout(git,plan),'本地分支或上游已变化，请重新检查更新');
      const pkg=jsonFile(join(root,'package.json'));
      ensure(pkg?.name==='alaya' && pkg.version===VERSION,'开发目录的程序版本已经改变，请重启工作站后再检查更新');
      return {git:{branch,upstream,head,target,version,identity},helperSha256:sha256(helper)};
    });
  }
  async function install(op,data) {
    ensure(data.confirmed===true && releaseVersion(data.version),'请确认目标版本后再操作');
    dirty=await programChanged(root);
    ensure(!blocked(),blocked());
    const {rollback}=previous();
    let bytes;
    if(op==='install') {
      const github=await check();
      const target=latest();
      ensure(target?.version===data.version && compareVersions(target.version,VERSION)>0,
        '可用版本已变化，请重新检查更新');
      bytes=await github.get(target);
    } else ensure(rollback && data.version===rollback.fromVersion,'没有可用于此版本的本机回退备份');

    return handoff(op,data.version,async folder=>{
      const extra=op==='install'?await unpack(folder,data.version,bytes):
        {backupDir:rollback.backupDir,backupSha256:rollback.backupSha256};
      ensure(!gitRoot(root),'开发目录不能使用安装包更新');
      dirty=await programChanged(root);
      return extra;
    },rollback);
  }
  async function handoff(op,version,stage,rollback) {
    prepare();
    const folder=await mkdtemp(join(realpathSync.native(tmpdir()),'alaya-online-'));
    let started=false;
    try {
      const worker=await readFile(join(root,'update-worker.mjs'));
      await writeFile(join(folder,'update-worker.mjs'),worker,{flag:'wx'});
      const extra=await stage(folder);
      // Only freeze dispatch after preparation and a final idle check.
      ensure(!closed && !blocked(),blocked()||'服务正在关闭');
      if(rollback) save(pointer,rollback);
      sync.pauseUpdates(true);
      pending=true;
      const job={action:op,root,dataDir,port:port(),parentPid:process.pid,fromVersion:VERSION,toVersion:version,
        resultPath,...extra};
      await launch(folder,job);
      started=true;
      setTimeout(()=>{void stop();},300);
      return {ok:true,restarting:true};
    } finally {
      if(!started) {
        if(pending) sync.pauseUpdates(false);
        pending=false;
        await rm(folder,{recursive:true,force:true,maxRetries:3});
      }
    }
  }
  async function action(data) {
    ensure(!busy && !pending && !closed,'已有更新操作正在进行，请稍候');
    busy=true;error='';
    try {
      const op=data.action.slice('update.'.length);
      if(op==='configure' && development) {
        const options={...config,autoCheck:data.autoCheck===true};
        prepare(); save(prefs,options);
        config=options;
      } else if(op==='configure') {
        const repo=data.repo?repositoryName(data.repo):'';
        ensure(['stable','preview'].includes(data.channel),'请选择更新通道');
        ensure(!repo || !sync.usesRepo(repo),'工作站程序需要独立仓库，不能使用项目交接仓库');
        const options={repo,channel:data.channel,autoCheck:!!repo && data.autoCheck===true};
        if(config.repo===repo) options.repositoryId=config.repositoryId;
        prepare(); save(prefs,options);
        config=options;clearResults();
      } else if(op==='check') {
        if(development) await checkGit();
        else await check();
      } else if(op==='install'||op==='rollback') {
        installing=true;
        if(development) {
          ensure(op==='install','开发目录不支持安装包回退，请在 Git 中处理');
          return await pull(data);
        }
        return await install(op,data);
      } else throw Error('未知更新操作');
    } catch(err) {
      error=message(err);
      throw Object.assign(Error(error),{status:409});
    } finally {busy=false;installing=pending;}
    return development && data.action==='update.check'?snapshot():state();
  }
  function start() {
    if((development || config.repo) && config.autoCheck) {
      scheduled=setTimeout(()=>{if(!closed&&!busy&&!checked&&config.autoCheck) void action({action:'update.check'}).catch(()=>{});},2500);
      scheduled.unref();
    }
  }
  async function usesRepo(name) {
    if(!development) return name===config.repo;
    // A bind can arrive before the settings page or during a fetch.
    const local=await inspectGit(root,{dataDir}).catch(()=>null);
    return name===(local?.repo || git?.repo || config.repo);
  }
  function close() {closed=true;clearTimeout(scheduled);}
  return {state,action,start,close,usesRepo,get pending(){return pending;},get repo(){return development?git?.repo:config.repo;}};
}

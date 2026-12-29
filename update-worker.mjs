// This helper runs from an isolated job directory, outside the installation.
// Git jobs bring their own verified copy of the Git helper. Neither mode
// imports updater code from the checkout while it is being replaced.
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {
  constants,copyFileSync,lstatSync,mkdirSync,readFileSync,readdirSync,
  realpathSync,renameSync,rmdirSync,unlinkSync,writeFileSync
} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {DatabaseSync,backup} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const sha=value=>createHash('sha256').update(value).digest('hex');
const stat=file=>lstatSync(file,{throwIfNoEntry:false});
const check=(ok,message)=>{if(!ok) throw new Error(message);};
const hash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const managed=name=>typeof name==='string' && name!=='reset.mjs' &&
  /^(?:[a-z][a-z0-9-]*\.mjs|package\.json|public\/[a-z][a-z0-9-]*\.(?:js|css|html|svg)|public\/alaya\.(?:ico|png))$/.test(name);
function regular(file,folder=false) {
  const info=stat(file);
  check(info && !info.isSymbolicLink() && (folder?info.isDirectory():info.isFile() && info.nlink===1)
    && !relative(file,realpathSync.native(file)),'更新文件或目录不存在，或包含不支持的链接。');
  return file;
}
function canonical(folder) {
  check(typeof folder==='string' && isAbsolute(folder) && stat(folder)?.isDirectory(),'请检查工作站目录。');
  return realpathSync.native(folder);
}
const read=file=>readFileSync(regular(file));
const digest=file=>stat(file)?sha(read(file)):null;
const json=file=>JSON.parse(read(file).toString('utf8').replace(/^\uFEFF/,''));
function installed(root) {
  regular(join(root,'public'),true);
  const pkg=json(join(root,'package.json'));
  check(pkg.name==='alaya','未识别工作站程序。');
  return pkg.version;
}
function signature(root) {
  // Refuse to restart an incomplete installation if an update failed halfway.
  const hashes=[];
  for(const prefix of ['','public/']) {
    const folder=regular(join(root,prefix),true);
    for (const name of readdirSync(folder).sort()) {
      if (managed(prefix+name)) hashes.push([prefix+name,digest(join(folder,name))]);
    }
  }
  return sha(JSON.stringify(hashes));
}
function dataFormat(file) {
  const match=/\bexport\s+const\s+DATA_VERSION\s*=\s*(\d+)\s*;/.exec(read(file).toString());
  check(match,'无法确认项目数据格式，已停止回退。');
  return Number(match[1]);
}
function exclusive(dataDir) {
  const lock=new DatabaseSync(regular(join(dataDir,'instance.lock.sqlite')));
  try {lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');return lock;}
  catch {
    lock.close();
    throw new Error('工作站仍在运行或其他更新正在进行，请正常停止后再试。');
  }
}
function verify(file,expected) {
  regular(dirname(file),true);
  check(digest(file)===expected,'程序文件已变化或备份不完整，已停止回退。文件 '+basename(file));
}
function copy(src,dest,expected) {
  verify(src,expected);
  copyFileSync(src,dest,constants.COPYFILE_EXCL);
  verify(dest,expected);
}
function rollbackPlan(root,receipt,current,previous) {
  const base=regular(join(root,'.studio-backups'),true);
  const folder=receipt.backupDir;
  check(typeof folder==='string' && !relative(dirname(folder),base) && /^update-[a-z0-9.+-]+$/i.test(basename(folder)),
    '回退目录必须是工作站生成的本机更新备份。');
  regular(folder,true);
  regular(join(folder,'SUCCESS.txt'));
  const bytes=read(join(folder,'files.json'));
  check(sha(bytes)===receipt.backupSha256,'回退清单已变更，无法验证备份。');
  const plan=JSON.parse(bytes);
  check(plan.toVersion===current && plan.fromVersion===previous && installed(root)===current &&
    Array.isArray(plan.files) && hash(plan.schema),'回退版本与当前程序不匹配。');
  const old=regular(join(folder,'previous'),true);
  regular(join(old,'public'),true);
  const originals=new Map();
  for (const {name,hash:now,original} of plan.files) {
    check(managed(name) && !originals.has(name) && (now===null || hash(now)) &&
      (original===null || hash(original)),'回退清单含有无效文件。');
    const dest=join(root,name);
    verify(dest,now);
    const src=original===now ? dest : join(old,name);
    if (original!==null) verify(src,original);
    originals.set(name,original===null?null:src);
  }
  for (const name of ['package.json','version.mjs','server.mjs','studio.mjs','store.mjs','public/index.html'])
    check(originals.get(name),'回退版本缺少工作站必要文件。');
  const pkg=json(originals.get('package.json'));
  check(pkg.name==='alaya' && pkg.version===previous &&
    read(originals.get('server.mjs')).includes('/api/health'),'此版本不支持在线回退健康检查。');
  return {old,plan,versionFile:originals.get('version.mjs')};
}

// Never overwrite the live database with an older copy. Before either
// direction, back up today's data, then swap only verified program files.
async function restore(job,receipt,current,previous,automatic=false) {
  const {root,dataDir}=job;
  const lock=exclusive(dataDir);
  let db;
  try {
    const {old,plan,versionFile}=rollbackPlan(root,receipt,current,previous);
    if(!automatic) check(dataFormat(join(root,'version.mjs'))===dataFormat(versionFile),
      '项目数据格式已经改变，无法安全回退到旧程序。');
    db=new DatabaseSync(regular(join(dataDir,'studio.sqlite')),{readOnly:true});
    const version=db.prepare('PRAGMA user_version').get();
    const objects=db.prepare('SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name').all();
    const fingerprint=rows=>sha(JSON.stringify([version,rows]));
    const schema=fingerprint(objects);
    // Preserve local tables. Only omit known additions from the comparison,
    // and require every remaining schema object to match the original.
    const permissions=objects.find(o=>o.type==='table' && o.name==='local_tool_permissions');
    const knownPermissions=permissions?.sql.replace(/\s+/g,' ').trim()===
      'CREATE TABLE local_tool_permissions ( project TEXT NOT NULL, owner TEXT NOT NULL, file TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(project,owner,file) )';
    const matches=rows=>fingerprint(rows)===plan.schema ||
      (knownPermissions && fingerprint(rows.filter(o=>o!==permissions))===plan.schema);
    // 0.5.0 creates this table even when no exploration was ever started.
    const exploration=objects.find(o=>o.type==='table' && o.name==='local_explorations');
    const compatible=matches(objects) || (exploration?.sql===
      'CREATE TABLE local_explorations (id TEXT PRIMARY KEY, project TEXT NOT NULL, details TEXT NOT NULL, retired TEXT, baseline TEXT NOT NULL)' &&
      !db.prepare('SELECT 1 FROM local_explorations LIMIT 1').get() && matches(objects.filter(o=>o!==exploration)));
    check(compatible && db.prepare('PRAGMA quick_check').get().quick_check==='ok',
      '数据库结构发生变化或完整性检查失败，已阻止旧版打开当前数据。');
    check(!db.prepare("SELECT 1 FROM records WHERE collection='runs' AND json_extract(data,'$.status') IN ('running','waiting') LIMIT 1").get(),
      '有未完成的执行，请在原工作站检查任务。');
    const folder=join(root,'.studio-backups','update-rollback-'+randomUUID());
    const saved=join(folder,'previous'),stage=join(folder,'staged');
    mkdirSync(folder);
    for(const dir of [saved,stage]) {mkdirSync(dir);mkdirSync(join(dir,'public'));}
    const files=plan.files.map(({name,hash,original})=>({name,hash:original,original:hash}));
    const next=JSON.stringify({fromVersion:current,toVersion:previous,schema,files},null,2);
    writeFileSync(join(folder,'files.json'),next,{flag:'wx',flush:true});
    await backup(db,join(folder,'studio.sqlite'));
    const changes=files.filter(f=>f.original!==f.hash);
    for (const {name,original,hash} of changes) {
      if (original) copy(join(root,name),join(saved,name),original);
      if (hash) copy(join(old,name),join(stage,name),hash);
    }
    const done=[];
    try {
      for(const item of changes) {
        const dest=join(root,item.name);
        verify(dest,item.original);
        if (item.hash) renameSync(join(stage,item.name),dest);
        else unlinkSync(dest);
        done.push(item);
      }
      for(const {name,hash} of files) verify(join(root,name),hash);
      writeFileSync(join(folder,'SUCCESS.txt'),'程序回退完成。本机备份含私人数据，请勿转发。',{flag:'wx'});
    } catch(error) {
      const failed=[];
      for (const {name,hash,original} of done.reverse()) {
        try {
          const dest=join(root,name);
          verify(dest,hash);
          if (original) {
            copy(join(saved,name),join(stage,name),original);
            renameSync(join(stage,name),dest);
          } else unlinkSync(dest);
        } catch {failed.push(name);}
      }
      check(!failed.length,'回退中止，部分程序文件未还原。请检查备份目录 '+folder);
      throw error;
    }
    return {backupDir:folder,backupSha256:sha(next)};
  } finally {db?.close();lock.close();}
}

async function waitForExit(pid) {
  check(Number.isSafeInteger(pid) && pid>0 && pid!==process.pid,'来源服务进程编号无效。');
  const until=Date.now()+120000;
  while(Date.now()<until) {
    try {process.kill(pid,0);} // Probe only. Never send a termination signal.
    catch(error) {if(error.code==='ESRCH') return;throw error;}
    await delay(150);
  }
  throw new Error('原服务未正常退出，本次没有更换程序文件。');
}
async function launch(job,version) {
  const {root,port,dataDir}=job;
  const server=join(root,'server.mjs');
  check(installed(root)===version && read(server).includes('/api/health'),'当前程序版本不符或缺少健康检查接口。');
  const env={...process.env,ALAYA_DATA_DIR:dataDir,ALAYA_PORT:String(port)};
  for (const name of Object.keys(env)) if (/^NODE_(OPTIONS|PATH|CHANNEL_FD)$/i.test(name)) delete env[name];
  const child=spawn(process.execPath,[server],{cwd:root,env,detached:true,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  let exited=false;
  child.on('error',()=>{if(!child.pid) exited=true;});
  child.once('exit',()=>{exited=true;});
  try {
    const deadline=Date.now()+30000;
    while (!exited && Date.now()<deadline) {
      try {
        const res=await fetch('http://127.0.0.1:'+port+'/api/health',{redirect:'error',signal:AbortSignal.timeout(1500)});
        if (res.ok) {
          const result=await res.json();
          if (result.pid===child.pid && result.version===version && !exited) return;
          if (result.pid===child.pid) break;
        } else await res.body?.cancel();
      } catch { /* the HTTP listener may not yet be bound */ }
      await delay(250);
    }
    if (!exited) {
      // Address only our own child over its private IPC channel. A different
      // process could be serving the HTTP port or holding the database.
      if (child.connected) child.send({alaya:'stop-after-failed-update'},()=>{});
      const until=Date.now()+30000;
      while(!exited && Date.now()<until) await delay(150);
      if (!exited) throw Object.assign(new Error('服务健康检查失败且无法确认安全退出，未强制停止或覆盖程序。'),{occupied:true});
    }
    throw new Error('启动后的工作站未通过健康检查。');
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

async function install(job) {
  const bundle=canonical(job.bundle);
  check(!relative(dirname(bundle),realpathSync.native(import.meta.dirname)) &&
    basename(bundle)==='Alaya-Update-Windows-'+job.toVersion,'更新程序应位于本次解压目录。');
  const script=join(bundle,'update.mjs');
  check(hash(job.updaterSha256) && sha(read(script))===job.updaterSha256,'已验证的更新程序发生变化，已停止安装。');
  const {installUpdate}=await import(pathToFileURL(script).href);
  check(typeof installUpdate==='function','此更新包不支持在线安装。');
  return installUpdate(job);
}
function gitHelper(job) {
  const helper=join(import.meta.dirname,'git-update.mjs');
  check(job.git?.version===job.toVersion && hash(job.helperSha256) && digest(helper)===job.helperSha256,
    'Git 更新助手或任务发生变化，请重新检查更新。');
  return import(pathToFileURL(helper).href);
}
async function fastForward(job) {
  const {root,dataDir,git}=job;
  const {applyGit}=await gitHelper(job);
  const lock=exclusive(dataDir);
  let db;
  try {
    db=new DatabaseSync(regular(join(dataDir,'studio.sqlite')),{readOnly:true});
    check(db.prepare('PRAGMA quick_check').get().quick_check==='ok','数据库完整性检查未通过，已停止更新。');
    check(!db.prepare("SELECT 1 FROM records WHERE collection='runs' AND json_extract(data,'$.status') IN ('running','waiting') LIMIT 1").get(),
      '有未完成的执行，已停止更新。');
    const backupDir=join(dataDir,'Updates','git-'+randomUUID());
    mkdirSync(backupDir,{mode:0o700});
    await backup(db,join(backupDir,'studio.sqlite'));
    writeFileSync(join(backupDir,'commits.json'),JSON.stringify({from:git.head,to:git.target}),{flag:'wx',flush:true});
    await applyGit(root,git,{dataDir});
    return {backupDir};
  } finally {db?.close();lock.close();}
}
async function perform(job) {
  const {root,action,fromVersion,toVersion}=job;
  const development=action==='git';
  check(development || action==='install' || action==='rollback','未知更新操作。');
  check(Number.isInteger(job.port) && job.port>0 && job.port<=65535,'工作站端口无效。');
  check(installed(root)===fromVersion && typeof toVersion==='string' && (development || fromVersion!==toVersion),
    '当前版本与更新任务不匹配。');
  await waitForExit(job.parentPid);
  const before=signature(root);
  let receipt;
  try {
    check(!!stat(join(root,'.git'))===development,'开发目录和安装目录的更新方式不匹配。');
    if(development) receipt=await fastForward(job);
    else {
      receipt=action==='install'?await install(job):await restore(job,job,fromVersion,toVersion);
      check(receipt?.backupDir && hash(receipt.backupSha256),'未取得完整的程序备份。');
    }
    await launch(job,toVersion);
    return receipt;
  } catch(error) {
    if (error.occupied) throw error;
    // Never reset a user's branch or replace their database after a pull.
    if (development && receipt) throw new Error(error.message+' Git 已快进，请检查新提交和启动日志。更新前的数据库副本保存在数据目录的 Updates 下。');
    try {
      if (development) {
        const {inspectGit}=await gitHelper(job);
        const current=await inspectGit(root);
        check(current.head===job.git.head && current.branch===job.git.branch,'分支或提交已变化，请在 Git 中核对后再启动。');
      }
      if (receipt) await restore(job,receipt,toVersion,fromVersion,true);
      check(before===signature(root),'程序文件已改变，无法安全启动原版。');
      // If another launcher won the race, do not try to stop or replace it.
      exclusive(job.dataDir).close();
      await launch(job,fromVersion);
    } catch(recovery) {
      throw new Error(error.message+' 原版本恢复未完成。'+recovery.message);
    }
    throw new Error(error.message+' 已恢复原版本并通过启动检查。');
  }
}

// Only remove known files in the private directory made by the manager.
// Never recurse into a directory supplied by a job or follow a junction.
function cleanup(file,job) {
  const folder=dirname(file);
  const temp=realpathSync.native(tmpdir());
  if (relative(temp,dirname(folder)) || !/^alaya-online-[a-z0-9_-]{6}$/i.test(basename(folder)) ||
    basename(file)!=='job.json' || basename(import.meta.filename)!=='update-worker.mjs') return;
  process.chdir(temp);
  const remove=path=>unlinkSync(regular(path));
  if (job.action==='git') remove(join(folder,'git-update.mjs'));
  if (job.action==='install') {
    const bundle=regular(join(folder,'Alaya-Update-Windows-'+job.toVersion),true);
    const program=regular(join(bundle,'program'),true);
    const assets=regular(join(program,'public'),true);
    const {files}=json(join(bundle,'manifest.json'));
    for (const [name,expected] of Object.entries(files)) {
      if (!managed(name) && name!=='start.cmd' && name!=='stop.bat') return;
      const path=join(program,name);
      verify(path,expected);
      remove(path);
    }
    rmdirSync(assets);
    rmdirSync(program);
    for(const name of ['update.mjs','manifest.json','update.cmd','README.txt']) remove(join(bundle,name));
    rmdirSync(bundle);
    remove(join(folder,'package.zip'));
  }
  remove(file);
  remove(join(folder,'update-worker.mjs'));
  rmdirSync(folder);
}

async function run(jobPath) {
  const file=realpathSync.native(resolve(jobPath));
  check(!relative(dirname(file),realpathSync.native(import.meta.dirname)) && file.endsWith('.json'),'更新任务文件位置无效。');
  const job=json(file);
  job.root=canonical(job.root);
  job.dataDir=canonical(job.dataDir);
  const updates=regular(join(job.dataDir,'Updates'),true);
  const result=join(updates,'result.json');
  check(typeof job.resultPath==='string' && isAbsolute(job.resultPath) &&
    !relative(canonical(dirname(job.resultPath)),updates) && basename(job.resultPath)==='result.json','更新结果位置无效。');
  if(stat(result)) regular(result);
  const {action,fromVersion,toVersion}=job;
  let record={action,fromVersion,toVersion};
  if(action==='git') Object.assign(record,{fromCommit:job.git?.head,toCommit:job.git?.target});
  try {record={...record,ok:true,...await perform(job)};}
  catch(error) {
    record={...record,ok:false,error:error.message.slice(0,1000)};
    process.exitCode=1;
  }
  const tmp=join(updates,'result-'+randomUUID()+'.tmp');
  writeFileSync(tmp,JSON.stringify({...record,finishedAt:new Date().toISOString()}),{flag:'wx',mode:0o600,flush:true});
  renameSync(tmp,result);
  if (record.ok) {
    try {cleanup(file,job);} catch { /* Leave occupied or unexpected temp files in place. */ }
  }
}
if (process.argv[1] && !relative(realpathSync.native(process.argv[1]),realpathSync.native(import.meta.filename))) {
  run(process.argv[2]).catch(error=>{console.error('更新助手未能完成。'+error.message);process.exitCode=1;});
}


// Distributed beside program/. No user code, env files or CLI plugins are executed.
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync,backup} from 'node:sqlite';
import {constants,copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  realpathSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {parseEnv} from 'node:util';

const root=import.meta.dirname;
const source=join(root,'program');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const check=(ok,why)=>{if(!ok) throw new Error(why);};
const stat=file=>lstatSync(file,{throwIfNoEntry:false});
const below=(base,file)=>{const s=relative(base,file);return !isAbsolute(s) && !/^\.\.(?:[\\/]|$)/.test(s);};
function regular(file,folder=false) {
  const info=stat(file);
  check(info && !info.isSymbolicLink() && (folder?info.isDirectory():info.isFile() && info.nlink===1) &&
    !relative(file,realpathSync.native(file)), '文件或目录不可用，或含有链接。请核对 '+file);
}
function read(file) {
  regular(file);
  return readFileSync(file);
}
function directory(folder) {
  if(!stat(folder)) mkdirSync(folder);
  regular(folder,true);
}
function version(value) {
  // Standalone updater cannot import the old installation's version code.
  const parsed=typeof value==='string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/.exec(value);
  check(parsed && !value.includes('_'),'工作站版本号无效。');
  const pre=parsed[4]?.split('.') || [];
  check(!pre.some(s=>/^0\d+$/.test(s)),'工作站预发布版本号无效。');
  return [...parsed.slice(1,4),...pre];
}
function compare(left,right) {
  const a=version(left),b=version(right);
  for(let i=0;i<Math.min(a.length,b.length);i++) {
    if(a[i]===b[i]) continue;
    const x=/^\d+$/.test(a[i]),y=/^\d+$/.test(b[i]);
    if(x!==y) return x?-1:1;
    if(x && a[i].length!==b[i].length) return a[i].length-b[i].length;
    return a[i]<b[i]?-1:1;
  }
  return a.length===3 || b.length===3 ? b.length-a.length : a.length-b.length;
}
function packageInfo(folder) {
  const pkg=JSON.parse(read(join(folder,'package.json')).toString().replace(/^\uFEFF/,''));
  // A pre-rename installation can be the destination of a manual upgrade.
  // The incoming program must always have the new package identity.
  const legacy=folder!==source && pkg.name==='sworld-studio' && compare(pkg.version,'0.2.0')<=0;
  check((legacy || pkg.name==='alaya') && compare(pkg.version,'0.1.0')>=0,'未识别此工作站版本。');
  return pkg;
}
function checkRelease() {
  const raw=read(join(root,'manifest.json'));
  check(sha(raw)==='__MANIFEST_SHA256__','更新清单损坏，请重新解压原始 ZIP。');
  const {files,release}=JSON.parse(raw);
  check(typeof release==='string' && /^[a-z0-9][a-z0-9.+-]{0,69}$/i.test(release),'更新包名称无效。');
  for(const key of ['package.json','server.mjs','store.mjs','studio.mjs','unity-stage.mjs','unity-editor.mjs',
    'public/index.html','public/brand.svg','public/alaya.ico','public/alaya.png'])
    check(Object.hasOwn(files,key),'程序文件清单不完整。');
  regular(source,true);
  regular(join(source,'public'),true);
  for (const name of readdirSync(source)) check(name==='public' || Object.hasOwn(files,name),'更新包含有清单以外的文件。');
  for(const [name,hash] of Object.entries(files)) {
    check(/^(?:[a-z][a-z0-9-]*\.mjs|start\.cmd|stop\.bat|package\.json|public\/[a-z][a-z0-9-]*\.(?:js|css|html|svg)|public\/alaya\.(?:ico|png))$/.test(name) &&
      name!=='reset.mjs' && sha(read(join(source,name)))===hash,'程序文件校验失败，请重新解压。文件 '+name);
  }
  const {version}=packageInfo(source);
  if (/^\d+\.\d+\.\d+/.test(release)) check(version===release,'清单版本和程序版本不一致。');
  return {files,release,version};
}
function installation(input,dataDir) {
  const path=input.trim().replace(/^"(.+)"$/,'$1');
  check(isAbsolute(path),'请填写已有工作站的完整目录路径。');
  const target=resolve(path);
  regular(target,true);
  check(!stat(join(target,'.git')),'此目录由 Git 管理，请通过 Git 更新源码。');
  check(!below(root,target) && !below(target,root),'请将更新包解压到旧工作站以外的独立目录。');
  regular(join(target,'public'),true);
  const pkg=packageInfo(target);
  for(const name of ['server.mjs','studio.mjs','store.mjs','public/index.html','start.cmd','stop.bat']) regular(join(target,name));
  const envPath=join(target,'.env');
  const env=stat(envPath)?parseEnv(read(envPath).toString()):{};
  const data=resolve(target,dataDir || process.env.ALAYA_DATA_DIR || process.env.SWORLD_DATA_DIR ||
    env.ALAYA_DATA_DIR || env.SWORLD_DATA_DIR || '.studio');
  regular(data,true);
  const database=join(data,'studio.sqlite'),lockPath=join(data,'instance.lock.sqlite');
  regular(database);
  regular(lockPath);
  regular(join(data,'blobs'),true);
  check(!below(join(target,'public'),data) && !below(root,data),'数据目录和程序目录重叠，请核对 ALAYA_DATA_DIR。');
  return {target,data,database,lockPath,pkg};
}

function exclusive(file) {
  const connection=new DatabaseSync(file);
  try { connection.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); return connection; }
  catch(err) {
    connection.close();
    if([5,6].includes(err.errcode)) throw new Error('工作站仍在运行或正在更新。请等当前任务完成，用旧目录的 stop.bat 停服后重试。');
    throw err;
  }
}

function preflight(db,data) {
  check(db.prepare('PRAGMA quick_check').get().quick_check==='ok','数据库完整性检查未通过，请使用原版核查数据。');
  for(const name of ['records','snapshots','interrupted_snapshots'])
    check(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name),'不兼容的旧版数据库。缺少 '+name);
  // Bound queues can be deliberately parked while another device owns
  // the project. The new scheduler checks its GitSync gate before dispatch.
  const bindings=join(data,'GitSync','bindings.json');
  const bound=new Set();
  if(stat(bindings)) {
    regular(join(data,'GitSync'),true);
    for (const item of JSON.parse(read(bindings)).projects) {
      if (item.projectId && item.last?.data?.projectId===item.projectId) bound.add(item.projectId);
    }
  }
  for (const {data:raw} of db.prepare("SELECT data FROM records WHERE collection='runs' AND json_extract(data,'$.status') IN ('running','queued','waiting')").iterate()) {
    const run=JSON.parse(raw);
    check(run.status==='queued' && bound.has(run.projectId),'仍有执行、排队或等待确认的步骤，请先在旧版处理完毕并正常停服。');
  }
  const pending=db.prepare("SELECT 1 FROM records WHERE collection='approvals' AND json_extract(data,'$.status')='pending' AND coalesce(json_extract(data,'$.kind'),'') NOT IN ('art','support') LIMIT 1").get();
  check(!pending,'有未处理的运行权限申请，请先回到原版核对。');
  const interrupted=db.prepare("SELECT data FROM records WHERE collection='runs' AND json_extract(data,'$.status')='interrupted'").iterate();
  const get=db.prepare('SELECT data FROM records WHERE collection=? AND id=?');
  for(const {data:json} of interrupted) {
    const run=JSON.parse(json);
    if(run.retriedBy || run.superseded || run.transferStop || bound.has(run.projectId)) continue;
    if(run.roomId && JSON.parse(get.get('meetings',run.roomId)?.data||'{}').activeRunIds?.includes(run.id) ||
       run.comicStep && JSON.parse(get.get('tasks',run.taskId)?.data||'{}').comic?.currentRunId===run.id)
      throw new Error('有中断后可能自动重试的工作，请在原版确认完成或停止后再更新。');
  }
  const projectBase=join(basename(data).toLowerCase()==='.studio'?dirname(data):data,'Projects');
  const projects=db.prepare("SELECT data FROM records WHERE collection='projects'").all();
  for(const row of projects) {
    const p=JSON.parse(row.data);
    check(/^[\w-]{1,100}$/.test(p.id) && (!p.baseDir || isAbsolute(p.baseDir)),'项目路径格式不受支持。');
    const dir=join(p.baseDir || projectBase,p.id);
    regular(dir,true);
    regular(join(dir,'Employees'),true);
    regular(join(dir,'Shared','Workspace'),true);
  }
  return projects.length;
}

// Rehearse opening a disposable database copy. Never start a server or an
// employee, and never pass the real database into the new storage code.
async function verifyCopy(snapshot,dir,count) {
  const {createStore}=await import('./program/store.mjs');
  const {createStudio}=await import('./program/studio.mjs');
  await Promise.all([import('./program/server.mjs'),import('./program/unity-stage.mjs'),import('./program/unity-editor.mjs')]);
  const probe=mkdtempSync(join(dir,'probe-'));
  try {
    copyFileSync(snapshot,join(probe,'studio.sqlite'),constants.COPYFILE_EXCL);
    const store=createStore(probe);
    try {
      const app=createStudio(store,{syncGate:()=>true,availability:()=>({codex:false,gemini:false,deepseek:false}),runAgent:()=>{throw new Error('检查时不执行任务。');}});
      app.shutdown(); // before the scheduler's first microtask
      const state=app.state({}, {desktop:true});
      check(state.projects.length===count && state.meetings && state.workers,'新版读取旧项目失败。');
      console.log('已在数据库副本中打开 '+count+' 个项目、'+state.workers.length+' 名员工和 '+state.meetings.length+' 场会议。');
    } finally {store.close();}
  } finally {
    for(const name of ['studio.sqlite','studio.sqlite-wal','studio.sqlite-shm','instance.lock.sqlite','instance.lock.sqlite-journal']) {
      const file=join(probe,name);
      if(stat(file)) {regular(file);unlinkSync(file);}
    }
    if(existsSync(join(probe,'blobs'))) rmdirSync(join(probe,'blobs'));
    rmdirSync(probe);
  }
}

function planFiles(target,files,pkg,version) {
  const plan=[];
  for(const [name,digest] of Object.entries(files)) {
    // Launchers can contain local settings. package.json may have local
    // scripts or development metadata. Only its name and version belong to us.
    if(['start.cmd','stop.bat'].includes(name)) continue;
    const dest=join(target,name);
    const original=stat(dest)?sha(read(dest)):null;
    let hash=digest,content;
    if(name==='package.json') {
      if(pkg.name==='alaya' && pkg.version===version) hash=original;
      else {
        content=Buffer.from(JSON.stringify({...pkg,name:'alaya',version},null,2)+'\n');
        hash=sha(content);
      }
    }
    plan.push({name,hash,original,dest,content});
  }
  return plan;
}
function apply(folder,plan,metadata) {
  const changes=plan.filter(item=>item.original!==item.hash);
  const old=join(folder,'previous'),stage=join(folder,'staged');
  for(const dir of [old,stage]) {mkdirSync(dir);mkdirSync(join(dir,'public'));}
  const receipt=JSON.stringify({...metadata,files:plan.map(({name,hash,original})=>({name,hash,original}))},null,2);
  writeFileSync(join(folder,'files.json'),receipt,{flag:'wx',flush:true});
  const copy=(from,to,hash)=>{
    copyFileSync(from,to,constants.COPYFILE_EXCL);
    check(sha(read(to))===hash,'复制前后内容不一致，已停止。文件 '+to);
  };
  for(const {dest,name,original,hash,content} of changes) {
    if(original) copy(dest,join(old,name),original);
    if(content) writeFileSync(join(stage,name),content,{flag:'wx'});
    else copy(join(source,name),join(stage,name),hash);
  }
  const done=[];
  try {
    for(const item of changes) {
      const {dest,name,original}=item;
      regular(dirname(dest),true);
      check((stat(dest)?sha(read(dest)):null)===original,'更新期间有文件被其他程序修改。文件 '+name);
      renameSync(join(stage,name),dest);
      done.push(item);
    }
    for(const {dest,hash} of plan) check(sha(read(dest))===hash,'更新后校验未通过。');
    writeFileSync(join(folder,'SUCCESS.txt'),'更新完成。请保留此本机备份，勿转发。',{flag:'wx'});
    return {backupDir:folder,backupSha256:sha(receipt)};
  } catch(error) {
    const failed=[];
    for(const {name,hash,dest,original} of done.reverse()) {
      try {
        regular(dirname(dest),true);
        check(sha(read(dest))===hash,'文件已再次改变。');
        if(original) {
          const temp=join(stage,name);
          copy(join(old,name),temp,original);
          renameSync(temp,dest);
        } else unlinkSync(dest);
      } catch {failed.push(name);}
    }
    if(failed.length) throw new Error('还原未完成，请勿启动。请从备份 previous 恢复这些程序文件 '+failed.join('、'));
    throw new Error('写入失败，本次已替换的程序文件已还原。'+error.message);
  }
}
export async function installUpdate(options) {
  check(Number(process.versions.node.split('.')[0])>=24,'需要 Node.js 24 或更高版本。');
  const {files,release,version}=checkRelease();
  console.log('Alaya 工作站原址更新 '+release);
  console.log('请先等本轮任务和队列结束，用原工作站的 stop.bat 停服。项目无需结项。');
  const cli=options?[options.root]:process.argv.slice(2);
  check(cli.length<=1,'只接受一个旧工作站根目录参数。');
  const ui=cli.length?null:createInterface({input:process.stdin,output:process.stdout});
  let lock,db;
  try {
    const input=cli[0]??await ui.question('请粘贴旧工作站根目录的完整路径（含 start.cmd 的文件夹），然后按回车。\n> ');
    const {target,data,database,lockPath,pkg}=installation(input,options?.dataDir);
    check(compare(version,pkg.version)>=0,'更新包早于当前版本，请使用工作站的版本回退功能。');
    if (options) check(pkg.version===options.fromVersion && version===options.toVersion && compare(version,pkg.version)>0,
      '更新包或已安装的版本发生变化，请重新检查更新。');
    console.log('程序目录  '+target+'\n数据目录  '+data);
    lock=exclusive(lockPath);
    db=new DatabaseSync(database,{readOnly:true});
    const count=preflight(db,data);
    const plan=planFiles(target,files,pkg,version);
    const baseline=join(target,'build-state.mjs');
    if(options && stat(baseline)) {
      // Repeat the pre-download integrity check under the instance lock.
      // Also protect local files when a release adds a new module.
      const inventory=JSON.parse(read(baseline).toString().replace(/^export default /,''));
      check(inventory.version===pkg.version,'安装目录版本校验未通过。');
      for(const {name,original} of plan) {
        if(name==='package.json' || name==='build-state.mjs') continue;
        check(original===(inventory.files[name]??null),'程序文件有本地修改或存在重名文件。文件 '+name);
      }
    }
    const changes=plan.filter(item=>item.hash!==item.original);
    console.log('找到 '+count+' 个项目，需要更新 '+changes.length+' 个程序文件。');
    if(!changes.length) return console.log('程序文件已是此版本。未重复写入。');
    if(ui && (await ui.question('请确认目录、项目数和外部备份。输入 Y 更新，其他输入取消。\n> ')).trim().toLowerCase()!=='y')
      return console.log('已取消，没有替换程序文件。');
    const backups=join(target,'.studio-backups');
    directory(backups);
    // Keep room for SQLite's own journal suffix on long Windows paths.
    const folder=join(backups,'update-'+release+'-'+randomUUID().slice(0,8));
    mkdirSync(folder);
    console.log('本机备份位置  '+folder);
    const snapshot=join(folder,'studio.sqlite');
    await backup(db,snapshot);
    await verifyCopy(snapshot,folder,count);
    const schema=sha(JSON.stringify([db.prepare('PRAGMA user_version').get(),
      db.prepare('SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name').all()]));
    const result=apply(folder,plan,{schema,fromVersion:pkg.version,toVersion:version});
    console.log('覆盖更新完成。请在原目录双击 start.cmd，然后按 Ctrl+F5 刷新浏览器。');
    return result;
  } finally {ui?.close();db?.close();lock?.close();}
}
if(process.argv[1] && !relative(realpathSync.native(process.argv[1]),realpathSync.native(import.meta.filename)))
  installUpdate().catch(error=>{console.error('\n更新未完成。'+error.message);process.exitCode=1;});

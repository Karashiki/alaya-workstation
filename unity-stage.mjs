import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const inputs=['Assets','Packages','ProjectSettings'];
const versionFile='ProjectSettings/ProjectVersion.txt';
const changed='Unity 文件在处理期间发生变化，请重新提交构建。';
const unsafe='Unity 文件中存在链接、特殊文件或不安全的路径。';
const invalidVersion='请检查 ProjectSettings/ProjectVersion.txt 中的 m_EditorVersion。';
const options={bigint:true};
const same=(a,b)=>a.dev===b.dev && a.ino===b.ino;
const stable=(a,b)=>same(a,b) && a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
const within=(base,item)=>{
  const relative=path.relative(base,item);
  return relative!=='..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);
};

export class UnityStageError extends Error {
  constructor(message) { super(message); this.name='UnityStageError'; }
}
function fail(message) { throw new UnityStageError(message); }
function report(error,signal,fallback) {
  signal?.throwIfAborted();
  if(error instanceof UnityStageError) throw error;
  if(error.code==='ENOSPC') fail('磁盘空间不足，无法完成 Unity 构建。');
  fail(fallback);
}

async function checked(filename,directory) {
  const info=await lstat(filename,options);
  if(info.isSymbolicLink() || !(info.isDirectory() || (info.isFile() && info.nlink===1n)) ||
    (directory && !info.isDirectory()) || path.relative(filename,await realpath(filename))) fail(unsafe);
  return info;
}
async function directory(filename) {
  if(!path.isAbsolute(filename)) fail(unsafe);
  const name=path.resolve(filename);
  return {name,info:await checked(name,true)};
}
async function checkDir(dir) {
  if(!same(dir.info,await checked(dir.name,true))) fail(changed);
}
async function ownedTemp(parent) {
  await checkDir(parent);
  const name=await mkdtemp(path.join(parent.name,'alaya-unity-'));
  return directory(name);
}
// Only the private, out-of-workspace stage can have additional Unity-created
// children (Library, logs, editor scripts) that must be removed recursively.
async function cleanupStage(dir) {
  try {
    await checkDir(dir);
    await rm(dir.name,{recursive:true,maxRetries:3,retryDelay:100});
  } catch(error) {
    if(error.code!=='ENOENT') fail('无法安全清理 Unity 临时目录。');
  }
}

function component(name) {
  if(!name || /[\x00-\x1f<>:"/\\|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) fail(unsafe);
  return name;
}
function editorVersion(text) {
  const rows=text.split(/\r?\n/).map(s=>s.trim()).filter(s=>s.startsWith('m_EditorVersion:'));
  const version=rows[0]?.slice('m_EditorVersion:'.length).trim();
  if(rows.length!==1 || !/^\d{1,4}\.\d{1,3}\.\d{1,4}[abfp]\d{1,3}(?:c\d{1,3})?$/.test(version)) fail(invalidVersion);
  return version;
}

// Share the same sorted traversal for staging, approval verification and
// publishing. Never follow links or feed the digest bytes other than those
// copied. Length-framed file contents also distinguish empty directories.
async function transfer(from,to,signal,{project=false,verify=false,pending,trace}={}) {
  const digest=project?createHash('sha256'):null;
  const buffer=Buffer.allocUnsafe(512*1024);
  let fileCount=0,version;
  async function file(source,target,relative,before) {
    if(!project && /^Editor(?:-prev)?\.log$/i.test(path.basename(source))) fail('请将原始 Unity 编辑器日志移出交付目录。');
    const metadata=project && relative===versionFile;
    if(metadata && before.size>65536n) fail(invalidVersion);
    const header=metadata ? Buffer.alloc(Number(before.size)) : null;
    const input=await open(source,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let output,written;
    try {
      if(!stable(before,await input.stat(options)) || !stable(before,await checked(source))) fail(changed);
      if(target) {
        output=await open(target,'wx',0o600);
        written=await output.stat(options);
        pending?.set(target,written);
        if(!same(written,await checked(target))) fail(changed);
      }
      let bytes=0;
      while(bytes<Number(before.size)) {
        signal?.throwIfAborted();
        const {bytesRead}=await input.read(buffer,0,Math.min(buffer.length,Number(before.size)-bytes));
        if(!bytesRead) fail(changed);
        digest?.update(buffer.subarray(0,bytesRead));
        if(header) buffer.copy(header,bytes,0,bytesRead);
        if(output) {
          for(let offset=0;offset<bytesRead;) {
            const result=await output.write(buffer,offset,bytesRead-offset);
            if(!result.bytesWritten) fail('无法写入完整的 Unity 文件。');
            offset+=result.bytesWritten;
          }
        }
        bytes+=bytesRead;
      }
      if(!stable(before,await input.stat(options)) || !stable(before,await checked(source))) fail(changed);
      if(header) version=editorVersion(header.toString('utf8'));
      if(output) {
        const after=await checked(target);
        if(!same(written,after) || after.size!==before.size) fail(changed);
        pending?.set(target,after);
      }
      fileCount++;
    } finally {
      await Promise.all([input.close(),output?.close()]);
    }
  }
  async function visit(source,target,relative,top=false) {
    signal?.throwIfAborted();
    if(trace) trace.source=source;
    const info=await checked(source,top);
    const dir=info.isDirectory();
    digest?.update(JSON.stringify([relative,dir?'dir':String(info.size)])+'\n');
    if(!dir) return file(source,target,relative,info);
    let dest;
    if(target) {
      await mkdir(target,{mode:0o700});
      dest=await directory(target);
      pending?.set(dest.name,dest.info);
    }
    const names=(await readdir(source)).sort();
    for(const name of names) {
      signal?.throwIfAborted();
      component(name);
      if(dest) await checkDir(dest);
      await visit(path.join(source,name),target && path.join(target,name),relative+'/'+name);
    }
    if(!stable(info,await checked(source,true))) fail(changed);
    if(dest) await checkDir(dest);
  }
  await checkDir(from);
  const names=await readdir(from.name);
  if(project && inputs.some(name=>!names.includes(name))) fail('工作区根目录需包含 Assets、Packages 和 ProjectSettings。');
  if(verify && names.length!==inputs.length) fail(changed);
  for(const name of project?inputs:names.sort()) {
    component(name);
    if(to) await checkDir(to);
    await visit(path.join(from.name,name),to && path.join(to.name,name),name,project);
  }
  signal?.throwIfAborted();
  if(project && !version) fail(invalidVersion);
  if(!project && !fileCount) fail('Unity 构建产物为空。');
  if(!stable(from.info,await checked(from.name,true))) fail(changed);
  if(to) await checkDir(to);
  signal?.throwIfAborted();
  return {version,fileCount,sourceHash:digest?.digest('hex')};
}

export async function stageUnityProject(workspace,signal) {
  let temp;
  try {
    signal?.throwIfAborted();
    const source=await directory(workspace);
    // Windows workspace-write sessions can also write to TEMP. Create a
    // private sibling under the desktop user's local profile instead.
    const base=await directory(process.platform==='win32' && process.env.LOCALAPPDATA || homedir());
    const writable=[source.name,tmpdir(),process.env.TMPDIR,process.env.TEMP,process.env.TMP];
    if(writable.some(name=>name && within(name,base.name))) fail('缺少工作区和系统临时目录之外的用户构建目录。');
    temp=await ownedTemp(base);
    const projectDir=path.join(temp.name,'project');
    await mkdir(projectDir,{mode:0o700});
    const result=await transfer(source,await directory(projectDir),signal,{project:true});
    return {root:temp.name,projectDir,...result,cleanup:()=>cleanupStage(temp)};
  } catch(error) {
    if(temp) await cleanupStage(temp);
    report(error,signal,'无法复制 Unity 工程，请检查目录、文件占用和访问权限。');
  }
}

export async function verifyUnityStage(stage,signal) {
  try {
    signal?.throwIfAborted();
    if(stage.projectDir!==path.join(stage.root,'project')) fail(unsafe);
    const project=await directory(stage.projectDir);
    const result=await transfer(project,null,signal,{project:true,verify:true});
    if(result.sourceHash!==stage.sourceHash || result.version!==stage.version || result.fileCount!==stage.fileCount) fail(changed);
    return true;
  } catch(error) {
    report(error,signal,'无法核验已批准的 Unity 工程副本，请重新提交构建。');
  }
}

async function checkPending(pending,signal) {
  for(const [name,info] of pending) {
    signal?.throwIfAborted();
    const actual=await checked(name);
    if(!same(info,actual)) fail(changed);
    if(info.isDirectory()) {
      for(const item of await readdir(name)) if(!pending.has(path.join(name,item))) fail(changed);
    } else if(actual.size!==info.size) fail(changed);
  }
}

// Retry only operations that either succeeded or made no change. Recheck
// identities and the entire batch before every atomic publication attempt.
const transient=new Set(['EBUSY','EPERM','EACCES','ETXTBSY']);
const pauses=[150,350,750,1500,2500];
export async function publishUnityBuild(workspace,outputDir,signal,onEvent=()=>{}) {
  let phase='校验发布路径',attempt=1,final;
  const progress=message=>{phase=message;onEvent(message);};
  const trace={};
  const pending=new Map();
  const created=[];
  async function folder(parent,name) {
    await checkDir(parent);
    const filename=path.join(parent.name,name);
    let made=false;
    try { await mkdir(filename); made=true; }
    catch(error) { if(error.code!=='EEXIST') throw error; }
    trace.target=filename;
    const dir=await directory(filename);
    if(made) created.push(dir);
    return dir;
  }
  try {
    signal?.throwIfAborted();
    const work=await directory(workspace), output=await directory(outputDir);
    if(within(output.name,work.name) || within(work.name,output.name)) fail(unsafe);
    // Use the same filesystem as the final destination. The workspace's
    // temporary area stays out of normal deliveries until the atomic rename.
    progress('创建 .alaya-tmp 发布暂存目录');
    const temp=await ownedTemp(await folder(work,'.alaya-tmp'));
    pending.set(temp.name,temp.info);
    progress('复制 Unity 构建文件');
    trace.target=temp.name;
    await transfer(output,temp,signal,{pending,trace});
    trace.source=undefined;
    progress('准备交付目录 Builds/Windows-x64');
    const builds=await folder(work,'Builds');
    const destination=await folder(builds,'Windows-x64');
    const batch=new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID();
    final=path.join(destination.name,batch);
    for(;;attempt++) {
      progress('核验发布副本');
      await checkPending(pending,signal);
      await checkDir(builds);
      await checkDir(destination);
      try { await lstat(final); fail('构建批次已存在。'); }
      catch(error) { if(error.code!=='ENOENT') throw error; }
      signal?.throwIfAborted();
      progress('将暂存目录移入 Builds/Windows-x64');
      try { await rename(temp.name,final); break; }
      catch(error) {
        if(!transient.has(error.code) || attempt>pauses.length) throw error;
        onEvent('发布目录暂时不可用（'+error.code+'），正在重试 '+attempt+'/'+pauses.length);
        await delay(pauses[attempt-1],undefined,{signal});
      }
    }
    pending.clear();
    return 'Builds/Windows-x64/'+batch;
  } catch(error) {
    signal?.throwIfAborted();
    const code=error.code || (error instanceof UnityStageError?'VALIDATION':'UNKNOWN');
    const hint=error instanceof UnityStageError?error.message:
      ({ENOSPC:'磁盘空间不足',ENOENT:'文件或目录不存在',ENOTDIR:'路径被同名文件占用',
        EEXIST:'目标已存在',ENAMETOOLONG:'文件路径过长',EMFILE:'打开的文件过多',EIO:'磁盘读写错误',
        EROFS:'目标为只读'})[code] || (transient.has(code)?'请检查文件占用及目录访问权限':'请检查交付目录及文件状态');
    // The tool frame may lack workspace read permission. Keep file names
    // and machine paths out of the response, and only log relative paths locally.
    const relative=name=>{
      if(typeof name!=='string' || !path.isAbsolute(name)) return;
      for(const [base,label] of [[workspace,'Workspace'],[outputDir,'Player']]) {
        if(within(base,name)) return label+'/'+path.relative(base,name).split(path.sep).join('/');
      }
    };
    const failure=new UnityStageError('无法发布 Unity 构建 · '+phase+'（'+[error.syscall,code].filter(Boolean).join(' ')+
      (attempt>1?'，已尝试 '+attempt+' 次':'')+'）。'+hint);
    failure.diagnostic={phase,code,syscall:error.syscall,errno:error.errno,attempt,
      path:relative(error.path || trace.source),destination:relative(error.dest || final || trace.target),entries:pending.size,hint};
    throw failure;
  } finally {
    // The workspace is writable by others. Roll back only files and directories
    // we created, never an arbitrary subtree that appeared during publication.
    for(const [name,info] of [...pending].reverse()) {
      try {
        if(!same(info,await checked(name))) continue;
        if(info.isDirectory()) await rmdir(name);
        else await unlink(name);
      } catch { /* A replaced or occupied entry is left alone. */ }
    }
    // Existing directories, non-empty parents and replacements are never removed.
    for(const dir of created.reverse()) {
      try { await checkDir(dir); await rmdir(dir.name); }
      catch { /* The folder may now contain another delivery. */ }
    }
  }
}

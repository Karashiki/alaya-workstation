import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync
} from 'node:fs';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { rm } from 'node:fs/promises';
import { assertCompatible, HANDOFF_SCHEMA, syncMetadata } from './version.mjs';
import {
  allowedName, baselineProfiles, credentialName, identifier, projectCollections,
  scratchFolders, unityCacheFolders, workspaceNames
} from './store.mjs';

const game = 'Shared/Workspace';
const maxFile = 2 * 1024 ** 3;
const maxIndex = 256 * 1024 ** 2;
const ignored = new Set([
  '.git', '.svn', '.hg', '.bzr', '.gitconfig', '.inputs', ...scratchFolders, '.recovery', '.studio',
  '.studio-backups', '.codex', '.gemini', '.claude', '.azure', '.gnupg', '.config', '.docker',
  '.pypirc', '.yarnrc.yml', 'auth.json', '_netrc', 'node_modules', '.venv', '__pycache__', '.cache', '.vs',
  '.qwen', '.kimi', '.zcode', '.dsh', '.minimax', '.grok', '.codebuddy', '.opencode', '.ollama', '.lmstudio'
]);
const unityLocal = new Set(['library','temp','logs','obj','usersettings']);
const localPolicy = ['terminalSandbox','computerUseAutoApprove','allowedCommands','executionMode','toolProfile','cliWorkspace'];
const localFields = new Set([
  'workspace','baseDir','pmError','cwd','rollout','forkFrom','threadId','geminiThreadId','codexThreadId','sentImageHashes',
  'artistThreadId','plannerThreadId','assessmentThread','hostPromptChars','sessionId',
  'deepseek','deepseekConfig','apiKey','secret','accessToken','refreshToken','password','token',...localPolicy
]);
const artifactLists = ['artifactIds','inputIds','resultArtifactIds','candidateIds','rejectedIds','blockedIds'];

function check(condition, reason='项目快照不完整或格式无效') {
  if (!condition) throw new Error(reason);
}
const object = value => value !== null && typeof value==='object' && !Array.isArray(value);
const stat = file => lstatSync(file,{throwIfNoEntry:false});
const sha = text => createHash('sha256').update(text).digest('hex');
const samePath = file => !path.relative(file,realpathSync.native(file));
const portable = name => allowedName(name) && name.split('/').every(part=>
  !ignored.has(part.toLowerCase()) && !credentialName.test(part) && !/\.(?:keystore|p8|gpg|mobileprovision)$/i.test(part)) &&
  !/(^|\/)builds\/windows-x64(\/|$)/i.test(name);
const packagePath = name => name===game || name.startsWith(game+'/')
  ? 'game'+name.slice(game.length) : 'state/project/'+name;

// Only descend into real directories, including the archive's fixed top-level
// names. A checked leaf alone is insufficient if a parent was a junction.
function directory(root, relative='', create=false) {
  let current=path.resolve(root);
  // Windows TEMP can contain an 8.3 alias (e.g. ADMINI~1). Resolve it
  // without accepting a junction in the supplied path.
  const parent=path.dirname(current);
  const canonical=realpathSync.native(parent);
  if (path.relative(parent,canonical)) {
    for (let dir=parent; dir!==path.dirname(dir); dir=path.dirname(dir)) {
      check(!lstatSync(dir).isSymbolicLink(),'同步目录不能包含链接');
    }
    current=path.join(canonical,path.basename(current));
  }
  function visit() {
    const info=stat(current);
    if (!info && create) mkdirSync(current,{mode:0o700});
    else check(info?.isDirectory() && !info.isSymbolicLink(),'同步目录不存在或包含链接');
    check(samePath(current),'同步目录不能包含链接');
  }
  visit();
  if (relative) {
    check(allowedName(relative),'快照目录无效');
    for (const part of relative.split('/')) { current=path.join(current,part); visit(); }
  }
  return current;
}
function leaf(root, relative) {
  check(allowedName(relative),'快照文件名无效');
  const parts=relative.split('/'), name=parts.pop();
  return path.join(directory(root,parts.join('/')),name);
}
function regular(file, info) {
  check(info?.isFile() && info.nlink===1 && samePath(file),'快照文件缺失或包含不支持的链接');
  check(info.size<=maxFile,'同步文件超过 2 GiB，请单独保存大文件后再交接。文件名 '+path.basename(file));
}
function transferFile(source, target, buffer, expected) {
  const info=stat(source);
  regular(source,info);
  const input=openSync(source,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let output;
  try {
    const verify=value=>check(info.dev===value.dev && info.ino===value.ino && info.size===value.size &&
      info.ctimeMs===value.ctimeMs && info.mtimeMs===value.mtimeMs && value.nlink===1,
    '同步时文件发生变化，请停止修改后重试');
    verify(fstatSync(input));
    if (target) output=openSync(target,'wx',0o600);
    const hash=createHash('sha256');
    let left=info.size;
    while (left>0) {
      const n=readSync(input,buffer,0,Math.min(buffer.length,left),null);
      check(n>0,'快照文件读取不完整');
      hash.update(buffer.subarray(0,n));
      if (target) {
        let offset=0;
        while (offset<n) {
          const count=writeSync(output,buffer,offset,n-offset);
          check(count>0,'快照文件写入不完整');
          offset+=count;
        }
      }
      left-=n;
    }
    verify(fstatSync(input));
    verify(lstatSync(source));
    const digest=hash.digest('hex');
    if (expected) check(expected.hash===digest && expected.size===info.size,
      '快照文件校验失败，请重新获取完整版本。文件名 '+path.basename(source));
    return {hash:digest,size:info.size};
  } finally {
    closeSync(input);
    if (output!==undefined) closeSync(output);
  }
}

// Local-only entries are never added to the package. On replacement they
// remain on this machine, including .git and local engine caches.
function walk(root, onFile, onDir, onLocal) {
  function visit(dir, relative) {
    const names=workspaceNames(dir,relative);
    if (!names) return onLocal?.(relative);
    if (relative) onDir?.(relative);
    const caches=(relative===game || /^Employees\/\d+\/Workspace$/.test(relative)) && unityCacheFolders(dir,[]);
    for (const name of names.sort()) {
      const full=path.join(dir,name), rel=relative?relative+'/'+name:name;
      const info=lstatSync(full);
      if (info.isSymbolicLink() || !samePath(full) || !(info.isDirectory() || (info.isFile() && info.nlink===1))) continue;
      if (!portable(rel) || (info.isDirectory() && caches && caches.has(name.toLowerCase()))) {
        if (allowedName(rel)) onLocal?.(rel);
        continue;
      }
      if (info.isDirectory()) visit(full,rel);
      else onFile?.(rel,full);
    }
  }
  visit(root,'');
}

function quiescent(records) {
  check(!records.runs.some(r=>['running','waiting'].includes(r.status)) &&
    !records.approvals.some(a=>a.status==='pending' && !['art','support'].includes(a.kind)),
    '请等待当前执行和运行中的审批结束，再交接项目');
}
const machineApproval = approval=>!['art','support','unity-build'].includes(approval.kind);
function stripLocal(value, removed) {
  if (Array.isArray(value)) { for (const entry of value) stripLocal(entry,removed); return; }
  if (!object(value)) return;
  for (const [key,field] of Object.entries(value)) {
    if (localFields.has(key) || (key==='sourceArtifactId' && removed.has(field))) delete value[key];
    else if (key==='threads') value[key]={};
    else if (artifactLists.includes(key) && Array.isArray(field)) value[key]=field.filter(id=>!removed.has(id));
    else stripLocal(field,removed);
  }
}
function portableRecords({records,snapshots}) {
  quiescent(records);
  // A file deleted long ago can still occur in a baseline, its final
  // manifest, an interrupted run or an artifact. Apply the same policy to
  // every reference before enumerating the content-addressed objects.
  const removed=new Set(), blockedRuns=new Map();
  for (const snap of snapshots) {
    const omit=new Set(snap.runtimeDirs);
    let unity=false;
    const manifests=[snap.baseline,snap.manifest,snap.interrupted].filter(Boolean);
    for (const manifest of manifests) {
      if (Object.hasOwn(manifest,'ProjectSettings/ProjectVersion.txt')) unity=true;
      for (const prefix of baselineProfiles(Object.entries(manifest))) omit.add(prefix);
    }
    const excluded=[...omit];
    const blocked=name=>!portable(name) || (unity && unityLocal.has(name.split('/',1)[0].toLowerCase())) ||
      excluded.some(prefix=>name===prefix || name.startsWith(prefix+'/'));
    blockedRuns.set(snap.run,blocked);
    for (const manifest of manifests) for (const name of Object.keys(manifest)) {
      if (blocked(name)) delete manifest[name];
    }
    snap.runtimeDirs=[];
  }
  records.artifacts=records.artifacts.filter(a=>{
    if (!(blockedRuns.get(a.runId)?.(a.name) ?? !portable(a.name))) return true;
    removed.add(a.id);
    return false;
  });
  for (const run of records.runs) {
    if (run.status==='queued' && run.artifactIds?.some(id=>removed.has(id))) {
      throw new Error('排队任务引用了仅限本机的附件，请先处理该任务再交接');
    }
  }
  // CLI prompts may contain a raw command, network parameters and absolute
  // paths. Preserve the decision, but keep those details on the issuing host.
  for (const approval of records.approvals) {
    if (machineApproval(approval)) approval.description='执行权限申请（原始内容仅在发起设备上保留）';
  }
  stripLocal(records,removed);
  return {records,snapshots};
}

const references = new Map();
for (const [collection,names] of Object.entries({
  projects:['projectId'],
  workers:['workerId','ownerId','artistId','plannerId','fromId','toId','requesterId','workerIds',
    'reviewerIds','hostId','pmId','transferredFrom','memberIds','originWorkerId'],
  tasks:['taskId','focusId','taskIds','parentId','originTaskId'],
  meetings:['meetingId','roomId','meetingIds','convertedRoomId'],
  runs:['runId','activeRunIds','stoppingIds','runIds','handoffIds','currentRunId','artRunId',
    'retriedBy','replaces','replacementId','adjustmentId'],
  messages:['messageId','quoteId'],
  artifacts:[...artifactLists,'artifactId','sourceArtifactId','imageId','reviewedImageId'],
  policies:['previousId','supersededBy','pendingIds'],
  approvals:['approvalId']
})) for (const name of names) references.set(name,collection);

function validateRecords(projectId,{records,snapshots}) {
  check(object(records) && Object.keys(records).length===projectCollections.length && Array.isArray(snapshots));
  const ids=new Map();
  for (const key of projectCollections) {
    check(Array.isArray(records[key]));
    const found=new Set();
    ids.set(key,found);
    for (const row of records[key]) {
      check(object(row) && !found.has(identifier(row.id)) && typeof row.createdAt==='string');
      found.add(row.id);
      check(key==='projects'?row.id===projectId:key==='events'?!!row.runId:row.projectId===projectId,
        '项目快照混入了其他项目的记录');
    }
  }
  check(records.projects.length===1);
  function linked(key,id) {
    check(ids.get(key).has(id),'项目快照存在缺失或跨项目引用（'+key+'）');
  }
  function inspect(value) {
    if (Array.isArray(value)) { value.forEach(inspect); return; }
    if (!object(value)) return;
    for (const [name,field] of Object.entries(value)) {
      check(!localFields.has(name) && !['__proto__','constructor','prototype'].includes(name),
        '项目快照包含不可转移的本机信息');
      if (name==='threads') check(object(field) && !Object.keys(field).length);
      const ref=references.get(name);
      if (!ref || field==null || field==='') inspect(field);
      else if (name.endsWith('Ids')) {
        check(Array.isArray(field));
        for (const id of field) linked(ref,id);
      } else linked(ref,field);
    }
  }
  inspect(records);
  quiescent(records);
  const numbers=new Set();
  for (const worker of records.workers) {
    check(typeof worker.employeeNo==='string' && /^\d{4,}$/.test(worker.employeeNo) &&
      Number.isSafeInteger(Number(worker.employeeNo)) && !numbers.has(worker.employeeNo),'员工工号无效或冲突');
    numbers.add(worker.employeeNo);
  }
  for (const room of records.meetings) {
    for (const id of Object.keys(room.reviews || {})) linked('workers',id);
    for (const {from,to} of room.transfers || []) { linked('workers',from); linked('workers',to); }
    if (room.mode==='collaboration') check(object(room.threads));
  }
  for (const run of records.runs) linked('workers',run.workerId);
  const hashes=new Map(), seen=new Set();
  function blob(entry) {
    check(object(entry) && validFile(entry) && (!hashes.has(entry.hash) || hashes.get(entry.hash)===entry.size),
      '交付历史的摘要或大小无效，单个文件最大支持 2 GiB');
    hashes.set(entry.hash,entry.size);
  }
  for (const snap of snapshots) {
    linked('runs',snap.run);
    check(!seen.has(snap.run) && object(snap.baseline) && Array.isArray(snap.runtimeDirs) && !snap.runtimeDirs.length);
    seen.add(snap.run);
    for (const manifest of [snap.baseline,snap.manifest,snap.interrupted]) {
      if (manifest===null) continue;
      check(object(manifest));
      for (const [name,entry] of Object.entries(manifest)) {
        check(portable(name),'历史快照路径无效');
        blob(entry);
      }
    }
  }
  for (const artifact of records.artifacts) {
    linked('workers',artifact.workerId);
    linked('runs',artifact.runId);
    check(portable(artifact.name) && seen.has(artifact.runId),'交付快照索引缺失或路径无效');
    for (const key of ['resourcePath','sharedPath','deliveryPath']) if (artifact[key]) check(portable(artifact[key]));
    blob(artifact);
  }
  return hashes;
}
function validFile(file) {
  return typeof file.hash==='string' && /^[0-9a-f]{64}$/.test(file.hash) &&
    Number.isSafeInteger(file.size) && file.size>=0 && file.size<=maxFile;
}

function validateTree({dirs,files,records}) {
  check(Array.isArray(dirs) && Array.isArray(files));
  const used=new Set(), folders=new Set(['']);
  const unityRoots=new Set();
  for (const file of files) {
    check(object(file) && validFile(file) && portable(file.name),'项目文件路径或摘要无效');
    if (file.name.endsWith('/ProjectSettings/ProjectVersion.txt')) unityRoots.add(file.name.split('/ProjectSettings/')[0]);
  }
  function add(name,folder) {
    check(portable(name),'项目目录无效');
    const lower=name.toLowerCase();
    check(!used.has(lower),'项目快照存在大小写冲突或重复路径');
    const parent=name.includes('/')?path.posix.dirname(name):'';
    check(folders.has(parent),'项目快照缺少父目录');
    if (unityRoots.has(parent) && (parent===game || /^Employees\/\d+\/Workspace$/.test(parent))) {
      check(!unityLocal.has(path.posix.basename(lower)),'项目快照不能包含 Unity 本机缓存');
    }
    used.add(lower);
    if (folder) folders.add(name);
  }
  for (const dir of dirs) add(dir,true);
  for (const file of files) add(file.name,false);
  check(folders.has(game),'项目缺少共享工作区');
  for (const worker of records.workers) check(folders.has('Employees/'+worker.employeeNo+'/Workspace'),
    '项目缺少员工工作区');
}

function snapshot({projectId,records,workspace,destination,blobDirectory,metadata}) {
  const data=portableRecords(records);
  const hashes=validateRecords(projectId,data);
  const root=directory(workspace);
  const buffer=Buffer.allocUnsafe(1024*1024);
  const payload={version:HANDOFF_SCHEMA,projectId,...data,dirs:[],files:[]};
  if(metadata) {
    assertCompatible(metadata);
    for(const key of Object.keys(syncMetadata())) payload[key]=metadata[key];
  }
  if (destination) {
    const relative=path.relative(root,destination);
    check(path.isAbsolute(relative) || relative.startsWith('..'+path.sep) || relative==='..','不能在项目内部创建同步包');
    directory(destination,'game',true);
    directory(destination,'state/project',true);
    directory(destination,'state/blobs',true);
  }
  walk(root,(name,file)=>{
    const target=destination && path.join(destination,packagePath(name));
    payload.files.push({name,...transferFile(file,target,buffer)});
  },name=>{
    payload.dirs.push(name);
    // A fresh, private export root has no pre-existing project entries.
    if (destination && name!==game) mkdirSync(path.join(destination,packagePath(name)));
  });
  validateTree(payload);
  const serialized=JSON.stringify(payload);
  check(Buffer.byteLength(serialized)<=maxIndex,'项目历史索引超过 256 MiB，无法一次性交接');
  const digest=sha(serialized);
  if (destination) {
    const blobs=directory(blobDirectory);
    for (const [hash,size] of hashes) {
      transferFile(path.join(blobs,hash),path.join(destination,'state','blobs',hash),buffer,{hash,size});
    }
    writeFileSync(path.join(destination,'state','snapshot.json'),serialized,{flag:'wx',mode:0o600});
  }
  return {digest};
}

// The caller holds this project's dispatch gate. Keep SQLite and its live
// caches on the main thread, but run all recursive I/O and hashing elsewhere.
// Wait for exit, not just the first message, before releasing scratch paths.
const workerJob='alaya-project-files-v1';
if (!isMainThread && workerData?.job===workerJob) {
  try {
    const result=workerData.stage ? stageImport(workerData) : snapshot(workerData);
    parentPort.postMessage({result});
  } catch (error) {
    parentPort.postMessage({error:{message:error.message,code:error.code,compatibility:error.compatibility}});
  }
}

function runFileJob(input) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{execArgv:[],workerData:{job:workerJob,...input}});
    let reply,failure;
    worker.once('message',message=>{reply=message;});
    worker.once('error',error=>{failure=error;});
    worker.once('messageerror',error=>{failure=error;});
    worker.once('exit',code=>{
      if (failure) return reject(failure);
      if (reply?.error) return reject(Object.assign(new Error(reply.error.message),reply.error));
      if (code || !reply?.result) return reject(new Error('项目文件处理进程异常退出，请重试'));
      resolve(reply.result);
    });
  });
}
function scanProject(store,projectId,destination,metadata) {
  const records=store.transfer.read(projectId);
  if(metadata===undefined) {
    metadata=syncMetadata();
    // Older schedulers cannot route new engine IDs or select Helium. Keep
    // old projects interoperable and compare old digests with their original envelope.
    if(records.records.workers.some(w=>!w.dismissedAt && (!['codex','gemini','deepseek'].includes(w.engine) ||
      w.engine==='gemini' && w.model==='gemini-helium'))) metadata.minimumStudioVersion='0.2.2';
    if(records.records.projects.some(p=>p.taskTree)||records.records.meetings.some(m=>m.memberIds)) metadata.minimumStudioVersion='0.3.0';
  }
  return runFileJob({projectId,metadata,records,workspace:store.projectDir(projectId),
    destination,blobDirectory:destination && store.transfer.blobs()}).then(result=>({...result,metadata}));
}
export async function exportProject(store,projectId,dir) {
  const target=directory(dir,'',true);
  check(!readdirSync(target).length,'导出目录必须为空');
  return scanProject(store,projectId,target);
}
export async function localFingerprint(store,projectId,metadata) {
  // Compare an existing checkout with the same envelope it had at save time.
  // Installing a new app version alone must not look like an unsaved edit.
  // null explicitly selects the original v1 envelope without metadata.
  return (await scanProject(store,projectId,undefined,metadata)).digest;
}

function localize(data,prior,target) {
  const {records}=data;
  const project=records.projects[0];
  project.workspace=target;
  project.baseDir=prior?.records.projects[0].baseDir || '';
  const before=new Map(prior?.records.workers.map(worker=>[worker.id,worker]));
  const decisions=new Map(prior?.records.approvals.map(approval=>[approval.id,approval]));
  for (const approval of records.approvals) {
    const previous=decisions.get(approval.id);
    if (previous && previous.runId===approval.runId && machineApproval(previous) && machineApproval(approval)) {
      approval.description=previous.description;
    }
  }
  const workers=new Map();
  for (const worker of records.workers) {
    worker.workspace=path.join(target,'Employees',worker.employeeNo);
    worker.threadId=null;
    const previous=before.get(worker.id);
    if (previous?.engine===worker.engine) {
      for (const key of localPolicy) if (Object.hasOwn(previous,key)) worker[key]=previous[key];
    }
    if (['codex','gemini'].includes(worker.engine)) worker.terminalSandbox ??= true;
    if (worker.engine==='codex') worker.computerUseAutoApprove ??= false;
    workers.set(worker.id,worker);
  }
  for (const run of records.runs) {
    if (['codex','gemini'].includes(run.engine)) run.terminalSandbox=workers.get(run.workerId).terminalSandbox!==false;
    else if(workers.get(run.workerId).cliWorkspace===true && ['work','handoff','room-work','room-review'].includes(run.kind)) run.cliWorkspace=true;
  }
}

function stageImport({projectId,dir,expectedDigest,stage,existing,blobDirectory}) {
  const source=directory(dir);
  const index=leaf(source,'state/snapshot.json');
  const info=stat(index);
  regular(index,info);
  check(info.size<=maxIndex,'项目历史索引超过 256 MiB');
  const raw=readFileSync(index,'utf8');
  const digest=sha(raw);
  if (expectedDigest!==undefined) check(digest===expectedDigest,'项目快照与交接版本不匹配');
  const data=JSON.parse(raw);
  assertCompatible(data,data?.version??null);
  check(data.projectId===projectId,'项目编号或快照版本不匹配');
  const hashes=validateRecords(projectId,data);
  validateTree(data);

  directory(stage);
  const buffer=Buffer.allocUnsafe(1024*1024);
  // Verify and stage every byte before touching the live project. Git
  // doesn't preserve empty directories, so build them from the index.
  for (const name of data.dirs) mkdirSync(path.join(stage,name));
  for (const file of data.files) {
    transferFile(leaf(source,packagePath(file.name)),path.join(stage,file.name),buffer,file);
  }
  if (hashes.size) {
    const blobs=directory(blobDirectory), remote=directory(source,'state/blobs');
    const temp=mkdtempSync(path.join(blobs,'.incoming-'));
    try {
      for (const [hash,size] of hashes) {
        const input=path.join(remote,hash), output=path.join(blobs,hash);
        if (stat(output)) {
          transferFile(input,null,buffer,{hash,size});
          transferFile(output,null,buffer,{hash,size});
          continue;
        }
        // Blob files are immutable and shared across projects. A late
        // rollback may leave verified, unreferenced objects here.
        const file=path.join(temp,hash);
        transferFile(input,file,buffer,{hash,size});
        renameSync(file,output);
      }
    } finally { rmSync(temp,{recursive:true,force:true}); }
  }
  const local=[];
  if (existing) walk(directory(existing),null,null,name=>local.push(name));
  const {records,snapshots,dirs}=data;
  return {data:{records,snapshots,dirs},local,digest};
}

export async function importProject(store,projectId,dir,expectedDigest,beforeInstall) {
  identifier(projectId);
  const target=store.transfer.location(projectId);
  const existing=store.get('projects',projectId) ? target : null;
  check(existing || !stat(target),'项目目录已有文件，请先检查该目录');
  const parent=path.dirname(target);
  const stage=mkdtempSync(path.join(parent,'.alaya-incoming-'));
  let backupDir=null, oldRoot, installed=false, archived=false;
  const moved=[];
  try {
    const {data,digest,local}=await runFileJob({projectId,dir,expectedDigest,stage,existing,
      blobDirectory:store.transfer.blobs()});
    if(beforeInstall) await beforeInstall();
    // Recheck the destination after staging. From here through commit and
    // rollback there is no await that could interleave another store action.
    check(store.transfer.location(projectId)===target && (existing ?
      store.get('projects',projectId) : !store.get('projects',projectId) && !stat(target)),
    '接管期间本机项目目录发生变化，请检查后重试');
    directory(stage);
    const prior=existing ? store.transfer.read(projectId) : null;
    if (prior) quiescent(prior.records);
    localize(data,prior,target);
    if (prior) {
      backupDir=mkdtempSync(path.join(parent,'.alaya-backup-'+projectId+'-'));
      oldRoot=path.join(backupDir,'project');
      writeFileSync(path.join(backupDir,'records.json'),JSON.stringify(prior),{flag:'wx',mode:0o600});
    }
    store.tx(()=>{
      store.transfer.replace(projectId,prior,data);
      if (prior) {
        renameSync(target,oldRoot);
        archived=true;
        const incomingDirs=new Set(data.dirs);
        for (const name of local) {
          // Never recreate a directory the other machine deliberately
          // removed. Local-only contents of deleted folders stay in backup.
          if (name.includes('/') && !incomingDirs.has(path.posix.dirname(name))) continue;
          const dest=leaf(stage,name);
          check(!stat(dest),'本机保留文件与传入工程冲突');
          const original=leaf(oldRoot,name);
          renameSync(original,dest);
          moved.push({dest,original});
        }
      }
      renameSync(stage,target);
      installed=true;
    });
    return {digest,backupDir};
  } catch (error) {
    // Covers failures inside the SQLite savepoint as well as RELEASE itself.
    // If an external file lock prevents undo, leave every copy in place.
    try {
      if (installed) renameSync(target,stage);
      for (const {dest,original} of moved.reverse()) renameSync(dest,original);
      if (archived) renameSync(oldRoot,target);
    } catch {
      throw new Error('接管失败，文件被占用，已保留原项目和暂存目录，请先核对 '+(backupDir || stage),{cause:error});
    }
    await rm(stage,{recursive:true,force:true});
    if (backupDir) await rm(backupDir,{recursive:true,force:true});
    if (error.errcode===1555 || error.errcode===2067) throw new Error('接管记录编号与本机其他项目冲突，已保留原有项目');
    throw error;
  }
}


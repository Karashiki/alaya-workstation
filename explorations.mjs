import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,realpathSync,renameSync,rmSync} from 'node:fs';
import path from 'node:path';
import {mergeLines,textFile} from './versions.mjs';

// Only local, store-owned directory identities authorize writes or cleanup.
// A synced topic, a worker response or a client-supplied path never does.
function identity(dir) {
  const s=lstatSync(dir,{bigint:true});
  if(!s.isDirectory() || s.isSymbolicLink() || path.relative(dir,realpathSync.native(dir)))
    throw new Error('工作区目录已被替换或包含链接');
  return [s.dev,s.ino,s.birthtimeNs].join('/');
}
function check(dir,expected) {
  if(identity(dir)!==expected) throw new Error('工作区目录已被替换，操作已停止');
  return dir;
}
// Windows may briefly hold a directory open after a scan. Both retirement
// and rollback run in the same synchronous transaction. Recheck ownership
// on every attempt and keep the entire retry window below 100 ms.
function moveOwned(dir,dest,owner) {
  const delays=[10,25,50];
  for(let attempt=0;;attempt++) {
    check(dir,owner);
    try { return renameSync(dir,dest); }
    catch(error) {
      if(process.platform!=='win32'||attempt>=delays.length||!['EPERM','EBUSY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,delays[attempt]);
    }
  }
}

export function createExplorations({db,root,chain,identifier,get,created,sourceDir,scan,headFile,
  mergeText,publishCopy,promote,workspaceNames,versionable}) {
  // Keep the large manifest out of status refreshes and directory lookups.
  db.exec('CREATE TABLE IF NOT EXISTS local_explorations (id TEXT PRIMARY KEY, project TEXT NOT NULL, details TEXT NOT NULL, retired TEXT, baseline TEXT NOT NULL)');
  const lookup=db.prepare('SELECT details FROM local_explorations WHERE project=? AND id=? AND retired IS NULL');
  const manifest=db.prepare('SELECT baseline FROM local_explorations WHERE project=? AND id=? AND retired IS NULL');
  const remove=db.prepare('DELETE FROM local_explorations WHERE project=? AND id=? AND retired=?');
  const parent=(projectId,create=false)=>chain(root,['Explorations',identifier(projectId)],create);
  const load=m=>JSON.parse(lookup.get(m.projectId,m.id)?.details||'null');
  function local(m) {
    const d=load(m);
    if(!m.exploration || m.sandbox?.status!=='active' || !d || m.sandbox.key!==d.key ||
       d.baseWorkerId!==m.sandbox.baseWorkerId) throw new Error('此探索的工作区不在本机或已关闭');
    const dir=check(chain(parent(m.projectId),[identifier(m.id)],false),d.owner);
    const workspace=check(chain(dir,['Workspace'],false),d.copy);
    const objects=check(chain(dir,['Objects'],false),d.objects);
    return {...d,dir,workspace,objects};
  }
  function forRun(r) {
    const m=get('meetings',r.sandboxId);
    if(!m || !r.topicRun || !r.exploration || r.shared || (r.projectChat && r.readWorkspace!=='exploration') || m.id!==r.roomId ||
      m.taskId!==r.taskId || m.projectId!==r.projectId || get('workers',r.workerId)?.projectId!==m.projectId)
      throw new Error('探索执行与工作区不一致');
    return local(m);
  }
  function source(m,baseWorkerId) {
    const dir=sourceDir(m.projectId,baseWorkerId);
    const target=baseWorkerId?get('workers',baseWorkerId).name+' 的工位':'Shared/Workspace';
    return {dir,target};
  }
  function start(m,baseWorkerId) {
    const {dir:base}=source(m,baseWorkerId);
    const original=identity(base),dir=path.join(parent(m.projectId,true),identifier(m.id));
    mkdirSync(dir);
    const owner=identity(dir);
    created.push({undoMerge(){rmSync(check(dir,owner),{recursive:true,force:true});}});
    const workspace=chain(dir,['Workspace']),objects=chain(dir,['Objects']);
    const baseline=scan(base,new Set(),{shared:true},[],null,workspace,objects);
    check(base,original);
    const key=randomUUID();
    const details={original,baseWorkerId,owner,copy:identity(workspace),objects:identity(objects),key};
    db.prepare('INSERT INTO local_explorations(id,project,details,baseline) VALUES(?,?,?,?)')
      .run(m.id,m.projectId,JSON.stringify(details),JSON.stringify(baseline));
    return {status:'active',baseWorkerId,key};
  }

  // For a removed file, distinguish actual absence from an omitted link,
  // profile or unsafe path. A hidden entry must never imply deletion.
  function checkPath(dir,name) {
    const parts=name.split('/');
    let prefix='';
    for(const part of parts.slice(0,-1)) {
      prefix=prefix?prefix+'/'+part:part;
      try { dir=chain(dir,[part],false); }
      catch(err) { if(err.code==='ENOENT') return; throw err; }
      if(!workspaceNames(dir,prefix)) throw new Error('受保护的目录');
    }
  }
  function plan(m) {
    const d=local(m),baseline=new Map(Object.entries(JSON.parse(manifest.get(m.projectId,m.id).baseline)));
    const current=scan(d.workspace,new Set(),{shared:true},[...baseline],null,null,d.objects);
    let target,dir;
    try {
      const src=source(m,d.baseWorkerId);
      dir=check(src.dir,d.original);
      target=src.target;
    } catch { target='原目录不可用，请先恢复原目录'; }
    const names=[...new Set([...baseline.keys(),...Object.keys(current)])].sort();
    const changes=[],signature=createHash('sha256').update(JSON.stringify([m.id,m.revision,d.key,!!dir]));
    const buffer=Buffer.allocUnsafe(1024*1024);
    const seen=new Map();
    for(const name of names) {
      const base=baseline.get(name),mine=current[name];
      if(base?.hash===mine?.hash) continue;
      const change=mine?base?'modified':'created':'deleted';
      const info={name,change,autoMerged:false,identical:false,conflict:false};
      const item={info,base,mine};
      changes.push(item);
      const key=name.toLowerCase();
      if(seen.has(key)) {
        const other=seen.get(key);
        other.conflict=info.conflict=true;
        delete other.resolvable;
      }
      seen.set(key,info);
      try {
        if(!dir || !versionable(name)) throw new Error('目标路径不可用');
        if(!mine) {
          checkPath(d.workspace,name);
          if(headFile(d.workspace,name,buffer,d.objects)) throw new Error('原文件仍存在');
        }
        checkPath(dir,name);
        item.head=headFile(dir,name,buffer,d.objects);
        const head=item.head;
        if(head?.hash===mine?.hash) info.identical=true;
        else if(head?.hash!==base?.hash) {
          // Conservative, deterministic text merge only. Never call an AI to
          // choose between an edited file and a removal or a binary change.
          if(base && mine && head && textFile(name) && !/\.(?:json|xml|ya?ml|csv)$/i.test(name)) {
            item.merged=mergeLines(...[base,head,mine].map(f=>mergeText(f,d.objects)));
            info.autoMerged=typeof item.merged==='string';
          }
          if(!info.autoMerged && !info.conflict) {
            // Only a comparison of three verified paths may offer a choice.
            // Structural failures, unsafe paths and case collisions stay blocked.
            info.conflict=info.resolvable=true;
            info.headExists=!!head;
          }
        }
      } catch { info.conflict=true; }
      signature.update(JSON.stringify([name,base?.hash,item.head?.hash,mine?.hash,info.conflict,info.autoMerged]));
    }
    return {d,target,dir,changes,token:signature.digest('hex')};
  }

  // Retire by rename inside the same transaction as the topic and receipt.
  // Purge only after commit, retrying any locked directory at next startup.
  function purge(project,id,retired,owner) {
    const dir=path.join(parent(project),identifier(retired));
    if(lstatSync(dir,{throwIfNoEntry:false})) rmSync(check(dir,owner),{recursive:true,force:true,maxRetries:2});
    remove.run(project,id,retired);
  }
  for(const row of db.prepare('SELECT project,id,retired,details FROM local_explorations WHERE retired IS NOT NULL').all()) {
    try { purge(row.project,row.id,row.retired,JSON.parse(row.details).owner); } catch { /* still locked */ }
  }
  function retire(m) {
    const {dir,owner}=local(m);
    const retired='retired-'+randomUUID(),dest=path.join(parent(m.projectId),retired);
    moveOwned(dir,dest,owner);
    created.push({
      undoMerge(){moveOwned(dest,dir,owner);},
      afterCommit(){purge(m.projectId,m.id,retired,owner);}
    });
    db.prepare('UPDATE local_explorations SET retired=? WHERE project=? AND id=?').run(retired,m.projectId,m.id);
  }
  function review(m,request) {
    const {action,name}=request;
    const {d,dir,changes,target,token}=plan(m);
    if(action==='topic.changes') return {target,token,files:changes.map(c=>c.info)};
    if(!request.token||request.token!==token) throw new Error('文件或目标已变化，请重新查看变更后再确认');
    if(action==='topic.diff') {
      const item=changes.find(c=>c.info.name===name);
      if(!item) throw new Error('没有此文件的变更');
      const [base,head,mine]=[item.base,item.head,item.mine].map(f=>mergeText(f,d.objects));
      const binary=[base,head,mine].includes(undefined);
      return binary?{binary,base:null,head:null,mine:null,merged:null}:
        {binary,base,head,mine,merged:item.info.conflict?null:item.merged??mine};
    }
    if(request.confirmed!==true) throw new Error('请先核对并确认文件变更');
    if(action==='topic.merge') {
      const unresolved=changes.filter(c=>c.info.conflict);
      const picks=request.resolutions??[];
      const choices=new Map();
      if(!Array.isArray(picks) || picks.length!==unresolved.length)
        throw new Error('存在合并冲突或文件已变化，主项目未修改。请逐项处理后重新确认。');
      for(const pick of picks) {
        if(!['head','mine'].includes(pick?.choice) || choices.has(pick.name)) throw new Error('请重新核对冲突处理方式');
        choices.set(pick.name,pick.choice);
      }
      if(!dir || unresolved.some(({info})=>!info.resolvable || !choices.has(info.name)))
        throw new Error('存在合并冲突，主项目未修改。请处理后重新查看变更。');
      const prior=new Map(),next=Object.create(null);
      for(const {info,head,mine,merged} of changes) {
        if(info.identical) continue;
        if(choices.get(info.name)==='head') continue;
        prior.set(info.name,head);
        if(mine) next[info.name]=promote(mine,merged,d.objects);
      }
      if(!prior.size) throw new Error('没有需要写回的变更。若不再需要副本，请选择放弃副本。');
      check(dir,d.original);
      publishCopy({id:m.id,projectId:m.projectId},prior,next,prior.keys(),dir);
      retire(m);
      return {status:'merged',baseWorkerId:d.baseWorkerId,fileCount:prior.size};
    } else if(action!=='topic.discard') throw new Error('未知的工作区操作');
    retire(m);
    return {status:'discarded',baseWorkerId:d.baseWorkerId,
      fileCount:changes.filter(x=>!x.info.identical).length};
  }
  return {start,local,forRun,review};
}

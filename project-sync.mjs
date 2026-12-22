import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { protectSecret, revealSecret } from './secrets.mjs';
import { createGitTransport, repositoryName } from './sync-git.mjs';
import { exportProject, importProject, localFingerprint } from './sync-snapshot.mjs';
import { assertCompatible, assertControl, compatibility, HANDOFF_SCHEMA, syncMetadata } from './version.mjs';

const minute=60_000;
const now=()=>new Date().toISOString();
const age=timestamp=>Date.now()-Date.parse(timestamp);
function check(condition,message) {
  if(!condition) throw Error(message);
}
function options(data) {
  const autoSave=data.autoSave??0;
  check([0,30,60].includes(autoSave),'请选择有效的自动保存间隔');
  return {autoSave,allowRemote:data.allowRemote!==false};
}
function describe(err) {
  if(err.code==='INCOMPATIBLE_VERSION') return err.message;
  return err.code ? '同步文件操作失败，请检查磁盘空间、文件占用与访问权限（'+err.code+'）' :
    (err.message||'同步操作未完成').slice(0,360);
}

// Only the project data and authenticated control commits leave this device.
// Private settings, credentials, scheduler gates and interrupted operations
// survive restart independently of the project database being replaced.
export function createProjectSync(store,dataDir,settings={}) {
  const root=join(realpathSync.native(dataDir),'GitSync'),file=join(root,'bindings.json');
  const saved=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{deviceId:randomUUID(),projects:[]};
  const deviceId=saved.deviceId, bindings=new Map(), active=new Set(), connecting=new Set();
  const pollMs=settings.pollMs??20_000;
  let studio,closing=false,paused=false,timer;
  function make(config,git=createGitTransport(root,config.repo,settings)) {
    let versions;
    try {
      if(config.localMetadata) assertCompatible(config.localMetadata);
      versions=config.last?assertControl(config.last.data):compatibility(syncMetadata());
    } catch(error) {
      if(!error.compatibility) throw error;
      versions=error.compatibility;
    }
    return {config,git,versions,verified:false,locked:false,online:false,error:'',busy:false,checking:false,lastPoll:0};
  }
  for(const config of saved.projects) bindings.set(config.projectId,make(config));
  function persist() {
    mkdirSync(root,{recursive:true});
    const tmp=file+'.tmp';
    writeFileSync(tmp,JSON.stringify({deviceId,projects:[...bindings.values()].map(x=>x.config)}),{mode:0o600,flush:true});
    renameSync(tmp,file);
  }
  const record=b=>b.config.last?.data;
  const owner=b=>record(b)?.owner?.id===deviceId;
  const who=b=>({id:deviceId,name:b.config.deviceName,...syncMetadata()});
  const key=b=>b.key??=revealSecret(b.config.secret);
  const activity=b=>studio.syncActivity(b.config.projectId);
  const canRecover=b=>!!(!paused && b.verified && b.online && record(b)?.owner && !owner(b) && age(record(b).lastSeen)>10*minute);
  const locked=b=>paused || b.locked || !b.verified || b.versions.incompatible || !owner(b) || !!record(b)?.request || !!b.config.unsafe;
  function gate(id) {
    if(paused) return true;
    const b=bindings.get(id);
    if(!b) return false;
    const request=record(b)?.request;
    if(!b.locked && b.verified && !b.versions.incompatible && owner(b) && !b.config.unsafe && request?.accepted &&
      request.mode==='queue' && b.config.queue?.id===request.id) return b.members??=new Set(b.config.queue.ids);
    return locked(b) ? true : b.config.holdQueue?'hold':false;
  }
  function state() {
    return {deviceId,projects:[...bindings.values()].map(b=>{
      const c=b.config,d=record(b),ours=owner(b);
      const phase=b.locked?'saving':!b.online?'offline':!d?.owner?'ready':!ours?'remote':d.request?'draining':'active';
      return {projectId:c.projectId,name:d?.name||store.get('projects',c.projectId)?.name,repo:c.repo,deviceName:c.deviceName,
        phase,lease:d?.lease,remoteAllowed:d?.allowRemote,unsafe:!!c.unsafe,owner:d?.owner?.name||'',ownerId:d?.owner?.id||'',request:d?.request||null,activity:ours?activity(b):d?.activity,
        ...b.versions,version:d?.version||0,updatedAt:d?.updatedAt,lastSeen:d?.lastSeen,connected:b.online,canRecover:canRecover(b),
        error:b.error||(c.unsafe?'上次停止未能确认回滚完成，请在来源设备核对后处理':''),
        readOnly:locked(b),busy:b.busy,autoSave:c.autoSave,allowRemote:c.allowRemote,autoTake:!!c.autoTake,
        autoResume:!!c.autoResume,holdQueue:!!c.holdQueue,backupDir:c.backupDir};
    })};
  }
  async function scratch(fn) {
    mkdirSync(root,{recursive:true});
    const dir=await mkdtemp(join(root,'transfer-'));
    try {return await fn(dir);}
    finally {await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:150});}
  }
  function remember(b,next) {
    const c=b.config;
    if(c.localMetadata) assertCompatible(c.localMetadata);
    const versions=assertControl(next.data);
    if(next.data.projectId!==c.projectId || next.data.repositoryId!==c.repositoryId)
      throw Error('远程项目或仓库身份不匹配，已停止同步');
    const wasFrozen=locked(b);
    const changed=c.last?.tip!==next.tip;
    if(c.candidate && next.data.snapshot.digest===c.candidate.digest &&
      next.data.version===c.candidate.version) {
      c.localDigest=c.candidate.digest;
      c.localMetadata=c.candidate.metadata??null;
      delete c.candidate;
    }
    if(activity(b).unsafe && next.data.owner?.id===deviceId) c.unsafe=true;
    c.last=next;
    b.versions=versions;
    b.online=true;
    b.verified=true;
    b.lastPoll=Date.now();
    if(changed || c.unsafe) persist();
    if(wasFrozen && !locked(b) && !activity(b).unsafe) studio.wakeProject(c.projectId);
  }
  async function read(b) {
    try {
      await b.git.open(b.config.repositoryId);
      remember(b,await b.git.read(key(b),b.config.last));
    } catch(error) {
      b.online=false;
      // Wait for a confirmed owner after a restart or network interruption.
      // Already running turns may finish; no new turn is dispatched.
      b.verified=false;
      throw error;
    }
  }
  async function confirmRevision(b,expected) {
    // Recheck after slow filesystem work. The other device may have published
    // a new version or changed its request while this copy was being staged.
    check(!closing && !paused,'工作站正在关闭或更新，已停止同步');
    await read(b);
    check(!closing && !paused && b.config.last.tip===expected,'交接版本已变化，请刷新后重新确认');
  }
  async function publish(b,fields,files=false) {
    check(!closing,'工作站正在关闭');
    const c=b.config,old=record(b);
    if(old) assertControl(old);
    const data={projectId:c.projectId,repo:c.repo,repositoryId:c.repositoryId,
      ...old,...fields,...(files?c.candidate.metadata:{}),schema:HANDOFF_SCHEMA,seq:(old?.seq||0)+1};
    if(data.owner?.id===deviceId) Object.assign(data,{owner:who(b),activity:activity(b),lastSeen:now(),allowRemote:c.allowRemote});
    try {
      const next=await b.git.publish(key(b),c.last,data,files);
      remember(b,next);
    } catch(error) {
      // A dropped response is ambiguous. Only a fresh signed read can thaw it.
      b.verified=false;
      b.online=false;
      throw error;
    }
  }
  async function save(b,release=false) {
    const c=b.config,d=record(b),base=c.last?.tip;
    if(d) assertControl(d);
    check(!d || (owner(b) && b.verified),'本机没有使用权');
    check(!activity(b).running,'请等待当前执行结束，或选择保存并交接');
    check(!activity(b).unsafe && !c.unsafe,'存在未确认退出或回滚异常的任务，请在本机检查后再交接');
    b.locked=true;
    try {
      await scratch(async dir=>{
        const {digest,metadata}=await exportProject(store,c.projectId,dir);
        if(d) await confirmRevision(b,base);
        const snapshot=await b.git.stage(dir,d?.snapshot,digest);
        check(!closing,'工作站正在关闭');
        check(await localFingerprint(store,c.projectId)===digest,'生成快照时项目已被修改，请停止外部编辑后重试');
        // Do not consider unacknowledged edits saved. If the push response is
        // lost, the next authenticated read confirms this exact snapshot.
        c.candidate={digest,version:(d?.version||0)+1,metadata};
        persist();
        await publish(b,{name:store.get('projects',c.projectId).name,version:(d?.version||0)+1,snapshot,
          owner:release?null:who(b),lease:d?.lease||randomUUID(),releasedFor:release?d.request?.id:null,
          activity:activity(b),request:null,updatedAt:now(),lastSeen:now()},true);
      });
    } finally {
      b.locked=false;
      if(!locked(b)) studio.wakeProject(c.projectId);
    }
  }
  async function take(b,autoResume,recover=false) {
    const c=b.config,d=record(b),base=c.last?.tip;
    assertControl(d);
    check(recover?canRecover(b):!d.owner,'使用权状态已变化，请刷新后重试');
    check(!activity(b).running,'本机仍有任务运行，暂时不能接管');
    b.locked=true;
    try {
      await scratch(async dir=>{
        await b.git.materialize(dir,d.snapshot);
        check(!closing,'工作站正在关闭');
        // Install under the frozen gate. Two simultaneous candidates can stage
        // the same snapshot, but only the winner of the control push can run it.
        const result=await importProject(store,c.projectId,dir,d.snapshot.digest,async()=>{
          await confirmRevision(b,base);
          if(store.get('projects',c.projectId)) {
            check(c.localDigest && await localFingerprint(store,c.projectId,c.localMetadata??null)===c.localDigest,
              '本机项目有未上传的修改，已阻止覆盖。请另存本地修改并恢复至上次同步状态');
          }
          check(!closing && !paused,'工作站正在关闭或更新，已停止接管');
        });
        c.backupDir=result.backupDir;
        c.localMetadata=syncMetadata();
        c.localDigest=await localFingerprint(store,c.projectId,c.localMetadata);
        c.holdQueue=!autoResume;
        c.autoTake=false;
        c.pendingId=null;
        persist();
        await publish(b,{owner:who(b),lease:randomUUID(),request:null,releasedFor:null});
      });
    } finally {
      b.locked=false;
      if(!locked(b)) studio.wakeProject(c.projectId);
    }
  }
  function validRequest(d) {
    const r=d.request;
    return r && r.lease===d.lease && r.ownerId===d.owner.id && (r.accepted || age(r.expiresAt)<0);
  }
  async function drain(b) {
    const c=b.config,d=record(b),r=d.request;
    assertControl(d);
    if(!validRequest(d) || (!r.accepted && r.from!==deviceId && !c.allowRemote)) {
      await publish(b,{request:null});
      return;
    }
    if(r.mode==='queue' && c.queue?.id!==r.id) {
      c.queue={id:r.id,ids:store.queuedRuns().filter(run=>run.projectId===c.projectId).map(run=>run.id)};
      b.members=null;
      persist();
    }
    if(!r.accepted) await publish(b,{request:{...r,accepted:true}});
    if(r.mode==='queue') studio.wakeProject(c.projectId);
    if(r.mode==='stop') studio.stopProject(c.projectId);
    const a=activity(b);
    if(a.unsafe || c.unsafe) {
      c.unsafe=true;
      persist();
      throw Error('未能确认任务退出或回滚完整，已阻止交接。请在来源设备核对文件');
    }
    if(!a.running && !(r.mode==='queue' && studio.hasDrainQueue(c.projectId))) return save(b,true);
    if(JSON.stringify(record(b).activity)!==JSON.stringify(a) || age(record(b).lastSeen)>2*minute) await publish(b,{});
  }
  async function tick(b) {
    const c=b.config,d=record(b);
    if(!d.owner) {
      if(c.autoTake && c.pendingId && c.pendingId===d.releasedFor) return take(b,c.autoResume);
      return;
    }
    if(!owner(b) || c.unsafe) return;
    if(d.request) return drain(b);
    const a=activity(b);
    if(c.autoSave && !a.running && age(d.updatedAt)>c.autoSave*minute) return save(b);
    if(age(d.lastSeen)>2*minute || JSON.stringify(a)!==JSON.stringify(d.activity) || d.allowRemote!==c.allowRemote)
      await publish(b,{});
  }
  async function connect(data,bind) {
    const repo=repositoryName(data.repo);
    const name=typeof data.deviceName==='string'?data.deviceName.trim():'';
    check(name && name.length<=40,'请填写本机名称（最多 40 字）');
    check(!connecting.has(repo) && ![...bindings.values()].some(b=>b.config.repo===repo),'此仓库已经接入或正在连接');
    const secret=bind ? randomBytes(32).toString('base64url') : data.pairingKey;
    check(typeof secret==='string' && /^[a-zA-Z0-9_-]{43}$/.test(secret),'请填写完整的配对密钥');
    if(bind) check(typeof data.projectId==='string' && store.get('projects',data.projectId),'请选择已有本机项目');
    connecting.add(repo);
    try {
      const git=createGitTransport(root,repo,settings);
      const repositoryId=await git.open();
      if(bind) await git.checkEmpty();
      const last=bind?null:await git.read(secret);
      const projectId=bind?data.projectId:last.data.projectId;
      check(!last || last.data.repositoryId===repositoryId,'仓库标识与配对记录不一致');
      check(!bindings.has(projectId),'项目已经绑定');
      check(bind || !store.get('projects',projectId),'本机已有同编号的项目，不能直接覆盖');
      check(!closing,'工作站正在关闭');
      const config={projectId,repo,deviceName:name,repositoryId,secret:protectSecret(secret),last,...options(data)};
      const b=make(config,git);
      b.key=secret;
      if(bind) check(!activity(b).running,'请等待项目空闲后再进行首次绑定');
      b.busy=true;
      bindings.set(projectId,b);
      try {
        if(bind) await save(b);
        else remember(b,last);
        persist();
      } catch(error) {
        // If an initial push lost its acknowledgement, keep the pairing key
        // whenever we can confirm that the signed version reached the remote.
        if(bind && !config.last) {
          try {await read(b);} catch {}
        }
        if(!config.last) {
          // After a transport timeout, losing the only pairing key could
          // orphan a successfully pushed project. Keep it until we can tell.
          let empty=!config.candidate;
          if(!empty) try {await git.checkEmpty();empty=true;} catch {}
          if(empty) {
            bindings.delete(projectId);
            studio.wakeProject(projectId);
          } else b.error=describe(error);
          persist();
        }
        if(!config.last || !bind) throw error;
        persist();
      } finally {b.busy=false;}
      return {ok:true,projectId,...(bind?{pairingKey:secret}:{})};
    } finally {connecting.delete(repo);}
  }
  async function request(b,data,local) {
    const d=record(b),c=b.config,r=d.request;
    check(d.owner && local===owner(b),'项目使用设备已变化，请刷新后重新操作');
    check(local || d.allowRemote,'使用设备未允许远程交接');
    check(['wait','queue','stop'].includes(data.mode),'请选择等待完成或立即停止');
    if(r) check((local || r.from===deviceId) && r.mode!=='stop' && data.mode==='stop','已经有交接申请正在处理');
    const req={...syncMetadata(),id:r?.id||randomUUID(),from:r?.from||deviceId,deviceName:r?.deviceName||c.deviceName,
      ownerId:d.owner.id,lease:d.lease,mode:data.mode,accepted:local,expiresAt:new Date(Date.now()+30*minute).toISOString()};
    if(!local) {
      c.autoTake=data.autoTake!==false;
      c.autoResume=data.autoResume===true;
      c.pendingId=req.id;
      persist();
    }
    await publish(b,{request:req});
    if(local) await drain(b);
  }
  async function command(b,op,data) {
    const c=b.config;
    if(op==='showKey') return {pairingKey:key(b)};
    if(op==='refresh' && !c.last && c.candidate) {
      await b.git.open(c.repositoryId,true);
      let empty=false;
      try {await b.git.checkEmpty();empty=true;} catch {}
      if(empty) {
        // No control record exists after a failed first upload; the local
        // project was never handed off. Let the user retry binding it.
        bindings.delete(c.projectId);
        persist();
        studio.wakeProject(c.projectId);
        throw Error('首次上传未完成，项目仍保留在本机。请重新绑定空仓库');
      }
    }
    await read(b);
    const d=record(b);
    for(const [k,v] of [['expectedOwnerId',d.owner?.id||''],['expectedRequestId',d.request?.id||''],['expectedLease',d.lease]])
      check(data[k]===undefined || data[k]===v,'使用设备或交接申请已变化，请重新确认');
    switch(op) {
      case 'options':
        Object.assign(c,options(data));
        persist();
        return tick(b);
      case 'refresh': return tick(b);
      case 'save':
        check(!d.request,'项目已经进入交接流程');
        return save(b);
      case 'request': case 'release': return request(b,data,op==='release');
      case 'cancel':
        check(d.request && (owner(b)||d.request.from===deviceId),'没有可撤销的交接申请');
        check(d.request.mode!=='stop' || !d.request.accepted ||
          (owner(b) && b.error && !activity(b).running && !c.unsafe),'任务已经开始停止，无法撤销');
        await publish(b,{request:null});
        c.autoTake=false;
        c.pendingId=null;
        persist();
        return;
      case 'resolve':
        check(owner(b) && c.unsafe && !activity(b).running && data.confirmed===true,'请在来源设备确认没有任务仍在写入工程');
        await publish(b,{request:null});
        c.unsafe=false;
        c.holdQueue=true;
        persist();
        studio.wakeProject(c.projectId);
        return;
      case 'take': case 'recover':
        return take(b,op==='take' && data.autoResume===true,op==='recover');
      case 'resume':
        check(!locked(b) && c.holdQueue,'本机不可恢复该项目的排队任务');
        c.holdQueue=false;
        persist();
        studio.wakeProject(c.projectId);
        return;
      default: throw Error('不支持的同步操作');
    }
  }
  function track(promise) {
    active.add(promise);
    promise.then(()=>active.delete(promise),()=>active.delete(promise));
    return promise;
  }
  async function execute(b,op,data,background=false) {
    if(b.checking && !background) await b.checking;
    check(!closing,'工作站正在关闭');
    check(!paused,'工作站正在更新，暂时不能同步');
    check(!b.busy,'正在处理同步，请稍后再试');
    b.busy=!background;
    try {
      const result=await command(b,op,data);
      if(op!=='showKey') b.error='';
      return {ok:true,projectId:b.config.projectId,...result};
    } catch(error) {
      if(error.code==='INCOMPATIBLE_VERSION') {
        b.versions=error.compatibility;
        b.verified=false;
      }
      if(background || !b.online || record(b)?.request || b.locked) b.error=describe(error);
      if(!background) throw error;
    } finally {b.busy=false;}
  }
  async function action(data) {
    try {
      check(!closing,'工作站正在关闭');
      check(!paused,'工作站正在更新，暂时不能同步');
      const op=data.action.slice('sync.'.length);
      if(op==='join' || op==='bind') return await track(connect(data,op==='bind'));
      const b=bindings.get(data.projectId);
      check(b,'尚未接入此同步项目');
      return await track(execute(b,op,data));
    } catch(error) {
      if(error.code==='INCOMPATIBLE_VERSION') throw Object.assign(error,{status:409});
      throw Object.assign(Error(describe(error)),{status:409});
    }
  }
  function poll() {
    if(closing || paused) return;
    for(const b of bindings.values()) {
      if(b.busy || b.checking) continue;
      b.checking=track(execute(b,'refresh',{},true).finally(()=>{b.checking=null;}));
    }
  }
  function start(instance) {
    studio=instance;
    if(pollMs>0) {
      timer=setInterval(poll,pollMs);
      timer.unref();
      poll();
    }
  }
  function canUpdate() {
    if(closing || active.size || connecting.size) return false;
    for(const b of bindings.values()) {
      // An incompatible record freezes dispatch and may prevent cancellation
      // of a cached request. Updating the application must still be possible.
      if(b.busy || b.checking || b.locked || (record(b)?.request && !b.versions.incompatible)) return false;
    }
    return true;
  }
  function pauseUpdates(value) {
    if(paused===value) return;
    paused=value;
    if(!paused && studio && !closing) {
      for(const p of store.rows('projects')) {
        if(!gate(p.id) && !studio.syncActivity(p.id).unsafe) studio.wakeProject(p.id);
      }
    }
  }
  async function close() {
    closing=true;
    clearInterval(timer);
    await Promise.allSettled([...active]);
  }
  const usesRepo=repo=>connecting.has(repo) || [...bindings.values()].some(b=>b.config.repo===repo);
  return {start,gate,action,state,close,canUpdate,pauseUpdates,usesRepo};
}


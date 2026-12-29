import {createHash} from 'node:crypto';
import {exclusive,textFile,reverseLines} from './versions.mjs';

const digest=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const canSeparate=name=>textFile(name) && !exclusive(name) && !/\.(?:json|xml|ya?ml|csv)$/i.test(name);
const fileKey=a=>(a.shared?'':a.workerId)+':'+a.name.toLowerCase();

// Immutable publication snapshots remain the evidence of what a worker
// actually delivered. After removing an earlier edit, only the effective
// before/after of each surviving edit changes. Keep those local versions
// separately and bind each transition to the original publication proof.
function effectiveVersions(run) {
  const versions=new Map();
  let previous=run.undoProof;
  for(const {removed,edits,proof} of run.undoRebases||[]) {
    if(proof!==digest([previous,removed,edits])) throw new Error('撤销记录不完整');
    for(const edit of edits) versions.set(edit.id,edit);
    previous=proof;
  }
  return {versions,previous};
}

export function planHistory({group,projectId,history,readRun,readSnapshot,workProof,allowedName,versionable,
  checkedBlob,mergeText,unavailable}) {
  const blocked=new Set(),changes=new Map(),all=new Map(),cache=new Map();
  const removed=[...group.keys()],stamp=createHash('sha256');
  // Publication order is the artifact row order, even when jobs were
  // dispatched concurrently or share an end timestamp.
  for(const row of history) {
    const a=JSON.parse(row.data);
    if(!allowedName(a.name)) throw unavailable();
    if(!all.has(a.runId)) all.set(a.runId,[]);
    all.get(a.runId).push(a);
    if(a.applied===false) continue;
    const id=fileKey(a),owner=group.get(a.runId);
    let item=changes.get(id);
    if(!owner && !item) continue;
    if(!item) {
      item={name:a.name,order:-1,steps:[],preserved:new Set()};
      changes.set(id,item);
    }
    if(owner) {
      if(item.order>=owner.order || !versionable(a.name)) blocked.add(item.name);
      item.run=owner.run;
      item.order=owner.order;
    }
    item.steps.push(a);
  }

  // Verify each complete delivery once. A missing proof for a subsequent
  // write is a conflict, never permission to omit it from the history.
  function read(id) {
    if(cache.has(id)) return cache.get(id);
    const run=group.get(id)?.run||readRun(id);
    if(!run || run.projectId!==projectId) throw unavailable();
    if(run.undone || run.kind==='import') {cache.set(id,null);return null;}
    const snap=readSnapshot(id),artifacts=all.get(id)||[];
    if(!snap?.manifest || run.status!=='completed' || !run.undoProof || !run.undoable ||
       run.projectChat || run.sandboxId || run.exploration || run.readWorkspace ||
       run.unconfirmed || run.recoveryError || (run.isolated && !run.shared)) throw unavailable();
    const baseline=new Map(Object.entries(JSON.parse(snap.baseline))),current=JSON.parse(snap.manifest);
    if(workProof(run,artifacts,baseline,current)!==run.undoProof) throw unavailable();
    const omitted=new Set(JSON.parse(snap.runtimeDirs));
    const {versions,previous}=effectiveVersions(run);
    const files=new Map();
    for(const a of artifacts) {
      if(a.workerId!==run.workerId || a.shared!==!!run.shared) throw unavailable();
      if(a.applied===false) continue;
      const original=baseline.get(a.name),published=Object.hasOwn(current,a.name)?current[a.name]:undefined;
      const edit=versions.get(a.id);
      if(edit && (!original || !published || !edit.before || !edit.after || !canSeparate(a.name))) throw unavailable();
      const before=edit?.before||original,after=edit?.after||published;
      files.set(a.id,{before,after,original,published,omitted:omitted.has(a.name)});
    }
    const data={run,files,previous,edits:[]};
    cache.set(id,data);
    return data;
  }
  for(const id of removed) {
    try { if(!read(id)) throw unavailable(); }
    catch { throw unavailable(); }
  }

  // Replay each surviving delta, in order, onto a copy with the selected
  // changes omitted. Checking every transition catches intervening writes
  // even if a later edit put the original bytes back.
  const generated=new Map();
  for(const item of changes.values()) {
    const {name,steps}=item;
    let prior,desired,started=false;
    try {
      const active=[];
      for(const a of steps) {
        const data=read(a.runId);
        if(!data) continue;
        if(name!==a.name) throw unavailable();
        const {before,after,original,published,omitted}=data.files.get(a.id);
        if(omitted || before?.hash===after?.hash || (started && prior?.hash!==before?.hash)) throw unavailable();
        for(const f of new Set([original,published,before,after])) if(f) checkedBlob(f);
        if(!started) desired=before;
        started=true;
        prior=after;
        active.push({a,data,before,after});
        stamp.update(JSON.stringify([a.id,data.previous,before?.hash,after?.hash]));
      }
      const multiple=active.some(v=>!group.has(v.a.runId));
      if(multiple && (!canSeparate(name) || active.some(v=>!v.before||!v.after))) throw unavailable();
      for(const {a,data,before,after} of active) {
        if(group.has(a.runId)) continue;
        item.preserved.add(a.workerId);
        if(desired.hash===before.hash) {
          desired=after;
          continue;
        }
        const base=mergeText(before),head=mergeText(after),target=generated.get(desired.hash)??mergeText(desired);
        if(base===undefined || head===undefined || target===undefined || head===target) throw unavailable();
        const text=reverseLines(base,head,target);
        if(typeof text!=='string' || text===target || text===head) throw unavailable();
        const next={hash:createHash('sha256').update(text).digest('hex'),size:Buffer.byteLength(text)};
        generated.set(next.hash,text);
        data.edits.push({id:a.id,before:desired,after:next});
        desired=next;
      }
      item.before=desired;
      item.after=prior;
    } catch {
      blocked.add(name);
    }
  }
  const version=stamp.digest('hex');
  function persist(textBlob,patchRun) {
    for(const [hash,text] of generated) if(textBlob(text).hash!==hash) throw unavailable();
    for(const data of cache.values()) {
      if(!data?.edits.length) continue;
      const {run,previous,edits}=data;
      const proof=digest([previous,removed,edits]);
      patchRun(run.id,{undoRebases:[...(run.undoRebases||[]),{removed,edits,proof}]});
    }
  }
  return {changes,blocked,version,persist};
}

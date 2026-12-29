import {matchWork} from './work-match.mjs';
import {report} from './topic-outcomes.mjs';

// Read the visible ledger rather than maintaining a second mutable index.
// Splits, withdrawals, cancelled turns and context resets then keep a single
// source of truth. Native identifiers are resolved separately at dispatch.
export function workItems(store,m,workerId,history) {
  const items=new Map();
  for(const outcome of m.outcomes||[]) {
    const member=outcome.workers.find(w=>w.workerId===workerId);
    if(!member) continue;
    const id=member.workId||outcome.id;
    items.set(id,{id,title:outcome.title,summary:member.summary,files:member.files,
      entryId:member.entryId,roomId:outcome.roomId,anchorId:outcome.anchorId,
      createdAt:outcome.createdAt,shared:outcome.shared,outcome});
  }
  for(const e of history) {
    if(!e.workId || e.undone || e.workerId!==workerId || e.role!=='worker') continue;
    const prior=items.get(e.workId);
    if(prior && prior.createdAt>e.createdAt) continue;
    const run=store.get('runs',e.runId);
    if(!run?.topicRun || run.undone || run.status!=='completed' || run.projectChat || run.scope!=='topic' ||
       run.roomId!==m.id || run.projectId!==m.projectId || run.workerId!==workerId || run.workId!==e.workId) continue;
    const files=new Set(prior?.files);
    for(const id of e.artifactIds) {
      const a=store.get('artifacts',id);
      if(!a || a.workerId!==workerId || a.runId!==e.runId || a.preview || a.name==='meeting-'+e.runId+'.md') continue;
      files.delete(a.name);
      if(!a.deleted) files.add(a.name);
    }
    const note=report(e.text);
    items.set(e.workId,{id:e.workId,title:run.workTitle,summary:note.summary||prior?.summary||'',
      files:[...files].slice(-32),entryId:e.id,roomId:m.id,anchorId:e.id,createdAt:e.createdAt,
      shared:note.shared.join('\n').slice(0,1600)||prior?.shared||'',outcome:prior?.outcome,
      revised:!!run.workEntryId});
  }
  return [...items.values()].sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
}

export function chooseWork(store,m,w,history,text,artifactIds,clarification,collaboration=false,explicitOnly=false) {
  const candidates=workItems(store,m,w.id,history);
  const latest=candidates.at(-1);
  const references=artifactIds.map(id=>store.get('artifacts',id)?.name).filter(Boolean);
  // A terse "done" on the latest edit must not erase the original subject.
  // Use the accepted description to match names, not as a new instruction.
  const subjects=candidates.map(c=>{
    const original=c.outcome?.workers.find(v=>v.workerId===w.id)?.summary;
    return original && original!==c.summary?{...c,summary:original+'\n'+c.summary}:c;
  });
  const result=matchWork({text,candidates:subjects,references,clarification,collaboration,explicitOnly,focusedId:latest?.revised?latest.id:''});
  const item=candidates.find(c=>c.id===result.id);
  if(result.kind==='ambiguous') return {clarification:{question:result.question,workerId:w.id}};
  return {kind:result.kind,item,objectName:result.objectName,hasWork:candidates.length>0};
}

export function workPoint(store,m,w,item) {
  if(w.engine!=='codex' || !item) return;
  const room=item.roomId===m.id?m:store.get('meetings',item.roomId);
  if(!room || room.projectId!==m.projectId || (room!==m &&
     (room.mode!=='collaboration' || room.sourceTopicId!==m.id || item.outcome?.roomId!==room.id))) return;
  const e=room.entries.find(e=>e.id===item.entryId),n=e?.nativeTurn;
  if(n?.engine!=='codex' || !n.turnId || !n.threadId || e.workerId!==w.id || e.role!=='worker' ||
     e.superseded || e.undone || e.verdict || (room===m && e.workId!==item.id)) return;
  const r=store.get('runs',e.runId);
  if(!r || r.roomId!==room.id || r.projectId!==m.projectId || r.workerId!==w.id || r.engine!=='codex' ||
     r.codexThreadId!==n.threadId || r.roomRole!=='worker' || !['room-work','art'].includes(r.kind) ||
     r.projectChat || r.status!=='completed' || r.superseded || r.undone || r.visualReview) return;
  return {threadId:n.threadId,turnId:n.turnId};
}

export function workBrief(item) {
  return ['此前工作：'+item.title,item.summary?'本人交付：'+item.summary:'',
    item.files.length?'本人涉及文件：'+item.files.join('、').slice(0,1000):'',
    item.shared?'共同约定：\n'+item.shared:''].filter(Boolean).join('\n').slice(0,6000);
}

export function workTarget(choice,text) {
  const item=choice?.item;
  const name=choice?.objectName || item?.files.find(f=>text.includes(f)) ||
    (item?.files.length===1?item.files[0]:item?.title) || text.split(/[。！；\n]/u,1)[0];
  return name?.trim().slice(0,150)||'';
}

// Consecutive names share a clause. Repeated mentions add to that person's
// instructions. Keep the complete, unmodified message for the coordinator.
export function assignmentsFor(text,mentions) {
  const labels=[...mentions].sort((a,b)=>b.label.length-a.label.length);
  const chunks=new Map(),pending=new Set();
  let first='',start=0;
  function flush(end) {
    const part=text.slice(start,end).replace(/^[\s、，,。;；：:和与]+|[\s、，,。;；：:]+$/g,'');
    if(!part) return;
    if(!pending.size) first=part;
    for(const id of pending) chunks.set(id,[chunks.get(id),part].filter(Boolean).join('。'));
    pending.clear();
  }
  for(let i=0;i<text.length;i++) {
    if(!'@＠'.includes(text[i])) continue;
    const who=labels.find(v=>text.startsWith(v.label,i+1));
    if(!who) continue;
    flush(i);
    pending.add(who.workerId);
    i+=who.label.length;
    start=i+1;
  }
  flush(text.length);
  return id=>[first,chunks.get(id)].filter(Boolean).join('。')||text;
}

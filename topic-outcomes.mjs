import {randomUUID} from 'node:crypto';

// Only use final replies and the workstation's actual file inventory. In
// particular, never read an execution transcript, tool output or file body.
const clip=(s,n)=>s.length>n?s.slice(0,n-1)+'…':s;
const agreement=/^(?:共同约定|跨(?:岗位|成员)约定|协作约定|约定|接口(?:变化|变更|约定|契约)?|契约|对接(?:约定)?|依赖|交接要点)\s*[:：]\s*\S/i;
const decision=/^(?:方案|决策|原因|理由|取舍|实现|关键决策|实现决策|设计决策)\s*[:：]/;

export function report(text) {
  // Keep short, labelled decisions even when the introduction runs long.
  const lines=text.replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g,'\n').split(/\r?\n/)
    .map(s=>s.trim().replace(/^[-*•#>\s]+/,'').replaceAll('**','').trim())
    .filter(s=>s && !/^(?:终端日志|调试过程|失败尝试|运行日志|命令输出|日志|调试)\s*[:：]|^(?:PS [A-Z]:\\|\$ |at \S+ \(|\[?(?:DEBUG|TRACE|INFO|ERROR)\b)/i.test(s));
  const shared=lines.filter(s=>agreement.test(s));
  const rest=lines.filter(s=>!agreement.test(s));
  const important=rest.filter(s=>decision.test(s));
  const body=rest.join('\n');
  const summary=body.length>1600 && important.length ?
    [...important,...rest.filter(s=>!decision.test(s))].join('\n'):body;
  return {summary:clip(summary,1600),shared};
}

export function acceptedOutcome(store,topic,room) {
  const members=new Map(),files=new Map();
  for(const e of room.entries) {
    if(e.role!=='worker' || e.superseded || e.informational || e.adjustment) continue;
    const r=store.get('runs',e.runId);
    if(!r || r.roomId!==room.id || r.projectId!==topic.projectId || r.status!=='completed' ||
       r.superseded || r.workerId!==e.workerId || r.roomRole!=='worker') continue;
    // A later review must not replace an implementer's execution checkpoint.
    const previous=members.get(e.workerId);
    if(r.kind==='room-review' && (e.verdict!=='pass' || (previous && !previous.verdict))) continue;
    members.set(e.workerId,e);
    if(!files.has(e.workerId)) files.set(e.workerId,new Set());
    const names=files.get(e.workerId);
    for(const id of e.artifactIds||[]) {
      const a=store.get('artifacts',id);
      if(!a || a.runId!==r.id || a.workerId!==r.workerId || a.projectId!==room.projectId ||
         a.deleted || a.preview || a.name==='meeting-'+r.id+'.md' ||
         /^(?:[A-Za-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(a.name)) continue;
      names.delete(a.name);
      names.add(a.name);
    }
    for(const name of e.deletedNames||[]) names.delete(name);
  }
  // When an accepted task is reopened for one person there may be no
  // coordinator reply in the new delivery. Don't claim an old plan is final.
  const latest=room.entries.findLast(e=>!e.superseded && !e.adjustment && ['worker','coordinator'].includes(e.role));
  const overall=report(latest?.role==='coordinator'?latest.text:'');
  const shared=new Set(overall.shared);
  const workers=Array.from(members,([workerId,e])=>{
    const note=report(e.text);
    for(const s of note.shared) shared.add(s);
    const workId=room.continueWorkers?.find(w=>w.workerId===workerId)?.workId;
    return {workerId,entryId:e.id,summary:note.summary,files:[...files.get(workerId)].slice(-32),
      ...(workId?{workId}:{})};
  });
  return {id:randomUUID(),roomId:room.id,title:room.title,createdAt:room.entries.at(-1).createdAt,
    anchorId:topic.entries.at(-1)?.id||'',summary:overall.summary||'已验收「'+room.title+'」的本次交付。',
    shared:clip([...shared].join('\n'),1600),workers};
}

export function outcomeText(o,workerId,lead=false) {
  const own=o.workers.find(w=>w.workerId===workerId);
  if(!own && !lead) return '';
  return ['已验收 · '+o.title,lead?'整体结论：'+o.summary:'',
    own?.summary?'本人交付：'+own.summary:'',
    own?.files.length?'本人涉及文件：'+clip(own.files.join('、'),1000):'',
    o.shared?'共同约定：\n'+o.shared.replace(/^共同约定\s*[:：]\s*/gm,''):''].filter(Boolean).join('\n');
}

// Bound each rebuild independently of project age. Freeze the selected
// versions when sending, so concurrent acceptance cannot change a round.
export function selectOutcomes(topic,workerId) {
  const ids=[];
  let budget=6000;
  for(let i=(topic.outcomes?.length||0)-1;i>=0 && ids.length<4;i--) {
    const o=topic.outcomes[i],text=outcomeText(o,workerId,workerId===topic.leadId);
    if(!text) continue;
    if(text.length>budget && ids.length) break;
    budget-=text.length+2;
    ids.unshift(o.id);
  }
  return ids;
}

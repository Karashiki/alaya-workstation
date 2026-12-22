import { passiveText } from './prompt-text.mjs';

// Only IDs already authorized by visibleFiles may participate. Number each
// author's nonempty deliveries before filtering by keyword, directory or type.
export function* visibleBatches(room,visible) {
  const byId=new Map(visible.map(a=>[a.id,a]));
  const entries=room.entries || [],counts=new Map();
  for(let i=entries.length-1;i>=0;i--) {
    const e=entries[i],workerId=e.workerId;
    if(e.role!=='worker' || !workerId || e.superseded || e.informational || !e.artifactIds?.length) continue;
    const files=[];
    for(const id of new Set(e.artifactIds)) {
      const a=byId.get(id);
      if(!a || a.deleted || a.projectId!==room.projectId || a.taskId!==room.taskId || a.workerId!==workerId) continue;
      if(e.runId && a.runId && e.runId!==a.runId) continue;
      files.push(a);
    }
    if(!files.length) continue;
    const batch=(counts.get(workerId) || 0)+1;
    counts.set(workerId,batch);
    yield {workerId,batch,files};
  }
}

// Keep navigation small even when earlier waves contain thousands of files.
// The bounds here only affect the preview. Older batches remain searchable.
export function batchIndex(room,visible) {
  const index=new Map();
  for(const {workerId,batch,files} of visibleBatches(room,visible)) {
    if(batch>3 || (!index.has(workerId) && index.size>=8)) continue;
    if(!index.has(workerId)) index.set(workerId,[]);
    const counts=new Map();
    for(const file of files) {
      const ext=file.name.match(/\.([a-z0-9_-]{1,12})$/i)?.[1].toLowerCase();
      if(ext) counts.set(ext,(counts.get(ext) || 0)+1);
    }
    const types=[...counts].sort((a,b)=>b[1]-a[1]).slice(0,3).map(([ext])=>ext);
    index.get(workerId).push([batch,files.length,types.join(',')]);
  }
  return Object.fromEntries(index);
}

function invalid() { throw new Error('目录检索条件无效'); }

// Only reserved leading tokens are filters. Other strings, including internal
// spaces and literal regex characters, keep the original substring semantics.
export function parseLookupQuery(query) {
  if(typeof query!=='string' || query.length>256) invalid();
  let rest=passiveText(query.trim()).toLowerCase();
  const options={};
  while(true) {
    const prefix=/^@(batch|dir|kind|ext)=/.exec(rest);
    if(!prefix) break;
    const key=prefix[1];
    const match=/^(?:"([^"]+)"|([^\s"]+))(?=\s|$)/.exec(rest.slice(prefix[0].length));
    if(!match || Object.hasOwn(options,key)) invalid();
    let value=match[1] ?? match[2];
    if(key==='batch') {
      if(!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) invalid();
      value=Number(value);
    } else if(key==='dir') {
      value=value.replaceAll('\\','/').replace(/^\/|\/$/g,'');
      if(value.split('/').some(s=>!s.trim() || s==='.' || s==='..')) invalid();
    } else if(key==='ext') {
      value=value.replace(/^\./,'');
      if(!/^[^./\\\s]+(?:\.[^./\\\s]+)*$/.test(value)) invalid();
    } else if(!/^[\w-]+$/.test(value)) invalid();
    options[key]=value;
    rest=rest.slice(prefix[0].length+match[0].length).trimStart();
  }
  return {...options,needle:rest};
}

export function lookupPage(room,visible,request) {
  const {group,offset}=request;
  if(typeof group!=='string' || !/^[\w-]{0,100}$/.test(group) || !Number.isSafeInteger(offset) || offset<0) invalid();
  const {batch,dir,kind,ext,needle}=parseLookupQuery(request.query);
  const selected=batch?new Set():null;
  if(selected) {
    for(const b of visibleBatches(room,visible)) {
      if(b.batch!==batch || (group && b.workerId!==group)) continue;
      for(const a of b.files) selected.add(a.id);
      if(group) break;
    }
  }
  const files=[];
  let total=0,chars=2,full=false;
  for(let i=visible.length-1;i>=0;i--) {
    const a=visible[i],owner=a.taskId===room.taskId?a.workerId:'external';
    if((group && owner!==group) || (selected && !selected.has(a.id))) continue;
    if(kind && kind!==a.kind.toLowerCase()) continue;
    const name=passiveText(a.name),lower=name.toLowerCase();
    if(ext && !lower.endsWith('.'+ext)) continue;
    if(dir) {
      const path=lower.replaceAll('\\','/');
      if(!('/'+path.slice(0,path.lastIndexOf('/')+1)).includes('/'+dir+'/')) continue;
    }
    if(needle && !lower.includes(needle) && !a.id.toLowerCase().includes(needle) && !a.kind.toLowerCase().includes(needle)) continue;
    total++;
    if(total<=offset || full || files.length>=24) continue;
    const row=[owner,a.id,name,a.kind];
    // One very long label must not stall pagination. Preserve the exact ID.
    if(!files.length && JSON.stringify(row).length>7998)
      row[2]=name.slice(0,300)+'…（路径节选）…'+name.slice(-300);
    const cost=JSON.stringify(row).length+(files.length?1:0);
    if(chars+cost>8000) {full=true;continue;}
    files.push(row);
    chars+=cost;
  }
  const next=offset+files.length;
  return {request:{group,query:passiveText(request.query.trim()),offset},total,next:next<total?next:null,files};
}

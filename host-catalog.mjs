import { passiveText } from './prompt-text.mjs';
import { visibleBatches } from './host-lookup.mjs';

const label='\n\n近期版本候选（不代表审核通过，仍须核对版本与交接范围）：';

// A reviewer may list several base names once and give their common suffixes
// separately. Require both parts in the same finding. Only rank real rows.
function inFinding(path,findings) {
  if(!findings.length) return false;
  const name=path.slice(path.lastIndexOf('/')+1).toLowerCase();
  const stem=name.slice(0,name.lastIndexOf('.'));
  const split=Math.max(stem.lastIndexOf('_'),stem.lastIndexOf('-'),stem.lastIndexOf('.'));
  return findings.some(text=>text.includes(name) || (split>=3 && name.includes('.') &&
    text.includes(name.slice(0,split)) && text.includes(name.slice(split))));
}

function priority(path,mentions) {
  const lower=path.toLowerCase(),name=lower.slice(lower.lastIndexOf('/')+1);
  if(mentions.includes(name)) return 1;
  if(/\.(zip|md|sha256|patch|html)$/.test(name)) return 2;
  if(/\.(cs|shader|js|cmd|ps1|unity)$/.test(name)) return 3;
  if(/\.(txt|csv|json|log)$/.test(name) || /(?:^|\/)(previews?|预览)\//.test(lower)) return 4;
  return 5;
}

// The caller has already applied the meeting's file permissions to groups and
// visible. History ranks those records only. An ID from a message cannot add a file.
export function extraHostCatalog(room,groups,listed,budget=8000,visible=Object.values(groups).flat(),pages=[]) {
  if(!Number.isSafeInteger(budget) || budget<=label.length+2) return '';
  const entries=room.entries.filter(e=>!e.informational && !e.superseded);
  const wave=entries.slice(1+entries.findLastIndex(e=>e.role==='coordinator' && !e.adjustment));
  const current=new Set(wave.filter(e=>e.role==='worker').flatMap(e=>e.artifactIds || []));
  const inputs=new Set(entries.flatMap(e=>e.inputIds || []).slice(-32));
  const mentions=entries.slice(-24).map(e=>e.text || '').join('\n').toLowerCase();
  const findings=wave.filter(e=>e.role==='worker' && ['revise','blocked','missing'].includes(e.verdict))
    .map(e=>e.text.toLowerCase());
  const age=new Map();
  for(const {files,batch} of visibleBatches(room,visible)) {
    for(const {id} of files) {
      if((batch<=2 || current.has(id)) && !age.has(id)) age.set(id,batch-1);
    }
  }
  if(!age.size && !inputs.size) return '';

  // Within a priority, prefer the newest version. Compare complete JSON rows
  // against the remaining budget, including the group key, escapes and commas.
  const tiers=Array.from({length:12},()=>[]),batchRows=[];
  for(const [owner,items] of Object.entries(groups)) for(const file of items) {
    const {id,name}=file;
    if(listed.has(id) || (!inputs.has(id) && !age.has(id))) continue;
    const tier=inputs.has(id)?0:inFinding(name,findings)?1:priority(name,mentions)+6*Math.min(age.get(id),1);
    const item={owner,file};
    tiers[tier].push(item);
    if(current.has(id)) batchRows.push(item);
  }

  let selected=Object.create(null),used=label.length+2;
  function append({owner,file:{id,name,kind}}) {
    if(used+name.length>budget) return false;
    const row=[id,passiveText(name),kind];
    const comma=used===label.length+2?0:1;
    const cost=JSON.stringify(row).length+(selected[owner]?1:JSON.stringify(owner).length+3+comma);
    if(used+cost>budget) return false;
    (selected[owner]??=[]).push(row);
    used+=cost;
    return true;
  }

  // First try the complete current wave, including evidence files. If it will
  // not fit, start over in ranked order instead of retaining an arbitrary slice.
  const whole=batchRows.reverse().every(append);
  if(!whole) {
    selected=Object.create(null);
    used=label.length+2;
  }
  for(const tier of tiers) for(const item of tier.reverse()) {
    if(!whole || !current.has(item.file.id)) append(item);
  }
  // Select before deduplicating pages. Otherwise a query can suddenly make
  // an entire wave fit and displace the prior handoffs from the first prompt.
  if(pages.length) {
    const shown=new Set(pages.flatMap(p=>p.files.map(row=>row[1])));
    for(const owner of Object.keys(selected)) {
      selected[owner]=selected[owner].filter(row=>!shown.has(row[0]));
      if(!selected[owner].length) delete selected[owner];
    }
  }
  return Object.keys(selected).length?label+JSON.stringify(selected):'';
}

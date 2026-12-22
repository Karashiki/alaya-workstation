import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const validId=id=>typeof id==='string' && /^[\w-]{1,160}$/.test(id);
const normalize=path=>resolve(path).replace(/^\\\\\?\\/,'').toLowerCase();
const spawn=meta=>meta.source?.subagent?.thread_spawn;
function parentOf(meta) {
  const parent=meta.parent_thread_id,sourceParent=spawn(meta)?.parent_thread_id;
  if(parent && sourceParent && parent!==sourceParent) return null;
  const id=parent??sourceParent;
  return validId(id)?id:null;
}

// Resolve descendants even when their rollout sorts before the parent. A fork
// alone is not evidence of delegation. Do not guess from overlapping times.
function rootOf(meta,threads) {
  const seen=new Set();
  while(meta) {
    if(seen.has(meta.id)) return null;
    seen.add(meta.id);
    const parent=parentOf(meta);
    if(!threads.has(parent)) return parent;
    meta=threads.get(parent);
  }
  return null;
}

function agentName(meta) {
  const path=meta.agent_path ?? spawn(meta)?.agent_path;
  return typeof path==='string' && path.length<=160 && /^\/root(?:\/[\w-]+)+$/.test(path)
    ? path.slice(6) : '子智能体';
}

// Only main turns already attributed by the meeting scanner can own records.
// The same child can be resumed in a different root turn, so assign each
// response, not the entire file, and share the main scanner's response IDs.
export async function collectChildUsage(ctx,{usageOf,aggregate,consistent,modelName}) {
  const {children,eligible,audit,now,seen}=ctx;
  const threads=new Map(children.map(({meta})=>[meta.id,meta]));
  Object.assign(audit,{childThreads:threads.size,matchedChildThreads:0,childTurns:0,childResponses:0,verifiedChildTurns:0});
  const roots=new Map(),groups=new Map(),matched=new Set(),measured=new Set();
  for(const owner of eligible) for(const turn of owner.turns) {
    if(!roots.has(turn.thread)) roots.set(turn.thread,new Map());
    const turns=roots.get(turn.thread);
    turns.set(turn.id,turns.has(turn.id)?null:turn);
  }
  for(const {path,meta} of children) {
    const root=rootOf(meta,threads),turns=roots.get(root);
    if(!turns || (meta.session_id && meta.session_id!==root)) continue;
    const cwd=normalize(meta.cwd),created=Date.parse(meta.timestamp);
    const stream=createReadStream(path,{encoding:'utf8'});
    const lines=createInterface({input:stream,crlfDelay:Infinity});
    let incomplete=false,inherited=0;
    const owners=new Set();
    try {
      for await(const line of lines) {
        if(!line) continue;
        let event;
        try {event=JSON.parse(line);}
        catch {incomplete=true;continue;}
        if(event?.type!=='token_usage_record' || !event.payload) continue;
        const {timestamp,payload:p}=event,time=Date.parse(timestamp);
        if(!Number.isFinite(time) || time>now) continue;
        if(p.thread_id!==meta.id) {inherited++;continue;}
        const turn=turns.get(p.root_turn_id);
        if(!turn || turn.owner.workspace!==cwd || time<turn.owner.start || time<created) continue;
        const {owner}=turn,warnings=owner.run.warnings;
        owners.add(owner);
        if(p.session_id && p.session_id!==root) {
          warnings.push('子线程的主会话标识不一致，已跳过');
          continue;
        }
        const usage=usageOf(p.usage);
        if(!validId(p.turn_id) || !validId(p.response_id) || !usage) {
          warnings.push('子线程用量缺少有效回合、响应 ID 或数值，已跳过');
          continue;
        }
        const prev=seen.get(p.response_id);
        if(prev) {
          audit.duplicates++;
          if(prev.turn!==p.turn_id || !consistent(prev.usage,usage)) warnings.push('重复响应的用量或归属不一致');
          continue;
        }
        seen.set(p.response_id,{turn:p.turn_id,usage});
        if(time>owner.end) warnings.push('子线程有响应晚于工位结束时间');
        const record={timestamp,model:modelName(p.model),childThreadId:meta.id,...usage};
        owner.records.push(record);
        measured.add(turn);
        matched.add(meta.id);
        audit.childResponses++;
        const key=meta.id+':'+turn.id;
        if(!groups.has(key)) groups.set(key,{turn,meta,records:[],turns:new Map()});
        const group=groups.get(key);
        group.records.push(record);
        if(!group.turns.has(p.turn_id)) group.turns.set(p.turn_id,{records:[]});
        const childTurn=group.turns.get(p.turn_id);
        childTurn.records.push(record);
        childTurn.reported=usageOf(p.turn_token_usage);
      }
    } catch {incomplete=true;}
    finally {lines.close();stream.destroy();}
    if(owners.size) audit.inherited+=inherited;
    if(incomplete) for(const owner of owners) owner.run.warnings.push('子线程日志读取不完整，用量可能缺失');
  }
  audit.matchedChildThreads=matched.size;
  for(const {turn,meta,records,turns} of groups.values()) {
    const {run}=turn.owner;
    for(const childTurn of turns.values()) {
      audit.childTurns++;
      if(consistent(aggregate(childTurn.records),childTurn.reported)) audit.verifiedChildTurns++;
      else run.warnings.push('子线程逐笔用量与回合累计不符或缺少累计值');
    }
    (run.children??=[]).push({threadId:meta.id,parentThreadId:parentOf(meta),rootTurnId:turn.id,
      turnIds:[...turns.keys()],name:agentName(meta),model:[...new Set(records.map(r=>r.model).filter(Boolean))].join(' / '),
      responses:records.length,usage:aggregate(records)});
  }
  for(const owner of eligible) for(const turn of owner.turns) {
    if(turn.child && !measured.has(turn)) owner.run.warnings.push('检测到派生代理，未找到可归属的子线程用量');
  }
}

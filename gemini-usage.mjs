import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const conversationId=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const USER_INPUT=14, PLANNER_RESPONSE=15, CHECKPOINT=23;

// The local Antigravity CLI stores protobufs in SQLite. Read only the selected
// scalar/bytes fields and skip unknown wire fields, including fixed-width values.
function fields(bytes,...wanted) {
  if(!(bytes instanceof Uint8Array)) throw new Error('missing protobuf');
  let pos=0;
  const result={};
  function integer() {
    let value=0;
    for(let shift=0;shift<70 && pos<bytes.length;shift+=7) {
      const byte=bytes[pos++];
      value+=(byte&127)*2**shift;
      if(byte<128) return value;
    }
    throw new Error('invalid varint');
  }
  while(pos<bytes.length) {
    const tag=integer(),id=Math.floor(tag/8),type=tag%8;
    if(!id || id>0x1fffffff) throw new Error('invalid tag');
    const keep=wanted.includes(id);
    if(type===0) {
      const value=integer();
      if(keep) {
        if(!Number.isSafeInteger(value)) throw new Error('invalid counter');
        result[id]=value;
      }
    } else {
      const len=type===2?integer():type===1?8:type===5?4:-1;
      if(len<0 || pos+len>bytes.length || (keep && type!==2)) throw new Error('invalid field');
      if(keep) result[id]=Buffer.from(bytes.buffer,bytes.byteOffset+pos,len);
      pos+=len;
    }
  }
  return result;
}

function time(bytes) {
  const {1:seconds,2:nanos=0}=fields(bytes,1,2);
  const value=seconds*1000+Math.floor(nanos/1e6);
  if(!Number.isSafeInteger(seconds) || !Number.isSafeInteger(nanos) || nanos>=1e9 ||
    !Number.isFinite(new Date(value).getTime())) throw new Error('invalid timestamp');
  return value;
}

// ModelUsageStats.input_tokens EXCLUDES read cache, in contrast to Codex.
// Both thinking and visible output are already included in output_tokens.
function modelUsage(bytes) {
  const {1:model,2:fresh,3:output,4:write=0,5:cached=0,7:message,9:thinking,10:visible,11:response}=
    fields(bytes,1,2,3,4,5,7,9,10,11);
  const id=response ?? message;
  const input=fresh+cached, total=input+output;
  if(!Buffer.isBuffer(id) || !id.length || id.length>256 || !total ||
    ![model,fresh,output,write,cached,total].every(Number.isSafeInteger)) throw new Error('invalid usage');
  const split=thinking!=null || visible!=null;
  if(split && (thinking ?? 0)+(visible ?? 0)!==output) throw new Error('invalid output');
  return {id:id.toString('hex'),model,usage:{input_tokens:input,cached_input_tokens:cached,
    cache_write_input_tokens:write,output_tokens:output,reasoning_output_tokens:split?thinking ?? 0:null,total_tokens:total}};
}

function addCompaction(run,usage) {
  const sum=run.geminiCompactionUsage ??= {responses:0};
  sum.responses++;
  for(const [k,n] of Object.entries(usage)) {
    sum[k]=n==null || sum[k]===null ? null : (sum[k] ?? 0)+n;
  }
}

function readSteps(db,thread,owners,{now,audit,seen}) {
  if(!db.prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id=?').get(thread)) throw new Error('unlinked');
  // Keep prompts in local comparisons only. Avoid reading tool results, generated
  // text or full trajectories into memory. gen_metadata is a second copy of
  // the planner's usage, used only to cross-check and identify the model.
  const matches=db.prepare('SELECT 1 FROM steps WHERE idx=? AND instr(step_payload,?)>0');
  const generation=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get() &&
    db.prepare('SELECT data FROM gen_metadata WHERE idx=? AND length(data)<=8388608');
  const steps=db.prepare(`SELECT idx,step_type,has_subtrajectory,
    CASE WHEN step_type IN (14,15,23) AND length(metadata)<=1048576 THEN metadata END AS metadata
    FROM steps WHERE step_type IN (14,15,23) OR has_subtrajectory=1 ORDER BY idx`);
  const models=new Map(),reported=new Set(owners.filter(x=>x.records.length));
  let owner;
  for(const row of steps.iterate()) {
    const {idx,step_type:type}=row;
    if(type===USER_INPUT) owner=null;
    if(!owner && type!==USER_INPUT) continue;
    try {
      if(owner && row.has_subtrajectory) owner.run.warnings.push('发现 Gemini 子轨迹，可能缺少独立用量');
      if(![USER_INPUT,PLANNER_RESPONSE,CHECKPOINT].includes(type)) continue;
      const meta=fields(row.metadata,1,8,9,20);
      if(type===USER_INPUT) {
        const at=time(meta[1]);
        const candidates=owners.filter(x=>x.start<=at && at<=x.end && at<=now &&
          matches.get(idx,Buffer.from(x.prompt)));
        if(candidates.length===1) {
          if(!reported.has(candidates[0])) owner=candidates[0];
        } else for(const x of candidates) if(!reported.has(x)) x.run.warnings.push('Gemini 回合归属冲突，已跳过');
        continue;
      }
      if(type===CHECKPOINT && !meta[9]) continue;
      const started=time(meta[1]),ended=meta[8]?time(meta[8]):started;
      if(started<owner.start || started>owner.end || ended>now) continue;
      if(ended<started) throw new Error('invalid interval');
      const {id,model:code,usage}=modelUsage(meta[9]);
      if(seen.has(id)) {audit.duplicates=(audit.duplicates ?? 0)+1; continue;}
      if(type===PLANNER_RESPONSE && meta[20] && generation) {
        const index=fields(meta[20],3)[3] ?? 0;
        const data=generation.get(index)?.data;
        if(data) {
          const gen=fields(fields(data,1)[1],4,19);
          const copy=modelUsage(gen[4]);
          if(copy.id!==id || copy.model!==code || Object.keys(usage).some(k=>usage[k]!==copy.usage[k]))
            throw new Error('conflicting usage');
          const name=gen[19]?.toString();
          if(/^gemini-[\w.-]{1,150}$/.test(name)) models.set(code,name);
        }
      }
      seen.add(id);
      if(ended>owner.end) owner.run.warnings.push('Gemini 有响应晚于工位结束时间');
      owner.run.geminiThreadId=thread;
      owner.records.push({timestamp:new Date(ended).toISOString(),model:models.get(code) || '',...usage});
      audit.geminiResponses++;
      if(type===CHECKPOINT) {
        audit.geminiCompactions++;
        addCompaction(owner.run,usage);
      }
    } catch {
      if(owner) owner.run.warnings.push('Gemini 响应元数据缺失或不一致，已跳过该笔');
    }
  }
}

export async function collectGeminiUsage({selected,geminiDir=join(homedir(),'.gemini','antigravity-cli','conversations'),
  now=Date.now(),audit}) {
  const groups=new Map(),seen=new Set();
  audit.geminiResponses=0;
  audit.geminiCompactions=0;
  for(const x of selected) {
    if(x.run.engine!=='gemini') continue;
    if(typeof x.thread!=='string' || !conversationId.test(x.thread) || typeof x.prompt!=='string' ||
       !x.prompt.trim() || !(x.start<=x.end)) {
      if(!x.records.length) x.run.warnings.push('缺少可核对的 Gemini 会话、提示或运行时间，未计入合计');
      continue;
    }
    if(!groups.has(x.thread)) groups.set(x.thread,[]);
    groups.get(x.thread).push(x);
  }
  for(const [thread,owners] of groups) {
    const pending=owners.filter(x=>!x.records.length);
    if(!pending.length) continue;
    let db;
    try {
      const path=join(geminiDir,thread+'.db');
      // Closed WAL databases may have no shared-memory sidecar. Open those as
      // immutable to avoid creating files. For live WALs read a normal snapshot.
      const url=pathToFileURL(path);
      if(!existsSync(path+'-wal') && !existsSync(path+'-journal')) url.search='?immutable=1';
      db=new DatabaseSync(url.href,{readOnly:true});
      db.exec('BEGIN');
      readSteps(db,thread,owners,{now,audit,seen});
      for(const x of pending) if(!x.records.length) x.run.warnings.push('未匹配到可核对的 Gemini 响应，未计入合计');
    } catch {
      for(const x of pending) x.run.warnings.push('无法核对 Gemini 本机会话，部分用量可能缺失');
    } finally {db?.close();}
  }
}

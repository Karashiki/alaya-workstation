import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { meetingThreadKey, passiveText } from './room-context.mjs';
import { collectChildUsage } from './codex-child-usage.mjs';
import { collectGeminiUsage } from './gemini-usage.mjs';

const shanghai=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'});
const local=t=>Number.isFinite(Date.parse(t))?shanghai.format(new Date(t)):'';
const normalize=p=>resolve(p).replace(/^\\\\\?\\/,'').toLowerCase();
const fields=['input_tokens','cached_input_tokens','cache_write_input_tokens','output_tokens','reasoning_output_tokens','total_tokens'];
const unique=list=>[...new Set(list)];
const validId=id=>typeof id==='string' && /^[\w-]{1,160}$/.test(id);
const modelName=name=>typeof name==='string' && /^[\w][\w./:-]{0,159}$/.test(name)?name:'';
const active=new Set(['running','waiting','queued']);
const steps={'room-coordinate':'会议协调','room-work':'制作','room-review':'审阅',art:'绘图'};

// Only return known numeric fields. An absent metric is not a cache miss or zero reasoning.
function usageOf(raw) {
  if(!raw) return null;
  const u=Object.fromEntries(fields.map(k=>[k,Number.isSafeInteger(raw[k]) && raw[k]>=0 ? raw[k] : null]));
  if(u.input_tokens==null || u.output_tokens==null) return null;
  u.total_tokens??=u.input_tokens+u.output_tokens;
  if(!Number.isSafeInteger(u.total_tokens) || u.input_tokens+u.output_tokens!==u.total_tokens) return null;
  if(u.cached_input_tokens>u.input_tokens) u.cached_input_tokens=null;
  if(u.reasoning_output_tokens>u.output_tokens) u.reasoning_output_tokens=null;
  return u;
}
function aggregate(records) {
  const u={};
  for(const k of fields) u[k]=!records.length || records.some(r=>r[k]==null) ? null : records.reduce((sum,r)=>sum+r[k],0);
  u.uncached_input_tokens=u.cached_input_tokens==null?null:u.input_tokens-u.cached_input_tokens;
  u.uncached_plus_output_tokens=u.uncached_input_tokens==null?null:u.uncached_input_tokens+u.output_tokens;
  return u;
}
const consistent=(u,reported)=>reported && fields.every(k=>reported[k]==null || u[k]==null || u[k]===reported[k]);

function runDirectory(r,w,{room,project,discussionRoot,explorationRoot}) {
  if(room.mode==='topic') {
    if(r.readWorkspace && (!r.projectChat || r.shared || r.isolated ||
      (r.readWorkspace==='exploration')!==!!r.sandboxId || (r.exploration && !r.sandboxId))) return null;
    if(r.sandboxId) return explorationRoot && r.exploration && r.sandboxId===r.roomId &&
      validId(project.id) && validId(r.roomId) && join(explorationRoot,project.id,r.roomId,'Workspace');
    if(r.projectChat) {
      if(!r.readWorkspace) return discussionRoot && validId(project.id) && validId(r.workerId) &&
        join(discussionRoot,project.id,r.workerId);
      if(r.readWorkspace==='shared') return project.workspace && join(project.workspace,'Shared','Workspace');
      if(r.readWorkspace!=='personal') return null;
    }
  }
  if(r.shared) return project.workspace && join(project.workspace,'Shared',r.isolated?'Run-'+r.id:'Workspace');
  const home=w?.workspace || (project.workspace && w?.employeeNo && join(project.workspace,'Employees',w.employeeNo));
  return home && join(home,'Workspace');
}

// Resuming after a permission change or split keeps the original session_meta.cwd.
// Keep only verified locations and dates, never prompts or turns from other topics.
export function topicUsageHistory(input,projectRuns=input.runs) {
  const {project,workers,runs}=input;
  const staff=new Map(workers.filter(w=>w.projectId===project.id).map(w=>[w.id,w]));
  const linked=new Set(runs.filter(r=>r.projectId===project.id && r.roomId===input.room.id && validId(r.codexThreadId))
    .map(r=>r.codexThreadId));
  const threadStarts=new Map(),threadWorkspaces=new Map();
  for(const r of projectRuns) {
    const thread=r.codexThreadId,key=r.workerId+':'+thread,w=staff.get(r.workerId);
    const start=Date.parse(r.startedAt);
    if(r.projectId!==project.id || !linked.has(thread) || !Number.isFinite(start)) continue;
    if(!threadStarts.has(thread) || start<Date.parse(threadStarts.get(thread))) threadStarts.set(thread,r.startedAt);
    if(!w || (r.engine || w.engine)!=='codex') continue;
    const dir=runDirectory(r,w,input);
    if(!dir) continue;
    const cwd=normalize(dir);
    if(!threadWorkspaces.has(key)) threadWorkspaces.set(key,new Map());
    const paths=threadWorkspaces.get(key);
    paths.set(cwd,Math.min(paths.get(cwd) ?? Infinity,start));
  }
  return {threadStarts,threadWorkspaces};
}

function prepare(input,warnings) {
  const {room,project,workers,runs,now,threadWorkspaces}=input;
  if(!room?.id || !project?.id || room.projectId!==project.id) throw new Error('会议与项目归属不符');
  const staff=new Map(workers.filter(w=>w.projectId===project.id).map(w=>[w.id,w]));
  // A topic can inherit entries and runIds or give up its visible history.
  // Only the original run owns the bill, even after a split or a retry.
  const topic=room.mode==='topic';
  const order=new Map((topic?[]:room.runIds || []).map((id,i)=>[id,i]));
  const selected=runs.filter(r=>r.projectId===project.id && r.roomId===room.id);
  const ids=new Set(selected.map(r=>r.id));
  for(const id of order.keys()) if(!ids.has(id)) warnings.add('会议运行列表存在缺失记录');
  if(topic) selected.sort((a,b)=>Date.parse(a.createdAt || a.startedAt)-Date.parse(b.createdAt || b.startedAt));
  else selected.sort((a,b)=>(order.get(a.id) ?? Infinity)-(order.get(b.id) ?? Infinity));
  return selected.map((r,i)=>{
    const w=staff.get(r.workerId);
    const engine=r.engine || w?.engine;
    const phaseLabel=topic?(r.readWorkspace?'只读':r.projectChat?'对话':'执行'):
      ({package:'打包',slice:'切图',integrate:'工程接入',design:'设计'})[r.phase] || (r.visualReview?'视觉复核':undefined);
    const run={index:i+1,id:r.id,worker:w?.name || '未知员工',workerId:r.workerId,employeeNo:w?.employeeNo,engine,
      phaseLabel,step:phaseLabel || (r.adjustment?'变更判断':steps[r.kind] || '会议任务'),kind:r.kind,status:r.status,revision:r.originalRevision || r.roomRevision,
      attempt:r.attempt ?? 1,createdAt:r.createdAt,startedAt:r.startedAt ?? null,endedAt:r.endedAt ?? null,
      startShanghai:local(r.startedAt),endShanghai:local(r.endedAt),configuredModel:modelName(r.model),
      storedPromptChars:r.prompt?.length ?? 0,warnings:[]};
    if(order.size && !order.has(r.id)) run.warnings.push('会议运行列表未收录此工位');
    if(!w) run.warnings.push('本项目缺少员工资料');
    const thread=r.adjustment?r.assessmentThread:(engine==='gemini' ? r.geminiThreadId : r.codexThreadId) ||
      (topic?undefined:room.threads?.[meetingThreadKey(r)]);
    const start=Date.parse(r.startedAt);
    const end=r.endedAt?Math.min(Date.parse(r.endedAt),now):now;
    const directory=runDirectory(r,w,input);
    const history=threadWorkspaces?.get(r.workerId+':'+thread);
    const workspace=engine==='codex' && w && directory && start<=end && (!topic || validId(thread)) ? normalize(directory) : null;
    const records=[];
    if(engine!=='codex') {
      const u=usageOf(r.modelUsage);
      if(u) {
        records.push({timestamp:r.endedAt || r.startedAt,model:modelName(r.modelUsage.model) || run.configuredModel,...u});
        if(engine==='gemini') run.responseCountUnknown=true;
      } else if(engine!=='gemini') run.warnings.push('此工位未提供可用的模型用量，未计入合计');
    }
    const sharedRoot=!topic && !r.sandboxId && r.isolated && r.shared && workspace ? normalize(join(project.workspace,'Shared')) : null;
    const prompt=topic?passiveText(r.displayPrompt || r.prompt || ''):r.prompt;
    return {run,workspace,history,sharedRoot,start,end,thread,prompt,topic,branch:topic && r.contextMode==='fork',turns:[],records};
  });
}

// Scan only the days, creation windows and known threads of this meeting.
async function* candidates({sessionsDir,eligible,warnings,threadStarts}) {
  const days=new Set(),linked=new Set(eligible.map(x=>x.thread));
  for(const {start,end,thread} of eligible) {
    const origin=local(threadStarts?.get(thread));
    if(origin) days.add(origin.slice(0,10));
    for(let t=start;t<end+86400000;t+=86400000) days.add(shanghai.format(new Date(Math.min(t,end))).slice(0,10));
  }
  for(const date of days) {
    const dir=join(sessionsDir,...date.split('-'));
    let names;
    try { names=await readdir(dir,{withFileTypes:true}); }
    catch (error) {
      // A resumed topic can add a turn to yesterday's file without creating
      // today's directory. Unmatched runs are still flagged individually.
      if(error.code!=='ENOENT' || !eligible.every(x=>x.topic)) warnings.add('无法读取会话目录，部分用量可能缺失');
      continue;
    }
    for(const entry of names.sort((a,b)=>a.name.localeCompare(b.name))) {
      if(!entry.isFile()) continue;
      const m=entry.name.match(/^rollout-(\d{4}-\d{2}-\d{2})T(\d\d)-(\d\d)-(\d\d)-([\w-]+)\.jsonl$/i);
      if(!m) continue;
      const t=Date.parse(m[1]+'T'+m[2]+':'+m[3]+':'+m[4]+'+08:00');
      if(linked.has(m[5]) || eligible.some(x=>x.start<t+1000 && x.end>=t)) yield join(dir,entry.name);
    }
  }
}

function userMessage(turn,content) {
  if(!Array.isArray(content)) return;
  for(const item of content) {
    const text=item?.text;
    if(typeof text!=='string' || /^<(?:environment_context>|image\b|\/image>)/.test(text)) continue;
    if(text.startsWith('<skill>')) turn.skillChars+=text.length;
    else {
      turn.promptChars+=text.length;
      if(turn.owner.prompt && text.includes(turn.owner.prompt)) turn.matched=true;
    }
  }
}

// Wait for prompt attribution before deduplicating. A different thread may
// share a workspace and time window, or contain a copy of an earlier turn.
function commit(turn,{seen,audit}) {
  const {owner}=turn;
  if(!turn.matched && (turn.thread!==owner.thread || (turn.promptChars && owner.prompt))) return;
  const warn=message=>owner.run.warnings.push(message);
  if(!turn.finished) warn('回合尚未结束或缺少结束事件');
  if(!turn.matched) warn('仅依据已关联的线程、工位与时间匹配，缺少提示校验');
  const counted=[];
  let reported;
  for(const record of turn.records) {
    const {responseId,usage}=record;
    if(!responseId || !usage) {warn('用量记录缺少响应 ID 或数值，已跳过');continue;}
    const prev=seen.get(responseId);
    if(prev) {
      audit.duplicates++;
      if(!consistent(prev.usage,usage) || prev.turn!==turn.id) warn('重复响应的用量或归属不一致');
      continue;
    }
    seen.set(responseId,{turn:turn.id,usage});
    if(Date.parse(record.timestamp)>owner.end) warn('回合有响应晚于工位结束时间');
    counted.push(usage);
    reported=record.reported;
    owner.records.push({timestamp:record.timestamp,model:record.model,...usage});
  }
  if(counted.length) {
    if(!consistent(aggregate(counted),reported)) warn('逐笔用量与回合累计不符或缺少累计值');
    else audit.verifiedTurns++;
  } else turn.missingUsage=true;
  owner.turns.push(turn);
  return true;
}

async function inspect(path,ctx) {
  const {eligible,audit,warnings,now}=ctx;
  const stream=createReadStream(path,{encoding:'utf8'});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  let meta,owners,turn,incomplete=false,inherited=0;
  const turns=new Map();
  try {
    for await(const line of lines) {
      if(!line) continue;
      let event;
      try {event=JSON.parse(line);}
      catch {
        if(!meta) return;
        incomplete=true;
        continue;
      }
      if(!event || typeof event!=='object') continue;
      const {timestamp,type,payload:p}=event;
      if(!meta) {
        if(type!=='session_meta' || !validId(p?.id) || typeof p.cwd!=='string') return;
        const cwd=normalize(p.cwd);
        // A resumed rollout keeps the first turn's cwd in session_meta.
        // Accept another copy only for this same project and native thread.
        owners=eligible.filter(x=>x.workspace===cwd || (x.thread===p.id && x.history?.get(cwd)<=x.start) ||
          (x.sharedRoot && x.thread===p.id &&
          normalize(join(cwd,'..'))===x.sharedRoot && /[\\/](workspace|run-[\w-]+)$/i.test(cwd)));
        if(!owners.length) return;
        meta=p;
        if(p.source?.subagent || p.parent_thread_id || p.agent_role || p.agent_path) {
          ctx.children.push({path,meta:p});
          return;
        }
        continue;
      }
      const time=Date.parse(timestamp);
      if(!p || !Number.isFinite(time) || time>now) continue;
      if(type==='event_msg' && p.type==='task_started') {
        turn=null;
        if(!validId(p.turn_id) || (meta.forked_from_id && time<Date.parse(meta.timestamp))) continue;
        const matches=owners.filter(x=>x.start<=time && time<=x.end && (!x.topic || x.thread===meta.id));
        if(matches.length>1) warnings.add('工位时间重叠，无法唯一关联回合');
        if(matches.length!==1) continue;
        const owner=matches[0];
        const forkedFrom=validId(meta.forked_from_id)?meta.forked_from_id:null;
        turn={owner,id:p.turn_id,thread:meta.id,forkedFrom,newFork:!!forkedFrom &&
          Date.parse(meta.timestamp)>=owner.start && Date.parse(meta.timestamp)<=owner.end,
          promptChars:0,skillChars:0,records:[]};
        turns.set(turn.id,turn);
      } else if(type==='token_usage_record') {
        // Never add inherited records or thread_token_usage, both include past work.
        if(p.thread_id!==meta.id) {inherited++;continue;}
        const t=turns.get(p.turn_id);
        if(!t) continue;
        if(p.root_turn_id && p.root_turn_id!==p.turn_id) t.child=true;
        t.records.push({timestamp,responseId:p.response_id,usage:usageOf(p.usage),
          model:modelName(p.model),reported:usageOf(p.turn_token_usage)});
      } else if(turn) {
        if(type==='response_item' && p.type==='message' && p.role==='user') userMessage(turn,p.content);
        if(type==='event_msg' && (p.type==='task_complete' || p.type==='turn_aborted')) {
          turn.finished=true;
          turn.aborted=p.type==='turn_aborted';
        }
        if(/spawn_agent|collab_agent_spawn/.test(p.name || p.type || '')) turn.child=true;
      }
    }
  } finally {lines.close();stream.destroy();}
  let matched=false;
  for(const t of turns.values()) if(commit(t,ctx)) matched=true;
  if(matched) {
    audit.sessionFiles++;
    audit.inherited+=inherited;
    if(incomplete) warnings.add('有不完整的会话记录，可能仍在写入');
  }
}

function summarize({run,turns,records,topic,thread,branch}) {
  records.sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));
  const usage=aggregate(records);
  const primary=records.filter(r=>!r.childThreadId);
  const children=records.filter(r=>r.childThreadId);
  const source=!records.length?(run.startedAt?'缺少用量':'未启动'):
    run.geminiThreadId?'Gemini 会话库':run.engine==='codex'?'Codex 会话日志':'工位上报';
  if(!records.length && run.engine==='gemini' && !run.warnings.length)
    run.warnings.push(run.startedAt?'Gemini 未提供可核验的本轮用量，未计入合计':'尚未启动');
  if(!records.length && run.engine==='codex') run.warnings.push(!run.startedAt?'尚未启动':
    turns.some(t=>t.aborted)?'回合中止，未找到有效响应用量':'未找到有效响应，用量待核对');
  if(records.length && turns.some(t=>t.missingUsage)) run.warnings.push('有主回合未找到有效响应，用量可能缺失');
  if(active.has(run.status)) run.warnings.push('进行中，仅计当前可见记录');
  if(records.length && usage.cached_input_tokens==null) run.cacheUnknown=true;
  const sum=k=>turns.reduce((n,t)=>n+t[k],0);
  // Split the already deduplicated responses, never assign all child work to the parent's model.
  const byModel=Array.from(Map.groupBy(records,r=>r.model),([model,items])=>({
    model,usage:aggregate(items),responses:items.length
  }));
  const geminiId=run.geminiThreadId || (topic && run.engine==='gemini' && validId(thread) && thread);
  return {...run,source,model:byModel.map(x=>x.model).filter(Boolean).join(' / '),byModel,responses:records.length,usage,
    primaryUsage:aggregate(primary),childUsage:aggregate(children),childResponses:children.length,children:run.children || [],
    first:primary.at(0) ?? null,last:primary.at(-1) ?? null,promptChars:sum('promptChars'),skillChars:sum('skillChars'),
    newFork:(branch && validId(thread)) || turns.some(t=>t.newFork),forkedFrom:unique(turns.map(t=>t.forkedFrom).filter(Boolean)),
    threadIds:geminiId?[geminiId]:unique(turns.map(t=>t.thread)),turnIds:turns.map(t=>t.id),warnings:unique(run.warnings)};
}

export async function measureMeeting(input) {
  const {room,project,sessionsDir,geminiDir,now=Date.now()}=input;
  const warnings=new Set();
  const audit={sessionFiles:0,inherited:0,duplicates:0,childThreads:0,verifiedTurns:0};
  const history=room?.mode==='topic' && !input.threadWorkspaces ? topicUsageHistory(input) : {};
  const selected=prepare({...history,...input,now},warnings);
  const ctx={sessionsDir:sessionsDir || join(process.env.CODEX_HOME || join(homedir(),'.codex'),'sessions'),
    eligible:selected.filter(x=>x.workspace),children:[],now,warnings,audit,seen:new Map(),threadStarts:input.threadStarts ?? history.threadStarts};
  for await(const path of candidates(ctx)) {
    try {await inspect(path,ctx);}
    catch {warnings.add('读取会话失败，部分用量可能缺失');}
  }
  await collectChildUsage(ctx,{usageOf,aggregate,consistent,modelName});
  await collectGeminiUsage({selected,geminiDir,now,audit});
  const runs=selected.map(summarize);
  const totals={runs:runs.length,responses:0,usage:aggregate(runs.filter(r=>r.responses).map(r=>r.usage)),
    storedPromptChars:0,promptChars:0,skillChars:0,threads:new Set(runs.flatMap(r=>r.threadIds)).size,
    turns:runs.flatMap(r=>r.turnIds).length,newForks:runs.filter(r=>r.newFork).length,
    primaryUsage:aggregate(runs.filter(r=>r.primaryUsage.total_tokens!=null).map(r=>r.primaryUsage)),
    childUsage:aggregate(runs.filter(r=>r.childResponses).map(r=>r.childUsage)),
    childThreads:new Set(runs.flatMap(r=>r.children.map(c=>c.threadId))).size,
    childResponses:runs.reduce((n,r)=>n+r.childResponses,0),
    geminiCompactionTokens:runs.reduce((n,r)=>n+(r.geminiCompactionUsage?.total_tokens || 0),0)};
  for(const r of runs) {
    for(const key of ['responses','storedPromptChars','promptChars','skillChars']) totals[key]+=r[key];
    for(const w of r.warnings) warnings.add('#'+r.index+' '+r.worker+' '+w);
    if(r.cacheUnknown) totals.cacheUnknown=true;
    if(r.responseCountUnknown) totals.responseCountUnknown=true;
  }
  const topic=room.mode==='topic';
  if(!runs.length && !topic) warnings.add('本次会议没有工位运行记录');
  const inProgress=['planning','working','running'].includes(room.status) || runs.some(r=>active.has(r.status));
  const scope=topic?'仅统计本话题发起的对话与执行。分支继承的历史用量只计入原话题。':'';
  return {meetingId:room.id,projectId:project.id,project:project.name,title:room.title,status:room.status,mode:room.mode,archived:!!room.archived,
    asOf:new Date(now).toISOString(),inProgress,scope:scope+'Codex 按响应去重，子智能体归入发起工位。Gemini 优先采用工位上报，缺失时从本机会话核对。仅含能归属的模型用量，不含单独的工具费用。',
    warnings:[...warnings],audit,totals,runs};
}

function serializeCsv(rows) {
  const cell=value=>'"'+String(value ?? '').replace(/^(?=\s*[=+@-])/,"'").replaceAll('"','""')+'"';
  return '\uFEFF'+rows.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
}

export function childUsageCsv({runs}) {
  const header='所属步骤,工位,工位运行ID,子智能体,实际模型,子会话ID,父会话ID,根回合ID,子回合ID,响应数,输入(含缓存),其中缓存读取,未缓存输入,输出(含推理),其中推理,总Token,未缓存输入加输出'.split(',');
  const rows=runs.flatMap(r=>r.children.map(c=>{
    const u=c.usage;
    return [r.index,r.worker,r.id,c.name,c.model,c.threadId,c.parentThreadId,c.rootTurnId,c.turnIds.join(' / '),
      c.responses,u.input_tokens,u.cached_input_tokens,u.uncached_input_tokens,u.output_tokens,u.reasoning_output_tokens,
      u.total_tokens,u.uncached_plus_output_tokens];
  }));
  return serializeCsv([header,...rows]);
}

export function usageCsv({runs,totals,mode}) {
  const header='序号,员工,步骤,工位状态,本地开始时间(上海),工位运行ID,实际模型,模型响应次数,输入token(含缓存),其中缓存命中输入token,未缓存输入token,输出token(含推理),其中推理输出token,总token,未缓存输入加输出token,首响应输入,首响应缓存输入,末响应输入,末响应输出,本轮用户提示字符(不含环境与技能),附加技能说明字符,会议修订号,尝试次数,会话ID,回合ID,本轮新分支,本地结束时间(上海)'.split(',');
  if(mode==='topic') header[21]='话题修订号';
  header.push('用量来源','主工位Token','子智能体数','子响应数','其中子智能体Token','子会话ID','其中Gemini压缩Token','核对提示');
  const counts=({responses,usage:u,responseCountUnknown})=>responses?[responseCountUnknown?'':responses,
    u.input_tokens,u.cached_input_tokens,u.uncached_input_tokens,u.output_tokens,u.reasoning_output_tokens,
    u.total_tokens,u.uncached_plus_output_tokens]:Array(8).fill('');
  const rows=runs.map(r=>{
    const first=r.responseCountUnknown?null:r.first,last=r.responseCountUnknown?null:r.last;
    const measured=r.responses && r.engine==='codex';
    return [r.index,r.worker,r.step,r.status,r.startShanghai,r.id,r.model,...counts(r),
      first?.input_tokens,r.cacheUnknown?'':first?.cached_input_tokens,last?.input_tokens,last?.output_tokens,
      measured?r.promptChars:'',measured?r.skillChars:'',r.revision,r.attempt,r.threadIds.join(' / '),r.turnIds.join(' / '),
      r.newFork?'是':measured?'否':'',r.endShanghai,r.source,r.primaryUsage.total_tokens,
      measured?r.children.length:null,measured?r.childResponses:null,r.childUsage.total_tokens,
      r.children.map(c=>c.threadId).join(' / '),r.geminiCompactionUsage?.total_tokens,r.warnings.join(' / ')];
  });
  const codex=runs.some(r=>r.engine==='codex' && r.responses);
  const total=['合计','','','','','','',...counts(totals),'','','','',codex?totals.promptChars:'',codex?totals.skillChars:'','','','','','',''];
  total.push('',totals.primaryUsage.total_tokens,codex?totals.childThreads:null,codex?totals.childResponses:null,
    totals.childUsage.total_tokens,'',totals.geminiCompactionTokens || null,'');
  return serializeCsv([header,...rows,total]);
}

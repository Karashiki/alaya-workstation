import { createHash, randomUUID } from 'node:crypto';
import { workspaceEnabled } from './providers.mjs';
import { namedTransfer } from './meeting-transfer.mjs';
import { adjustmentPrompt, catalogQuery, coordinationInput, handoffLimit, maxAssignmentsPerWave, maxHandoffFiles, meetingThreadKey, passiveText, pendingMentions, staffList, workerPrompt, workPhase } from './room-context.mjs';
import { environmentBlockNotice, reviewVerdict } from './review-block.mjs';
import { reviewImageNotes } from './image-delivery.mjs';

const text = {type:'string'};
const strings = {type:'array',items:text};
const handoffFiles = {...strings,maxItems:maxHandoffFiles};
const decisionSchema = {
  type:'object',additionalProperties:false,
  properties:{
    title:text,summary:text,action:{type:'string',enum:['dispatch','ask','deliver']},deliveryType:{type:'string',enum:['files','conversation']},
    reviewerIds:strings,artifactIds:handoffFiles,
    assignments:{type:'array',items:{
      type:'object',additionalProperties:false,
      properties:{workerId:text,kind:{type:'string',enum:['work','art','review','visual']},phase:{type:'string',enum:['work','design','package','slice','integrate']},instruction:text,artifactIds:handoffFiles},
      required:['workerId','kind','phase','instruction','artifactIds']
    }}
  },
  required:['title','summary','action','deliveryType','assignments','reviewerIds','artifactIds']
};
// Structured output requires every property to be required. Small meetings
// keep their original schema and do not spend tokens on an unused query.
const lookupSchema = {
  ...decisionSchema,
  properties:{
    ...decisionSchema.properties,
    action:{type:'string',enum:[...decisionSchema.properties.action.enum,'lookup']},
    lookup:{type:'object',additionalProperties:false,
      properties:{group:text,query:text,offset:{type:'integer'}},required:['group','query','offset']}
  },
  required:[...decisionSchema.required,'lookup']
};
const reviewSchema = {
  type:'object',additionalProperties:false,
  properties:{verdict:{type:'string',enum:['pass','revise','missing','blocked']},note:text,imageNotes:reviewImageNotes},
  required:['verdict','note','imageNotes']
};
const active = new Set(['queued','running','waiting']);
const failed = new Set(['failed','interrupted','cancelled']);
export const defaultMaxWaves = 32;
const maxHostPromptChars = 120000;

function readObject(result) {
  const value=JSON.parse((result.text || '').trim().replace(/^```(?:json)?\s*|\s*```$/gi,''));
  if(!value || typeof value!=='object' || Array.isArray(value)) throw new Error('会议回复格式错误');
  return value;
}
function requiredText(value,label,limit=16000) {
  if(typeof value!=='string' || !value.trim() || value.length>limit) throw new Error(label+'缺失或过长');
  return value.trim();
}
function entry(role,text,extra={}) {
  return {id:randomUUID(),createdAt:new Date().toISOString(),role,text,artifactIds:[],...extra};
}

export function createRoomWorkflow({store,schedule,row,workers,availability,isAvailable,invalid,interrupt,onAccepted}) {
  const patch=(room,fields)=>store.patch('meetings',room.id,fields);
  function getRoom(id) {
    const room=row('meetings',id);
    if(room.mode!=='collaboration') throw invalid('此操作仅适用于协作会议',409);
    return normalizeRoster(room);
  }
  // The PM is an implicit project role. Earlier previews also saved it as a worker.
  function normalizeRoster(room) {
    const pm=row('projects',room.projectId).pmId;
    return room.memberIds?.includes(pm)?{...room,memberIds:room.memberIds.filter(id=>id!==pm)}:room;
  }
  function staff(room,ready=availability()) {
    return workers(room.projectId).filter(w=>isAvailable(w,ready) && (!room.memberIds || (room.memberIds.includes(w.id) && w.id!==row('projects',room.projectId).pmId)));
  }
  function manager(room,ready=availability()) {
    return workers(room.projectId).find(w=>w.id===row('projects',room.projectId).pmId && isAvailable(w,ready));
  }
  function validate(projectId,ids) {
    if(Array.isArray(ids)&&ids.includes(row('projects',projectId).pmId)) throw invalid('PM 常驻任务，不能作为执行员工添加或移除');
    if(!Array.isArray(ids)||new Set(ids).size!==ids.length||ids.some(id=>!workers(projectId).some(w=>w.id===id)))
      throw invalid('请选择当前项目在岗成员');
  }
  function setMembers(id,revision,ids,stopId) {
    const room=getRoom(id);
    validate(room.projectId,ids);
    if(stopId && stopId===row('projects',room.projectId).pmId) throw invalid('不能移除常驻 PM');
    if(room.revision!==revision || room.status==='completed' || room.adjustmentId || room.stoppingIds?.length ||
      room.needsCheck || room.parentId) throw invalid('请先核对任务状态，再调整成员',409);
    const busy=room.activeRunIds.map(k=>row('runs',k)).filter(r=>active.has(r.status));
    if(busy.length && !room.memberIds) throw invalid('请等待旧会议完成本轮',409);
    const stop=busy.filter(r=>r.roomRole==='worker' && !ids.includes(r.workerId) && (r.workerId===stopId || r.status==='queued'));
    const stoppingIds=stop.filter(r=>supersede(r)).map(r=>r.id);
    const fields={memberIds:ids,revision:revision+1,stoppingIds,
      ...(room.topicForks?{topicForks:room.topicForks.filter(f=>ids.includes(f.workerId))}:{}),
      entries:[...room.entries,entry('system',ids.length?'任务成员更新为 '+ids.map(k=>row('workers',k).name).join('、'):'已移除所有成员，任务暂停。')],
      pendingCoordination:false,coordinationError:null,
      reviewerIds:room.reviewerIds.filter(k=>ids.includes(k)),
      reviews:Object.fromEntries(Object.entries(room.reviews).filter(([k])=>ids.includes(k)))};
    if(busy.length) return remaining(patch(room,{...fields,rosterChanged:true,interruptedWork:room.interruptedWork||!!stop.length}));
    return saveStatus(room,ids.length && room.status==='review'?'review':'clarify',
      {...fields,activeRunIds:[],rosterChanged:false,singleRound:false});
  }
  function rememberAcceptance(room,accepted,minutesPath) {
    const end=room.entries.indexOf(accepted);
    const report=room.entries.slice(0,end<0?room.entries.length:end).findLast(e=>!e.superseded && (e.role==='worker' || e.role==='coordinator'));
    store.recordDelivery(room.taskId,{artifactIds:accepted.artifactIds,acceptedAt:accepted.createdAt,
      title:room.title,revision:room.revision,minutesPath,reportEntryId:report?.id});
  }
  function preserveAcceptance(room) {
    if(!room.minutesPath || row('tasks',room.taskId).deliveries?.length) return;
    const accepted=room.entries.findLast(e=>e.role==='user' && e.text==='已验收本次交付。');
    if(accepted) rememberAcceptance(room,accepted,room.minutesPath);
  }
  function reopen(id,revision){
    const room=getRoom(id);
    if(room.revision!==revision || room.status!=='completed' || room.parentId) throw invalid('任务状态已变化',409);
    preserveAcceptance(room);
    store.patch('tasks',room.taskId,{archivedAt:null});
    return saveStatus(room,'clarify',{revision:revision+1,reopened:true,waves:0,
      ...(room.topicHandoff?{undoBatch:randomUUID(),undoStart:room.entries.length+1,corrections:undefined}:{}),
      activeRunIds:[],pendingCoordination:false,resultArtifactIds:[],candidateIds:room.resultArtifactIds,
      reviews:{},reviewerIds:[],deliveryType:null,
      entries:[...room.entries,entry('system','任务已重新开启，等待下一步要求。')]});
  }
  function single(room,worker){
    if(!worker) throw invalid('该成员暂时不可用，请检查连接或调整成员',409);
    const requests=room.entries.filter(e=>e.pending);
    if(!requests.length) requests.push(room.entries.findLast(e=>e.role==='user'));
    const instruction=requests.map(e=>e.text).join('\n');
    const inputs=[...new Set(requests.flatMap(e=>e.artifactIds||[]))];
    const recent=room.entries.findLast(e=>!e.superseded && e.role==='worker' && e.artifactIds?.length);
    const refs=[...(room.candidateIds||[]),...(recent?.artifactIds||[]),...(room.inputIds||[])];
    for(const id of refs) {
      const a=row('artifacts',id);
      if(!a.deleted && !inputs.includes(id) && inputs.length<maxHandoffFiles &&
        (workspaceEnabled(worker)||(['text','html'].includes(a.kind)&&a.size<=64000))) inputs.push(id);
    }
    selectedArtifacts(room,inputs,worker);
    const next=patch(room,{entries:acknowledged(room.entries),singleRound:true});
    const prior=room.entries.findLast(e=>!e.superseded && e.role==='worker' && e.workerId===worker.id && e.runId);
    let phase=workPhase('room-work',instruction);
    if(phase==='work' && prior && /^(?:请)?(?:继续|接着|再改|再试|微调|沿用|按刚才)/.test(instruction.trim())) {
      const last=row('runs',prior.runId);
      if(last.directMember && last.roomId===room.id && last.phase) phase=last.phase;
    }
    const prompt=workerPrompt(next,worker,'room-work',instruction,inputs,{shared:usesShared(worker),phase});
    const run=addRun(next,worker,'room-work',prompt,instruction,inputs,null,false,{directMember:true,source:'user',phase});
    return saveStatus(next,'working',{workerIds:[...new Set([...room.workerIds,worker.id])],
      runIds:[...room.runIds,run.id],activeRunIds:[run.id]});
  }
  const usesShared=w=>row('projects',w.projectId).settings?.sharedWorkspace===true;
  const visualThread=(room,w)=>room.threads[meetingThreadKey({workerId:w.id,visualReview:true,shared:usesShared(w)})];
  function saveStatus(room,status,fields={}) {
    const fieldsForTask=status==='completed' && row('projects',room.projectId).settings?.autoArchive?{archivedAt:new Date().toISOString()}:{};
    store.patch('tasks',room.taskId,{...fieldsForTask,status:({planning:'running',working:'running',clarify:'waiting',review:'review',completed:'completed',failed:'failed'})[status]});
    return patch(room,{status,...fields});
  }
  function addRun(room,w,kind,prompt,brief,artifactIds=[],previous=null,visualReview=previous?.visualReview,fields={}) {
    const itemId=previous?.itemId || randomUUID();
    const track=room.topicHandoff && ['room-work','art'].includes(kind) && workspaceEnabled(w);
    const run=schedule(w,kind,prompt,{
      ...(track?{undoable:true,undoBatch:room.undoBatch||room.id,
        workTarget:(room.revision===1 && room.corrections?.find(v=>v.workerId===w.id)?.target)||
          ((!room.undoBatch||room.correcting) && room.continueWorkers?.find(v=>v.workerId===w.id)?.workTarget)||brief.slice(0,150)}:{}),
      roomId:room.id,roomRevision:room.revision,roomRole:kind==='room-coordinate'?'coordinator':'worker',
      ...(room.noPersonalMemory?{noPersonalMemory:true}:{}),
      taskId:room.taskId,itemId,displayPrompt:brief,artifactIds,attempt:previous ? (previous.attempt || 1)+1 : 1,
      ...(kind==='room-coordinate'?{}:{phase:previous?.phase || workPhase(kind,brief)}),
      ...(visualReview ? {visualReview:true} : {}),...(previous ? {shared:!!previous.shared} : {}),...fields
    });
    const task=row('tasks',room.taskId);
    const item={id:itemId,workerId:w.id,kind,brief,runId:run.id,status:'queued'};
    store.patch('tasks',task.id,{items:previous?task.items.map(i=>i.id===itemId?item:i):[...task.items,item]});
    return run;
  }
  function correctWorker(room,w,prior,request,inputs,handoff) {
    const next=patch(room,{...handoff,correcting:true,singleRound:true,
      entries:[...acknowledged(room.entries),entry('user',request,{artifactIds:inputs,memberCorrection:w.id})]});
    const phase=prior.phase||workPhase(prior.kind,request);
    const prompt=workerPrompt(next,w,prior.kind,request,inputs,{shared:usesShared(w),phase});
    const run=addRun(next,w,prior.kind,prompt,request,inputs,null,false,{directMember:true,source:'user',phase});
    return saveStatus(next,'working',{runIds:[...next.runIds,run.id],activeRunIds:[run.id]});
  }
  function hostInput(room,roster,host,queries=[]) {
    let threads=room.hostId===host.id?room.threads:{...room.threads,host:null};
    let chars=threads.host?room.hostPromptChars:0;
    // An older installation may already have sent megabytes of catalog text
    // to this thread. Measure once, stopping as soon as a restart is warranted.
    if(chars===undefined) {
      chars=0;
      for(let i=room.runIds.length-1;i>=0 && chars<maxHostPromptChars;i--) {
        const run=row('runs',room.runIds[i]);
        if(run.roomRole!=='coordinator' || run.adjustment) continue;
        if(run.workerId!==host.id) break;
        chars+=run.prompt?.length || 0;
      }
    }
    const refreshed=chars>=maxHostPromptChars;
    if(refreshed) {
      threads={...threads,host:null};
      chars=0;
    }
    const {prompt,lookup}=coordinationInput({...room,threads},roster,host,store.rows('artifacts'),queries);
    const fields={...(lookup?{catalogLookup:true}:{}),...(queries.length?{catalogQueries:queries}:{}),
      ...(refreshed?{contextRefreshed:true}:{})};
    return {prompt,fields,session:{threads,hostId:host.id,hostPromptChars:chars+prompt.length}};
  }
  function coordinate(room,ready,queries=[]) {
    room=normalizeRoster(room);
    const settings=row('projects',room.projectId).settings;
    const limit=settings?.maxWaves ?? defaultMaxWaves;
    if(!queries.length && settings?.unlimitedWaves!==true && room.waves>=limit) return saveStatus(room,'clarify',{activeRunIds:[],entries:[...room.entries,
      entry('system','已完成 '+room.waves+' 轮 PM 协调，达到项目上限（'+limit+' 轮）。成果已保留。发言可开启新一轮协作，也可在项目设置中调整上限。')]});
    const roster=staff(room,ready);
    if(room.memberIds?.length===1) return single(room,roster[0]);
    if(room.memberIds && !room.memberIds.length) throw invalid('请添加任务成员');
    const host=manager(room,ready);
    if(!host) throw invalid('项目里暂时没有可用的员工驱动',409);
    const {prompt,fields,session}=hostInput(room,roster,host,queries);
    const brief=queries.length?'检索会议文件并继续协调':'根据会议发言安排下一步';
    const run=addRun(room,host,'room-coordinate',prompt,brief,[],null,false,fields);
    return saveStatus(room,'planning',{...session,waves:room.waves+(queries.length?0:1),runIds:[...room.runIds,run.id],activeRunIds:[run.id]});
  }
  // Only rebuild once the driver knows it cannot inherit the old history.
  // Re-evaluate visibility and prior lookup pages against the active revision.
  function recoverHostPrompt(run) {
    const room=getRoom(run.roomId);
    if(run.roomRole!=='coordinator' || run.adjustment || run.roomRevision!==room.revision ||
      room.hostId!==run.workerId || !room.activeRunIds.includes(run.id) || row('runs',run.id).superseded) {
      throw invalid('主持安排已变更，不能恢复旧会话',409);
    }
    const fresh={...room,threads:{...room.threads,host:null}};
    const {prompt}=coordinationInput(fresh,staff(room),row('workers',run.workerId),store.rows('artifacts'),
      run.catalogQueries,{allowLookup:!!run.catalogLookup});
    return prompt+(run.hostRetryNote || '');
  }
  function open(projectId,request,link={},draft=false) {
    if(Object.hasOwn(link,'memberIds')) validate(projectId,link.memberIds);
    row('projects',projectId);
    const task=store.add('tasks',{projectId,title:request.slice(0,64),brief:request,workflow:'meeting',items:[],status:'running'});
    const room=store.add('meetings',{...link,mode:'collaboration',projectId,title:task.title,status:'planning',revision:1,taskId:task.id,
      entries:[entry('user',request,{artifactIds:link.inputIds || []})],resultArtifactIds:[],runIds:[],activeRunIds:[],workerIds:[],reviewerIds:[],reviews:{},threads:{},waves:0});
    store.patch('tasks',task.id,{roomId:room.id});
    return draft?saveStatus(room,'clarify'):coordinate(room);
  }
  function progress(room,request) {
    const runs=room.runIds.map(id=>row('runs',id)).filter(r=>!r.superseded);
    const label=r=>row('workers',r.workerId).name+' · '+r.displayPrompt.slice(0,90);
    const lines=runs.filter(r=>active.has(r.status)).map(r=>
      ({queued:'排队中',running:'执行中',waiting:'等待确认'})[r.status]+'　'+label(r));
    const done=runs.filter(r=>r.status==='completed' && r.roomRole==='worker')
      .sort((a,b)=>b.endedAt.localeCompare(a.endedAt))[0];
    if(!lines.length) lines.push(({review:'已交付，等待验收。',clarify:'等待你回复。',failed:'执行遇到问题，请查看执行记录。'})[room.status] || '正在安排下一步。');
    if(done) lines.push('最近完成　'+label(done));
    return patch(room,{entries:[...room.entries,entry('user',request,{informational:true}),
      entry('system',lines.join('\n'),{informational:true})]});
  }
  function supersede(run,replacementId=null) {
    const queued=run.status==='queued';
    const fields=queued?{status:'cancelled',endedAt:new Date().toISOString()}:{};
    store.patch('runs',run.id,{...fields,superseded:true,replacementId});
    if(queued) {
      const task=row('tasks',run.taskId);
      store.patch('tasks',task.id,{items:task.items.map(i=>i.runId===run.id?{...i,status:'cancelled'}:i)});
    } else if(active.has(run.status)) {
      // Never interrupt a process for a transaction that subsequently rolls back.
      queueMicrotask(()=>{if(store.get('runs',run.id)?.superseded) interrupt(run.id);});
      return true;
    }
    return false;
  }
  function say(id,request,artifactIds=[]) {
    const room=getRoom(id);
    if(room.status==='completed') throw invalid('本次会议已经验收',409);
    if(!artifactIds.length && /^(?:请问|请|帮我)?(?:现在|目前|当前|会议|项目|工作)?(?:查看进度|查询进度|进度如何|进度怎么样了?|进展如何|进展怎么样了?|做到哪了|进度|完成了吗|做好了吗)[?？。！!]*$/.test(request)) return progress(room,request);
    if(room.memberIds && !room.memberIds.length) throw invalid('请先添加成员');
    if(room.memberIds && room.stoppingIds?.length) throw invalid('正在停止已移除成员的分工，请稍后发送',409);
    const entries=[...room.entries,entry('user',request,{artifactIds,pending:true})];
    if((room.singleRound || room.rosterChanged) && room.activeRunIds.some(k=>active.has(row('runs',k).status))) {
      return patch(room,{entries,followUp:true});
    }
    return revise(room,entries);
  }
  function checkRevision(room,revision) {
    if(room.revision!==revision || !['working','failed'].includes(room.status) ||
      room.adjustmentId || room.stoppingIds?.length || room.needsCheck) {
      throw invalid('会议已更新或正在处理变更，请核对最新执行进度',409);
    }
  }
  function reassess(id,revision) {
    const room=getRoom(id);
    checkRevision(room,revision);
    if(!room.entries.some(e=>e.pending)) throw invalid('这条追加要求已经处理',409);
    return revise(room,room.entries);
  }
  function revise(room,entries) {
    const pending=entries.filter(e=>e.pending);
    const inputIds=[...new Set([...(room.inputIds || []),...pending.flatMap(e=>e.artifactIds)])];
    const previous=room.activeRunIds.map(id=>row('runs',id));
    const jobs=previous.filter(r=>r.roomRole==='worker' && !r.superseded);
    if(jobs.length && !room.adjustmentId && !room.stoppingIds?.length && !room.needsCheck &&
      pending.every(e=>e.text===pending[0].text)) {
      const move=namedTransfer(pending[0].text,jobs,workers(room.projectId));
      if(move) return transfer(room.id,room.revision,move.runId,move.workerId,entries);
    }
    const prior=room.adjustmentId && row('runs',room.adjustmentId);
    if(prior) supersede(prior);
    // A faster employee may already have returned a result while a peer is
    // still busy. Their part of this wave can still be revised immediately.
    const inWave=room.status==='working' && (prior || previous.some(r=>active.has(r.status)));
    const candidates=inWave ? jobs : [];
    const fields={entries,inputIds,reopened:false,singleRound:false,rosterChanged:false,interruptedWork:false,followUp:false,revision:room.revision+1,waves:0,resultArtifactIds:[],
      ...(room.resultArtifactIds?.length?{candidateIds:room.resultArtifactIds}:{}),
      pendingCoordination:false,coordinationError:null,adjustmentId:null};
    if(candidates.length) {
      const next=saveStatus(room,'working',fields);
      const roster=staff(next);
      const host=manager(next);
      if(!host) throw invalid('项目经理暂时不可用',409);
      const prompt=adjustmentPrompt(next,candidates,roster,store.rows('artifacts'));
      const check=addRun(next,host,'room-coordinate',prompt,'判断追加要求影响的分工',[],null,false,
        {adjustment:true,silent:true,targets:candidates.map(r=>r.id)});
      return patch(next,{adjustmentId:check.id,runIds:[...room.runIds,check.id]});
    }
    // An obsolete host decision must never dispatch. The replacement uses the
    // same employee queue, so cannot start before the previous writer exits.
    const host=previous.find(r=>r.roomRole==='coordinator' && active.has(r.status));
    const next=coordinate(saveStatus(room,'planning',{...fields,activeRunIds:[],
      reviewerIds:[],reviews:{},deliveryType:null,needsCheck:false}));
    if(host) supersede(host,next.activeRunIds[0]);
    return next;
  }
  // Ownership changes must be tied to an explicit user selection. A model
  // assessment cannot grant a different worker access to this assignment.
  function transfer(id,revision,runId,workerId,entries) {
    const room=getRoom(id);
    checkRevision(room,revision);
    const jobs=room.activeRunIds.map(id=>row('runs',id)).filter(r=>r.roomRole==='worker' && !r.superseded);
    const run=jobs.find(r=>r.id===runId && r.roomId===id && r.taskId===room.taskId);
    if(!run || run.retriedBy || (!entries && run.status==='completed')) throw invalid('该分工已结束或被替换，请刷新后查看',409);
    if(run.unconfirmed || run.recoveryError) throw invalid('原步骤的执行或文件恢复结果不明，请先核查',409);
    const from=row('workers',run.workerId);
    const to=staff(room).find(w=>w.id===workerId);
    if(!to || from.id===to.id) throw invalid('请选择当前项目另一位可用的在岗员工',409);
    if(room.assistance && to.id===room.requesterId) throw invalid('协助事项不能派回原任务负责人',409);
    const people=workers(room.projectId);
    const matched=[];
    const source=entries || [...room.entries,entry('user','将 '+from.name+' 的分工「'+run.displayPrompt.slice(0,90)+'」转交给 '+to.name+'。')];
    const history=source.map(e=>{
      if(!e.pending) return e;
      const move=entries ? {runId,workerId} : namedTransfer(e.text,jobs,people);
      if(move?.runId!==runId || move.workerId!==workerId) return e;
      matched.push(...e.artifactIds);
      return {...e,pending:false};
    });
    const inputIds=[...new Set([...(room.inputIds || []),...matched])];
    let inputs;
    try { inputs=selectedArtifacts({...room,inputIds},[...new Set([...run.artifactIds,...matched])],to); }
    catch(error) { throw invalid(error.message,409); }
    const reviewing=run.kind==='room-review';
    const visualReview=reviewing && (run.visualReview || (to.engine==='codex' && (inputs.some(id=>row('artifacts',id).kind==='image') ||
      !!visualThread(room,to))));
    if((run.kind==='art' || visualReview) && to.engine!=='codex') throw invalid('绘图或视觉复核需要 Codex 员工',409);
    let reviewerIds=room.reviewerIds;
    const reviews={...room.reviews};
    if(reviewing) {
      if(inputs.some(id=>row('artifacts',id).workerId===to.id)) throw invalid('不能把审阅转交给被审作品的作者',409);
      if(reviewerIds.includes(from.id)) {
        if(reviewerIds.includes(to.id)) throw invalid('请选择其他员工，保留独立审核人数',409);
        reviewerIds=reviewerIds.map(id=>id===from.id?to.id:id);
      }
      delete reviews[from.id];
    }
    const brief=run.displayPrompt;
    const handoff={from:from.id,to:to.id,kind:run.kind,brief:brief.slice(0,240)};
    const next=saveStatus(room,'working',{entries:history,inputIds,revision:room.revision+1,waves:0,
      reviewerIds,reviews,workerIds:[...new Set([...room.workerIds,to.id])],
      transfers:[...(room.transfers || []),handoff]});
    const prompt=workerPrompt(next,to,run.kind,brief,inputs,{visualReview,shared:usesShared(to),phase:run.phase});
    return applyPlan(next,jobs.map(r=>r.id),[{runId,action:'update',to,brief,inputs,prompt,visualReview}],history);
  }
  function selectedArtifacts(room,ids,worker) {
    if(Array.isArray(ids) && ids.length>maxHandoffFiles) throw new Error('交接文件列表无效，共 '+ids.length+' 个。'+handoffLimit);
    if(!Array.isArray(ids) || ids.some(id=>typeof id!=='string')) throw new Error('交接文件列表无效');
    for(const id of ids) {
      const a=row('artifacts',id);
      if(a.taskId!==room.taskId && !room.inputIds?.includes(id) && (room.memberIds || room.parentId || !a.resourcePath && !a.deliveryPath)) throw new Error('交接文件超出本次授权范围');
      if(a.taskId===room.taskId && !room.inputIds?.includes(id) &&
        room.entries.some(e=>e.superseded && e.runId===a.runId)) throw new Error('交接版本已被新要求替代，请选择当前版本');
      if(a.projectId!==room.projectId || a.deleted) throw new Error('交接文件不在当前项目或版本已删除');
      if(worker && !workspaceEnabled(worker) && (!['text','html'].includes(a.kind) || a.size>64000)) throw new Error('此文件需要能够读取该格式的 Codex 员工');
    }
    return [...new Set(ids)];
  }
  function isCurrent(check) {
    const room=getRoom(check.roomId);
    return room.adjustmentId===check.id && room.revision===check.roomRevision;
  }
  // Check the whole decision before attempting any live delivery. A change
  // cannot grant access to another worker's handoff or create a new role.
  function readChanges(check,result) {
    const room=getRoom(check.roomId),d=readObject(result);
    const summary=requiredText(d.summary,'变更说明');
    const allowed=new Set(check.targets);
    const pending=room.entries.filter(e=>e.pending).flatMap(e=>e.artifactIds);
    if(!Array.isArray(d.changes)) throw new Error('缺少受影响的分工列表');
    const changes=d.changes.map(({runId,action,instruction,artifactIds})=>{
      if(!allowed.delete(runId) || !room.activeRunIds.includes(runId)) throw new Error('不能调整未指定或重复的分工');
      const run=row('runs',runId);
      if(run.roomId!==room.id || run.roomRole!=='worker' || run.superseded) throw new Error('分工已被替换');
      if(action==='stop') {
        if(instruction || !Array.isArray(artifactIds) || artifactIds.length) throw new Error('取消分工不能附带新指令或附件');
        return {runId,action};
      }
      if(action!=='update') throw new Error('无法识别分工调整方式');
      const worker=row('workers',run.workerId);
      const authorized=new Set([...run.artifactIds,...pending]);
      const inputs=selectedArtifacts(room,artifactIds,worker);
      if(inputs.some(id=>!authorized.has(id))) throw new Error('附件超出了本次追加的授权范围');
      const brief=requiredText(instruction,'调整后的工作要求');
      const sameFiles=inputs.length===run.artifactIds.length && inputs.every((id,i)=>id===run.artifactIds[i]);
      const visualReview=run.visualReview || (run.kind==='room-review' && worker.engine==='codex' &&
        inputs.some(id=>row('artifacts',id).kind==='image'));
      const prompt=workerPrompt(room,worker,run.kind,brief,inputs,{visualReview,shared:run.shared,phase:run.phase});
      return {runId,action,brief,inputs,prompt,visualReview,
        steer:sameFiles && run.engine==='codex' && run.status==='running' && !run.unconfirmed};
    });
    return {summary,changes};
  }
  const acknowledged=entries=>entries.map(e=>e.pending?{...e,pending:false}:e);
  function applyChanges(check,{summary,changes},error) {
    const room=getRoom(check.roomId);
    if(!isCurrent(check)) return room;
    const history=error?room.entries:acknowledged(room.entries);
    const report=entry(error?'system':'coordinator',summary,{runId:check.id,workerId:check.workerId,adjustment:true});
    return applyPlan(room,check.targets,changes,[...history,report],error);
  }
  function applyPlan(room,targets,changes,entries,error) {
    const activeIds=new Set(room.activeRunIds),stopping=new Set(room.stoppingIds);
    const reviews={...room.reviews},runIds=[...room.runIds];
    let needsCheck=room.needsCheck;
    for(const change of changes) {
      const {runId,action,brief,inputs,prompt,visualReview,delivery,to}=change;
      const run=row('runs',runId),w=row('workers',run.workerId);
      const notice=(text,fields)=>entries.push(entry('system',w.name+' · '+text,fields));
      if(!to && (delivery==='accepted' || (action==='update' && run.status==='queued'))) {
        store.patch('runs',runId,{prompt,displayPrompt:brief,artifactIds:inputs,visualReview});
        store.add('messages',{projectId:room.projectId,workerId:w.id,runId,taskId:run.taskId,
          role:'user',content:'会议调整 · '+brief,artifactIds:inputs});
        const task=row('tasks',run.taskId);
        store.patch('tasks',task.id,{items:task.items.map(i=>i.runId===runId?{...i,brief}:i)});
        notice(delivery==='accepted'?'执行端已接收新要求，继续当前工作。':'已更新排队中的要求。');
        continue;
      }
      if(run.kind==='room-review') delete reviews[w.id];
      activeIds.delete(runId);
      entries=entries.map(e=>e.runId===runId?{...e,superseded:true}:e);
      let replacement;
      if(delivery==='unknown' || run.unconfirmed || run.recoveryError) {
        needsCheck=true;
        notice('送达或文件恢复结果不明，已暂停改派。请核对执行记录及文件后再发言。');
      } else if(action==='update') {
        replacement=addRun(room,to || w,run.kind,prompt,brief,inputs,null,visualReview,
          {replaces:runId,phase:run.phase || workPhase(run.kind,brief),...(to?{transferredFrom:w.id}:{queueOrder:run.queueOrder,shared:!!run.shared})});
        activeIds.add(replacement.id);
        runIds.push(replacement.id);
        if(to) notice('已转交给 '+to.name+'。'+(['running','waiting'].includes(run.status)?
          '正在停止原步骤，恢复文件后由接替人开工。':'原分工和附件已排入接替人的队列。'));
        else notice(active.has(run.status)?'正在停止旧步骤，退出并恢复文件后按新要求开工。':'已按新要求重新安排。');
      } else notice(active.has(run.status)?'已请求停止该步骤。':'该步骤已结束，旧结果不再用于本次交付。',
        {stopped:{runId,workerId:w.id,brief:run.displayPrompt}});
      if(supersede(run,replacement?.id)) stopping.add(runId);
    }
    // Unrelated work, including its position in the queue, remains in this wave.
    const currentReviews=[];
    for(const id of activeIds) {
      const run=row('runs',id);
      if(run.kind==='room-review') currentReviews.push(run);
      if(!targets.includes(id) || run.roomRevision===room.revision || needsCheck && error) continue;
      store.patch('runs',id,{roomRevision:room.revision,originalRevision:run.originalRevision || run.roomRevision});
      // A reviewer can finish while the host is checking another assignment.
      // Keep that verdict only after we know the review itself was retained.
      if(run.kind==='room-review' && run.status==='completed') {
        const report=entries.find(e=>e.runId===id && e.verdict);
        if(report) recordReview(reviews,run,report.verdict,report.text);
      }
    }
    const next=patch(room,{entries,reviews,runIds,needsCheck,adjustmentId:null,
      ...(currentReviews.length?{candidateIds:[...new Set(currentReviews.flatMap(r=>r.artifactIds))]}:{}),
      activeRunIds:[...activeIds],stoppingIds:[...stopping]});
    return remaining(next);
  }
  function assign(room,assignments) {
    if(!Array.isArray(assignments) || assignments.length<1 || assignments.length>maxAssignmentsPerWave) throw new Error('本轮分工数量无效');
    const roster=staff(room);
    const ids=[],workerIds=new Set(room.workerIds);
    for(const a of assignments) {
      const w=roster.find(w=>w.id===a.workerId);
      if(room.assistance && a.workerId===room.requesterId) throw new Error('协助事项不能派回原任务负责人');
      if(!w || !['work','art','review','visual'].includes(a.kind)) throw new Error('分工中有无效的员工或任务类型');
      if(a.kind==='art' && w.engine!=='codex') throw new Error('绘图任务需要 Codex 员工');
      const instruction=requiredText(a.instruction,'任务要求');
      const inputs=selectedArtifacts(room,a.artifactIds,w);
      const kind={work:'room-work',review:'room-review',visual:'room-review',art:'art'}[a.kind];
      if(a.kind==='visual' && inputs.some(id=>row('artifacts',id).workerId===w.id)) throw new Error('独立视觉复核须交给作品作者以外的 Codex 员工');
      if(a.kind==='visual' && w.engine!=='codex') throw new Error('视觉复核需要 Codex 员工，请将机制审核和看图分开派发');
      const phase=workPhase(kind,instruction,a.phase);
      // Review sees the selected originals, not a replay of the drawing session.
      // Keep using the same review history on follow-ups, including a ZIP-only handoff.
      const visualReview=kind==='room-review' && w.engine==='codex' && Boolean(
        a.kind==='visual' || (!a.phase && (visualThread(room,w) || inputs.some(id=>row('artifacts',id).kind==='image') ||
        row('tasks',room.taskId).items.some(item=>item.workerId===w.id && item.kind==='art'))));
      const prompt=workerPrompt(room,w,kind,instruction,inputs,{visualReview,shared:usesShared(w),phase});
      const run=addRun(room,w,kind,prompt,instruction,inputs,null,visualReview,{phase});
      ids.push(run.id);
      workerIds.add(w.id);
    }
    // Version hints only. Never use them for authorization or review coverage.
    const reviews=assignments.filter(a=>a.kind==='review' || a.kind==='visual');
    return saveStatus(room,'working',{activeRunIds:ids,runIds:[...room.runIds,...ids],workerIds:[...workerIds],
      ...(reviews.length?{candidateIds:[...new Set(reviews.flatMap(a=>a.artifactIds))]}:{})});
  }
  function decide(room,result,run) {
    const d=readObject(result);
    // No scheduling, approval, revision acknowledgement or plan change until a
    // real decision arrives. The next run still belongs to this exact revision.
    if(d.action==='lookup') {
      if(!run.catalogLookup || d.artifactIds?.length || d.assignments?.length || d.reviewerIds?.length) {
        throw new Error('目录检索超出本轮范围或包含额外操作');
      }
      return coordinate(room,undefined,[...(run.catalogQueries || []),catalogQuery(d.lookup)]);
    }
    const summary=requiredText(d.summary,'主持人发言');
    const title=room.titleRevision ? room.title : requiredText(d.title,'会议名',150);
    if(d.action==='deliver') {
      const missing=pendingMentions(room);
      if(missing.length) {
        // Give the PM one correction per decrease in the outstanding count.
        // Persist it before scheduling so a restart cannot repeat the reminder.
        const retry=room.mentionReminderCount===undefined || missing.length<room.mentionReminderCount;
        const names=missing.map(m=>'@'+m.label).join('、');
        const notice=names+' 尚未有效回复，暂不能提交验收。'+(retry?
          '请项目经理按原文补齐点名分工，可分轮安排。':'已暂停自动协作，请核对分工或调整成员后继续。');
        return saveStatus(room,retry?'planning':'clarify',{activeRunIds:[],pendingCoordination:retry,
          mentionReminderCount:missing.length,entries:[...room.entries,entry('system',notice)]});
      }
    }
    const ids=d.reviewerIds || [];
    const roster=staff(room);
    if(!Array.isArray(ids) || ids.some(id=>!roster.some(w=>w.id===id))) throw new Error('指定的审阅人无效');
    const reviewers=[...new Set([...room.reviewerIds,...ids])];
    const wantsFiles=room.deliveryType==='files' || d.deliveryType==='files' ||
      (!d.deliveryType && d.assignments?.some(a=>a.kind==='art'));
    room=patch(room,{title,deliveryType:wantsFiles?'files':'conversation',reviewerIds:reviewers,entries:[...acknowledged(room.entries),entry('coordinator',summary,{workerId:run.workerId,runId:run.id})]});
    store.patch('tasks',room.taskId,{title});
    if(d.action==='dispatch') return assign(room,d.assignments);
    if(d.action==='ask') return saveStatus(room,'clarify',{activeRunIds:[]});
    if(d.action!=='deliver') throw new Error('主持人未给出有效行动');
    const artifacts=selectedArtifacts(room,d.artifactIds);
    if(wantsFiles && !artifacts.length) throw new Error('本次交付要求文件，请列出最终版本的实际文件 ID');
    const contributors=room.entries.filter(e=>e.role==='worker' && !e.superseded);
    if(!contributors.length) throw new Error('还没有员工完成工作，无法提交验收');
    const related=new Set(contributors.flatMap(e=>[...e.artifactIds,...(e.inputIds || [])]));
    if(artifacts.some(id=>!related.has(id))) throw new Error('待验收版本尚未由参会员工交付或审阅');
    if(Object.values(room.reviews).some(r=>r.verdict==='missing')) throw new Error('审阅资料不全，请补齐同版证据后复核');
    if(Object.values(room.reviews).some(r=>r.verdict!=='pass' || artifacts.some(id=>r.rejectedIds?.includes(id) || r.blockedIds?.includes(id)))) {
      throw new Error('审阅人退回了稿件，请先按意见修订并交给原审阅人复核');
    }
    const covered=new Set();
    for(const id of reviewers) {
      const review=room.reviews[id];
      if(review?.verdict!=='pass' || artifacts.some(a=>review.rejectedIds?.includes(a))) throw new Error('最终交付版本尚未得到指定审阅人通过');
      for(const fileId of review.artifactIds) covered.add(fileId);
    }
    if(reviewers.length && artifacts.some(id=>!covered.has(id))) throw new Error('存在未经指定审阅人看过的新文件，请先交接该版本审阅');
    return saveStatus(room,'review',{activeRunIds:[],resultArtifactIds:artifacts,candidateIds:artifacts});
  }
  function recordReview(reviews,run,verdict,note) {
    const prior=reviews[run.workerId];
    const approved=new Set(prior?.artifactIds || []),rejected=new Set(prior?.rejectedIds || []);
    const blocked=new Set(prior?.blockedIds || []);
    for(const id of run.artifactIds || []) {
      if(verdict==='missing' || verdict==='blocked') blocked.add(id);
      else blocked.delete(id);
      if(verdict==='pass') {approved.add(id);rejected.delete(id);}
      else {approved.delete(id);if(verdict==='revise') rejected.add(id);}
    }
    reviews[run.workerId]={verdict,note,
      ...(blocked.size?{blockedIds:[...blocked]}:{}),artifactIds:[...approved],rejectedIds:[...rejected]};
  }
  function writeWorkerResult(room,run,result,artifacts) {
    const outputIds=artifacts.filter(a=>!a.deleted).map(a=>a.id);
    const empty=room.revision===1 && room.mentions?.some(m=>m.workerId===run.workerId) && !result.text?.trim() && !artifacts.length;
    let text=result.text?.trim() || (empty?'本轮未收到回复或交付文件。':'本轮文件已交付。');
    const reviews={...room.reviews};
    let verdict;
    if(run.kind==='room-review') {
      const d=readObject(result);
      if(!['pass','revise','missing','blocked'].includes(d.verdict)) throw new Error('审阅结论必须是通过、返修、待补资料或环境受阻');
      text=requiredText(d.note,'审阅意见');
      verdict=reviewVerdict(d.verdict,text);
      if(run.roomRevision===room.revision) recordReview(reviews,run,verdict,text);
    }
    // Freeze a production turn on the actual reply. A room's live thread can
    // move past this delivery when the user reopens it or switches phases.
    const nativeTurn=room.topicHandoff && run.engine==='codex' && !run.visualReview &&
      ['room-work','art'].includes(run.kind) && result.turnId && result.threadId &&
      result.threadId===run.codexThreadId ? {engine:'codex',threadId:result.threadId,turnId:result.turnId}:null;
    return patch(room,{reviews,entries:[...room.entries,entry('worker',text,{
      workerId:run.workerId,runId:run.id,...(empty?{informational:true}:{}),
      ...(nativeTurn?{nativeTurn}:{}),
      ...(artifacts.some(a=>a.deleted)?{deletedNames:artifacts.filter(a=>a.deleted).map(a=>a.name)}:{}),artifactIds:outputIds,inputIds:run.artifactIds || [],verdict
    })]});
  }
  // Compare completed waves only. Keep bounded fingerprints across restarts,
  // never model prompts, generated IDs, file contents or the PM's summaries.
  function checkProgress(room,runs) {
    const history=room.progressRevision===room.revision ? room.recentWaves || [] : [];
    const digest=values=>createHash('sha256').update(JSON.stringify(values.sort())).digest('hex');
    const normalize=text=>(text || '').normalize('NFKC').toLowerCase()
      .replace(/第\s*\d+\s*(轮|次)/g,'').replace(/[\s,，。!?！？、;；]+/g,'');
    const fileKey=id=>{
      const a=row('artifacts',id);
      return [a.name,a.hash];
    };
    const current=new Map(runs.filter(r=>r.roomRevision===room.revision && !r.superseded).map(r=>[r.id,r]));
    const reports=room.entries.filter(e=>e.role==='worker' && !e.superseded && current.has(e.runId));
    if(!reports.length) return {fields:{}};
    const files=[],tasks=[],responses=[],reviews=[];
    for(const e of reports) {
      const run=current.get(e.runId);
      const inputs=digest((e.inputIds || []).map(fileKey));
      // Different groups of named people can legitimately return the same
      // short answer over several waves, for example in a round of reviews.
      const participant=room.revision===1 && room.mentions?.length ? [run.workerId] : [];
      tasks.push([...participant,run.kind,run.phase,normalize(run.displayPrompt),inputs]);
      // A text-only reply is auto-saved with a new run ID. Its content
      // is already represented by the response, not a separate deliverable.
      for(const id of e.artifactIds) {
        const file=fileKey(id);
        if(file[0]!=='meeting-'+run.id+'.md') files.push(file);
      }
      for(const name of e.deletedNames || []) files.push([name,'deleted']);
      const response=[...participant,run.kind,run.phase,e.verdict || '',normalize(e.text),inputs];
      responses.push(response);
      if(e.verdict) reviews.push(response);
    }
    const stalled=reports.every(e=>/^(?:本轮|仍然|依旧|再次|还是|目前|操作|构建|执行|任务|测试|编译|打包|重试)*(?:失败|未通过|无法继续|没有进展|无进展|报错|被阻塞|受阻|未解决|没有变化|error|failed|blocked)/i.test(normalize(e.text)));
    const wave={stalled,files:files.length?digest(files):null,tasks:digest(tasks),responses:digest(responses),
      reviews:reviews.length?digest(reviews):null};
    const recentWaves=[...history.slice(-7),wave];
    const fields={progressRevision:room.revision,recentWaves};
    const last=recentWaves.slice(-3);
    const same=key=>last.every(w=>w[key]===wave[key]);
    if(last.length===3 && same('files') && same('reviews')) {
      if(last.every(w=>w.stalled)) return {fields,reason:'连续 3 轮员工反馈受阻，未发现新的文件或复核进展'};
      if(same('responses')) return {fields,reason:'连续 3 轮员工反馈重复，未发现新的文件或复核进展'};
      if(room.deliveryType==='files' && same('tasks') && !wave.reviews)
        return {fields,reason:'连续 3 轮重复派发相同分工，未发现新的文件成果'};
    }
    // Catch repeating multi-step loops, including reverting to an earlier version.
    for(const period of [2,3,4]) {
      if(recentWaves.length<period*2) break;
      const cycle=recentWaves.slice(-period*2);
      if(cycle.slice(period).every((w,i)=>w.files===cycle[i].files && w.responses===cycle[i].responses &&
        w.tasks===cycle[i].tasks)) return {fields,reason:'最近 '+cycle.length+' 轮分工和成果出现重复循环'};
    }
    return {fields};
  }
  function remaining(room) {
    if(room.adjustmentId || room.stoppingIds?.length) return room;
    const runs=room.activeRunIds.map(id=>row('runs',id));
    if(runs.some(r=>active.has(r.status))) return room;
    if(room.undoStopping) return saveStatus(room,'clarify',{activeRunIds:[],pendingCoordination:false,
      undoStopping:false,followUp:false,singleRound:false,correcting:false,interruptedWork:true});
    if(room.needsCheck) return saveStatus(room,'clarify',{activeRunIds:[],entries:[...room.entries,
      entry('system','部分变更需要核查，请确认文件和执行记录后说明下一步。')]});
    if(runs.some(r=>r.roomRevision===room.revision && failed.has(r.status))) return saveStatus(room,'failed');
    if(room.singleRound || room.rosterChanged) {
      const outputs=room.entries.filter(e=>e.role==='worker' && !e.superseded && room.activeRunIds.includes(e.runId));
      const resultArtifactIds=[...new Set([...(room.correcting?room.candidateIds||[]:[]),...outputs.flatMap(e=>e.artifactIds)])];
      const complete=room.singleRound && outputs.length && room.memberIds.length && !room.interruptedWork;
      const next=saveStatus(room,complete?'review':'clarify',{activeRunIds:[],resultArtifactIds,
        correcting:false,singleRound:false,rosterChanged:false,interruptedWork:false,followUp:false});
      if(room.followUp && room.memberIds.length) {
        const pending=room.entries.filter(e=>e.pending);
        return saveStatus(next,'planning',{pendingCoordination:true,revision:next.revision+1,waves:0,
          candidateIds:resultArtifactIds,resultArtifactIds:[],inputIds:[...new Set([...room.inputIds,...pending.flatMap(e=>e.artifactIds)])]});
      }
      return next;
    }
    // Only the current wave can pause the room. Let concurrent workers finish
    // and keep actionable product changes on the regular revision path.
    const reviews=new Set(runs.filter(r=>r.kind==='room-review' && r.roomRevision===room.revision).map(r=>r.id));
    const reports=room.entries.filter(e=>reviews.has(e.runId) && e.verdict);
    // One evidence request can go back to the PM. Do not cycle if a
    // second review of the same version still lacks the required material.
    const repeated=reports.find(e=>e.verdict==='missing' && room.entries.some(prev=>
      prev!==e && !prev.superseded && prev.verdict==='missing' && prev.workerId===e.workerId &&
      prev.inputIds?.length===e.inputIds.length && prev.inputIds.every(id=>e.inputIds.includes(id)) &&
      row('runs',prev.runId).roomRevision===room.revision));
    if(repeated && !reports.some(e=>e.verdict==='revise')) return saveStatus(room,'clarify',{
      activeRunIds:[],entries:[...room.entries,entry('system','同版复核仍缺资料，已暂停重复派单。请按上方审阅记录补充缺项。',{artifactIds:repeated.inputIds})]});
    const blocked=reports.filter(e=>e.verdict==='blocked');
    if(blocked.length && !reports.some(e=>e.verdict==='revise')) {
      const artifactIds=[...new Set(blocked.flatMap(e=>e.inputIds || []))];
      return saveStatus(room,'clarify',{activeRunIds:[],entries:[...room.entries,
        entry('system',environmentBlockNotice,{artifactIds})]});
    }
    // Persist the handoff with the worker snapshot. The scheduler consumes it
    // in another transaction, including after a restart between these steps.
    const {fields,reason}=checkProgress(room,runs);
    if(reason) return saveStatus(room,'clarify',{...fields,activeRunIds:[],pendingCoordination:false,
      entries:[...room.entries,entry('system',reason+'，已暂停自动派工。已有成果已保留，请说明下一步或要求整理成果。')]});
    return saveStatus(room,'planning',{...fields,activeRunIds:[],pendingCoordination:true});
  }
  function advance(room,ready) {
    return coordinate(patch(room,{pendingCoordination:false}),ready);
  }
  function pauseCoordination(room,error) {
    const reason=String(error.message || error).slice(0,500);
    return saveStatus(room,'clarify',{pendingCoordination:false,coordinationError:reason,
      entries:[...room.entries,entry('system','本轮成果已保存，下一轮协调暂未启动。'+reason+'。恢复后可只重试协调。')]});
  }
  function resumeCoordination(id,revision) {
    const room=getRoom(id);
    if(room.status!=='clarify' || !room.coordinationError || room.revision!==revision || room.activeRunIds.length) {
      throw invalid('本次协调已恢复或会议内容已更新，请刷新后查看',409);
    }
    return coordinate(patch(room,{coordinationError:null}));
  }
  function success(run,result,artifacts) {
    run=row('runs',run.id);
    let room=getRoom(run.roomId);
    if(!room.activeRunIds.includes(run.id)) return room;
    if(run.roomRole==='coordinator' && (room.rosterChanged || room.undoStopping)) return remaining(room);
    if(run.roomRole==='coordinator' && run.roomRevision===room.revision) return decide(room,result,run);
    if(run.roomRole==='worker') room=writeWorkerResult(room,run,result,artifacts);
    return remaining(room);
  }
  function changed(run) {
    const room=getRoom(run.roomId);
    const task=row('tasks',room.taskId);
    const items=task.items.map(i=>i.runId===run.id?{...i,status:run.status}:i);
    store.patch('tasks',task.id,{items});
    if(run.replaces && run.status==='running') {
      const text=row('workers',run.workerId).name+(run.transferredFrom?' 已接手 '+row('workers',run.transferredFrom).name+' 的分工并开工。':' 已按新要求重新开工。');
      return patch(room,{entries:[...room.entries,entry('system',text,{runId:run.id})]});
    }
    if(run.superseded && failed.has(run.status) && !run.adjustment) {
      const stoppingIds=(room.stoppingIds || []).filter(id=>id!==run.id);
      const fields={stoppingIds};
      if(run.recoveryError || run.unconfirmed) {
        const replacement=run.replacementId && row('runs',run.replacementId);
        if(replacement?.status==='queued') supersede(replacement);
        fields.activeRunIds=room.activeRunIds.filter(id=>id!==run.replacementId);
        fields.needsCheck=true;
        fields.entries=[...room.entries,entry('system',row('workers',run.workerId).name+' 的旧步骤未能确认安全停止或恢复文件，已暂停改派。请核对执行记录。')];
      } else if(!run.replacementId) {
        fields.entries=[...room.entries,entry('system',row('workers',run.workerId).name+' 已停止该步骤。')];
      }
      return remaining(patch(room,fields));
    }
    if(!room.activeRunIds.includes(run.id) || !failed.has(run.status)) return room;
    const next=patch(room,{entries:[...room.entries,entry('system',run.error || '本步已停止。',{runId:run.id,workerId:run.workerId})]});
    return remaining(next);
  }
  function retry(run) {
    const room=getRoom(run.roomId);
    if(!failed.has(run.status) || run.retriedBy || !room.activeRunIds.includes(run.id) || run.roomRevision!==room.revision) throw invalid('本步骤已被新的会议安排替代',409);
    const reason=passiveText(String(run.error || '').slice(0,1000));
    const coordinating=run.roomRole==='coordinator';
    const owner=row('workers',coordinating?row('projects',room.projectId).pmId:run.workerId);
    const roster=coordinating?staff(room):[];
    const host=coordinating?hostInput(room,roster,owner,run.catalogQueries):null;
    let prompt=coordinating ? host.prompt :
      workerPrompt(room,owner,run.kind,run.displayPrompt,run.artifactIds,run);
    const originalLength=prompt.length;
    // Opening a thread failed before the host could propose a decision.
    if (!/already has an active writer/i.test(reason)) {
      prompt+=run.roomRole==='coordinator'
        ? '\n\n上一份安排未能执行。工作站反馈：'+reason+'。请修正文件 ID、人员或下一步行动。如需审阅，请把实际成品派给指定的审阅人；不要重复提交无效安排。'
        : '\n\n上次执行未完成。工作站反馈：'+reason+'。请重新完成这一步。';
    }
    if(run.kind==='room-review' && (run.snapshotPhase || /\bEBUSY\b|\bENOENT\b.*\blstat\b/i.test(reason))) {
      prompt+='\n上次未能登记审阅结果。先核对这轮交接的文件版本，查看本会议原测试线程、工位中已有的测试报告、日志和截图。同一版本有证据的用例直接沿用，只补测缺项。请提交完整的真实审阅结论，并把需交给下一位员工的报告和关键证据整理到本轮新的交付目录。';
    }
    if(coordinating) {
      const currentStaff=staffList(roster);
      if(!run.prompt.includes('可用员工：'+currentStaff+'\n\n文件目录：')) prompt+='\n本次重试的最新可用员工：'+currentStaff;
      host.session.hostPromptChars+=prompt.length-host.prompt.length;
      if(prompt.length>host.prompt.length) host.fields.hostRetryNote=prompt.slice(host.prompt.length);
    }
    const fields=run.directMember?{directMember:true,source:'user'}:host?.fields||{};
    if(!coordinating && room.topicForks?.some(f=>f.workerId===owner.id)) fields.handoffRetryNote=prompt.slice(originalLength);
    const next=addRun(room,owner,run.kind,prompt,run.displayPrompt,run.artifactIds,run,run.visualReview,fields);
    store.patch('runs',run.id,{retriedBy:next.id});
    saveStatus(room,run.roomRole==='coordinator'?'planning':'working',{
      ...host?.session,
      activeRunIds:room.activeRunIds.map(id=>id===run.id?next.id:id),runIds:[...room.runIds,next.id]
    });
    return next;
  }
  function finish(id,revision) {
    const room=getRoom(id);
    if(room.status!=='review' || revision!==room.revision) throw invalid('会议内容或交付状态已更新，请刷新后验收',409);
    for(const id of room.resultArtifactIds) store.adopt(id);
    const entries=[...room.entries,entry('user','已验收本次交付。',{artifactIds:room.resultArtifactIds})];
    preserveAcceptance(room);
    const number=(row('tasks',room.taskId).deliveries?.length || 0)+1;
    const minutesPath=store.saveMinutes({...room,entries},number);
    rememberAcceptance(room,entries.at(-1),minutesPath);
    const completed=saveStatus(room,'completed',{entries,minutesPath});
    if(completed.sourceTopicId) onAccepted?.(completed);
    return completed;
  }
  function rememberThread(run,id,recovered) {
    const room=getRoom(run.roomId);
    if(run.roomRole==='coordinator' && (!room.activeRunIds.includes(run.id) || run.roomRevision!==room.revision)) return;
    const threads={...room.threads,[meetingThreadKey(run)]:id};
    if(recovered) {
      store.tx(()=>{
        store.patch('runs',run.id,{prompt:recovered,contextRecovered:true});
        patch(room,{threads,hostPromptChars:recovered.length});
      });
    } else {
      // A branch is a one-time handoff. Further checkout steps, retries and
      // work phases belong to this collaboration, never to the source topic.
      const consume=id && run.roomRole==='worker' && !run.visualReview && !((room.autoWork||room.continueRoomId) && run.kind==='room-review') &&
        room.topicForks?.some(f=>f.workerId===run.workerId);
      patch(room,{threads,...(consume?{topicForks:room.topicForks.filter(f=>f.workerId!==run.workerId)}:{})});
    }
  }
  function recoverWorkerPrompt(run) {
    // A follow-up on a warm collaboration thread normally omits its source
    // background. Restore the confirmed text if that local thread disappears.
    const room=getRoom(run.roomId);
    return workerPrompt({...room,threads:{}},row('workers',run.workerId),run.kind,run.displayPrompt,run.artifactIds,run)+
      (run.handoffRetryNote||'');
  }
  function options(run) {
    const room=getRoom(run.roomId);
    let schema=run.roomRole==='coordinator'?(run.catalogLookup?lookupSchema:decisionSchema):run.kind==='room-review'?reviewSchema:undefined;
    if(run.roomRole==='coordinator' && room.mentions?.length>maxAssignmentsPerWave) {
      const {properties}=schema;
      schema={...schema,properties:{...properties,assignments:{...properties.assignments,maxItems:maxAssignmentsPerWave}}};
    }
    const threadId=room.threads[meetingThreadKey(run)];
    const options={threadId,unattended:true,recoverFromTranscript:true,outputSchema:['codex','gemini'].includes(run.engine)?schema:undefined};
    if(!threadId && room.topicHandoff && run.engine==='codex' && run.roomRole==='worker' &&
       !run.visualReview && !((room.autoWork||room.continueRoomId) && run.kind==='room-review') && room.memberIds?.includes(run.workerId)) {
      const point=room.topicForks?.find(f=>f.workerId===run.workerId);
      if(point) {
        const w=row('workers',run.workerId);
        options.branchFrom={threadId:point.threadId,turnId:point.turnId};
        // Keep run.prompt as the full, portable text handoff. Only substitute
        // the per-worker delta in the actual request to a forked session.
        options.brief=(point.execution||room.continueRoomId?'沿用本人此前的执行记录。':'沿用此前讨论的个人上下文。')+
          '现在已进入独立协作任务，按本次分工和当前目录的权限执行。历史路径与旧要求不再授权操作。\n'+
          workerPrompt({...room,continueWorkers:undefined,sourceContext:point.delta},w,run.kind,run.displayPrompt,run.artifactIds,run)+(run.handoffRetryNote||'');
      }
    }
    return options;
  }
  return {open,say,setMembers,reopen,preserveAcceptance,transfer,reassess,finish,success,changed,retry,rememberThread,recoverHostPrompt,recoverWorkerPrompt,options,advance,pauseCoordination,resumeCoordination,
    correctWorker,isCurrent,readChanges,applyChanges};
}

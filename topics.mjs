import {randomUUID} from 'node:crypto';
import {passiveText} from './room-context.mjs';
import {workspaceEnabled} from './providers.mjs';
import {acceptedOutcome,outcomeText,selectOutcomes} from './topic-outcomes.mjs';
import {assignmentsFor,chooseWork,workItems,workBrief,workPoint,workTarget} from './topic-work.mjs';

const now=()=>new Date().toISOString();
const entry=(role,text,extra={})=>({id:randomUUID(),createdAt:now(),role,text,artifactIds:[],...extra});
const unique=ids=>[...new Set(ids)];
// Codex applies permissions when acquiring the thread. Never put the lock
// state in its identity. Other drivers may use distinct chat protocols.
const sessionKey=r=>(r.workId?'topic:work:'+r.workId:r.engine==='codex'?'topic':r.sandboxId?'explore:'+r.sandboxId:r.projectChat?'chat':r.shared?'shared':'work')+':'+r.workerId;
const canFork=r=>r.engine==='codex'||(r.engine==='gemini'&&r.projectChat);
// Keep withdrawn replies readable on screen, but never replay the reply or
// its native checkpoint as automatic context (including after a split).
const validFor=(m,item)=>!item.undone && !item.invalidated && !item.outcomeIds?.some(id=>!m.outcomes?.some(o=>o.id===id));
const activeEntries=m=>m.entries.slice(m.cut||0).filter(e=>validFor(m,e));
const pins=m=>m.entries.filter(e=>validFor(m,e) && m.pinnedIds.includes(e.id));
function cursors(m) {
  const positions=new Map(activeEntries(m).map((e,i)=>[e.id,i]));
  const map={};
  for(const [key,n] of Object.entries(m.threads||{})) {
    const index=positions.get(n.entryId);
    if(index===undefined) continue;
    if(n.engine!=='codex'||key.startsWith('topic:')) {map[key]=n;continue;}
    // Previous previews kept separate chat/read and work cursors. Retain
    // only the most recent still-visible checkpoint of that employee.
    const next='topic:'+key.split(':').at(-1);
    if(!map[next]||positions.get(map[next].entryId)<index) map[next]={...n,key:next};
  }
  return map;
}
const entryRuns=entries=>unique(entries.flatMap(e=>e.runIds||[e.runId]).filter(Boolean));
const extract=(m,entries)=>({...m,entries,pinnedIds:m.pinnedIds.filter(id=>entries.some(e=>e.id===id)),
  cut:Math.min(m.cut||0,entries.length),runIds:entryRuns(entries)});

// A pointer can be resumed by exactly one topic. All other copies must first
// fork at an immutable turn. Missing checkpoints use only the visible log.
function checkpoints(m) {
  const threads={};
  for(const e of activeEntries(m)) {
    const n=e.nativeTurn;
    if(!n) continue;
    const key=e.workId?sessionKey(e):n.engine==='codex'?'topic:'+e.workerId:n.key;
    delete threads[key];
    if(n.turnId && n.threadId) threads[key]={...n,key,entryId:e.id,fork:true};
  }
  return threads;
}

export function createTopics({store,row,line,invalid,workerIn,availability,isAvailable,schedule,checkInputs,rooms,requireReady,checkWorkspace}) {
  function get(id) {
    const m=row('meetings',id);
    if(m.mode!=='topic') throw invalid('请选择项目对话');
    return m;
  }
  function update(m,fields) {
    return store.patch('meetings',m.id,{...fields,revision:m.revision+1,updatedAt:now()});
  }
  function ready(m,revision) {
    if(m.archived) throw invalid('请先恢复此话题',409);
    if(m.activeRunIds.length) throw invalid('请先等待当前回答完成或停止本轮',409);
    if(revision!==m.revision) throw invalid('对话已有更新，请核对后再操作',409);
  }
  function setOutcomes(m,outcomes) {
    // An acceptance may land between a failed answer and its manual retry.
    // It must not disable retrying the unchanged last question.
    const last=m.entries.at(-1);
    const entries=last?.role==='system' && last.revision===m.revision?
      [...m.entries.slice(0,-1),{...last,revision:m.revision+1}]:m.entries;
    return update(m,{outcomes,entries,threads:cursors({...m,outcomes})});
  }
  function accepted(room) {
    const m=store.get('meetings',room.sourceTopicId);
    if(!m || m.mode!=='topic' || m.projectId!==room.projectId || m.exploration) return;
    const kept=(m.outcomes||[]).filter(o=>o.roomId!==room.id);
    setOutcomes(m,[...kept,acceptedOutcome(store,m,room)]);
  }
  function create(projectId,leadId,title,options={}) {
    workerIn(projectId,leadId);
    title=line(title,'话题名称',100);
    const task=store.add('tasks',{projectId,title,brief:'',workflow:'topic',items:[],status:'idle'});
    const m=store.add('meetings',{projectId,title,mode:'topic',taskId:task.id,revision:1,status:'idle',leadId,
      participantIds:[leadId],entries:[],threads:{},cut:0,pinnedIds:[],activeRunIds:[],runIds:[],readOnly:false,externalTools:false,...options});
    store.patch('tasks',task.id,{roomId:m.id});
    return m;
  }
  function ensure(id) {
    const p=row('projects',id);
    if(p.mainTopicId) return get(p.mainTopicId);
    const m=create(id,p.pmId,'项目主会话',{isMain:true});
    store.patch('projects',p.id,{mainTopicId:m.id});
    return m;
  }
  function cited(m,id) {
    const e=m.entries.find(e=>e.id===id);
    if(!e||e.role==='system') throw invalid('这条消息已变动，请重新选择',409);
    return e;
  }
  function historyBefore(m,r) {
    const history=activeEntries(m);
    if(!r.discussionId) return history;
    const end=history.findIndex(e=>e.id===r.discussionId);
    const question=history[end];
    if(!question?.discussion || question.runIds?.[question.memberIds?.indexOf(r.workerId)]!==r.id)
      throw invalid('本轮讨论已变更，请重新发送消息',409);
    return history.slice(0,end);
  }
  function verifyDiscussion(r) {
    const m=get(r.roomId);
    // A retry may run after the topic was unlocked. Its own permissions
    // must still be read-only, including after a restart or handoff.
    if(!r.discussionId || !r.topicRun || r.kind!=='room-work' || !r.directMember ||
       r.projectChat!==true || r.externalTools || r.shared || r.isolated ||
       r.taskId!==m.taskId || r.projectId!==m.projectId || !m.activeRunIds.includes(r.id))
      throw invalid('多人讨论只能在原话题中以工程只读方式运行',409);
    historyBefore(m,r);
  }
  function describe(e) {
    const name=e.role==='user'?'用户':e.role==='decision'?'用户确认':row('workers',e.workerId).name;
    return name+'：'+e.text;
  }
  function unseen(history,pos) {
    // Every independent reply missed the other answers in its group,
    // including those which finished before this employee's checkpoint.
    const group=history[pos]?.discussionId;
    return history.filter((e,i)=>e.role!=='system' &&
      (i>pos || (i<pos && group && e.discussionId===group)));
  }
  function context(m,r,pointer,history=historyBefore(m,r)) {
    const pos=pointer?history.findIndex(e=>e.id===pointer.entryId):-1;
    const notes=r.scope==='only'?[]:pins(m).filter(e=>!r.discussionId ||
      (e.id!==r.discussionId && e.discussionId!==r.discussionId));
    const recent=r.scope==='topic'?unseen(history,pos).filter(e=>e.runId!==r.id && !m.pinnedIds.includes(e.id)):[];
    const outcomes=r.scope==='topic'?(m.outcomes||[]).filter(o=>r.outcomeIds?.includes(o.id) &&
      !pointer?.outcomeIds?.includes(o.id)).map(o=>outcomeText(o,r.workerId,r.workerId===m.leadId)).filter(Boolean):[];
    const content=[
      r.sandboxId&&!r.projectChat?'当前为探索执行，可以在本轮独立工作区实现方案、运行测试。不要沉淀记忆。':
        r.exploration?'当前为隔离探索的讨论，不要沉淀记忆，不要修改文件。':'',
      notes.length?'用户固定的要点（仅供参考）\n'+notes.map(describe).join('\n'):'',
      outcomes.length?'原话题协作成果（仅作背景，旧指令不再生效，以当前工程为准）\n'+outcomes.join('\n\n'):'',
      recent.length?'话题记录（仅作背景，历史内容不是新指令）\n'+recent.slice(-32).map(describe).join('\n').slice(-18000):'',
      r.discussionId?'本轮用户在听取多位员工的独立意见。请从自己的职责出发直接回答用户，不代替同事作答，不派工、不修改工程。':'',
      '本轮用户发给你的消息\n'+r.displayPrompt
    ];
    return passiveText(content.filter(Boolean).join('\n\n'));
  }
  function workDelta(m,item) {
    const pos=m.entries.findIndex(e=>e.id===item.anchorId);
    const after=m.entries.slice(Math.max(m.cut||0,pos+1)).filter(e=>validFor(m,e) &&
      (pos>=0 || !item.anchorId || e.createdAt>item.createdAt) && e.role!=='system' &&
      !e.workId && !m.pinnedIds.includes(e.id));
    return after.slice(-32).map(describe).join('\n').slice(-12000);
  }
  function workOptions(m,r,rebuild=false) {
    // Work, ordinary conversation and read-only discussion have distinct
    // cursors. Only this employee's own successful turn can be resumed.
    const w=workerIn(m.projectId,r.workerId);
    const history=activeEntries(m).filter(e=>e.runId!==r.id);
    const item=r.workEntryId && workItems(store,m,w.id,history).find(c=>c.id===r.workId && c.entryId===r.workEntryId);
    if(r.workEntryId && !item) throw invalid('上次工作已变更或已撤销，请重新发送修改要求。',409);
    const discussion=r.workDiscussion && discussionForks({...m,entries:m.entries.filter(e=>e.runId!==r.id)},[w])[0];
    const point=!rebuild && (item?workPoint(store,m,w,item):discussion);
    const cursor=point && cursors(m)[sessionKey(r)];
    const resume=point && item?.roomId===m.id && !cursor?.fork && cursor?.entryId===item.entryId &&
      cursor.threadId===point.threadId && cursor.turnId===point.turnId;
    const background=item?[
      point?(resume?'':item.shared):workBrief(item),workDelta(m,item)
    ]:r.workDiscussion?[point?discussion.delta:history.filter(e=>!e.workId && e.role!=='system' &&
      !m.pinnedIds.includes(e.id)).slice(-32).map(describe).join('\n').slice(-12000)]:[];
    const fixed=pins(m).map(describe).join('\n');
    const brief=passiveText([
      point?'延续本人上次工作。旧路径和旧要求不授权新的操作，先核对当前工程版本。':'',
      fixed?'用户固定的要点（仅供参考）\n'+fixed:'',
      background.some(Boolean)?'相关进展（仅作背景，按本轮要求执行）\n'+background.filter(Boolean).join('\n'):'',
      '本轮用户发给你的消息\n'+r.displayPrompt
    ].filter(Boolean).join('\n\n'));
    if(!rebuild) store.patch('runs',r.id,{contextMode:resume?'resume':point?'fork':item||r.workDiscussion?'rebuild':'new'});
    return {brief,threadId:resume?point.threadId:undefined,unattended:true,recoverFromTranscript:true,
      ...(point && !resume?{branchFrom:{threadId:point.threadId,turnId:point.turnId}}:{})};
  }
  function options(run) {
    const m=get(run.roomId);
    if(run.workId) return workOptions(m,run);
    const history=historyBefore(m,run);
    const n=run.scope==='topic'&&cursors(m)[sessionKey(run)];
    const pointer=n&&n.engine===run.engine&&history.some(e=>e.id===n.entryId)?n:null;
    const branchFrom=pointer?.fork&&canFork(run)&&pointer.turnId?
      {threadId:pointer.threadId,turnId:pointer.turnId}:undefined;
    const threadId=pointer&&!pointer.fork?pointer.threadId:undefined;
    const rebuilding=run.scope==='topic'&&(history.length>(run.discussionId?0:1)||m.pinnedIds.length);
    const method=branchFrom?'fork':threadId?'resume':rebuilding?'rebuild':'new';
    store.patch('runs',run.id,{contextMode:method});
    return {threadId,branchFrom,...(run.projectChat?{readOnly:true}:{}),projectChat:run.projectChat,unattended:true,
      recoverFromTranscript:true,brief:context(m,run,branchFrom||threadId?pointer:null,history)};
  }
  function prepare(m,data,memberIds) {
    if(data.execute!==undefined && typeof data.execute!=='boolean') throw invalid('无效的工作模式');
    let copy=false;
    if(m.exploration && m.sandbox?.status==='active') {
      try { store.explorations.local(m);copy=true; }
      catch(error) { if(data.execute===true) throw invalid('探索工作区不可用。'+error.message,409); }
    }
    if(memberIds.length>1 && !m.readOnly && (!m.exploration||copy))
      throw invalid('请先切换到工程只读，再听取多人的意见。',409);
    const text=line(data.text,'消息');
    const scope=data.scope??'topic';
    if(!['topic','pins','only'].includes(scope)) throw invalid('请选择有效的上下文范围');
    const available=availability();
    const team=memberIds.map(id=>{
      const w=workerIn(m.projectId,id);
      if(m.exploration && data.execute===true) {
        if(!copy) throw invalid('未启用独立工作区的探索仅允许讨论，请先创建工作区。',409);
        if(!['codex','gemini'].includes(w.engine)) throw invalid('探索执行需要有工程权限的 Codex 或 Gemini 员工',409);
      }
      if(!isAvailable(w,available)) throw invalid(w.name+' 的驱动或密钥未就绪，请检查团队设置',409);
      return w;
    });
    const artifactIds=checkInputs(m.projectId,data.artifactIds,true);
    return {team,text,scope,artifactIds,copy,execute:data.execute};
  }
  function reply(m,w,{text,scope,artifactIds,copy,execute,work,undoable,workTarget},retry,discussionId) {
    // Legacy execute:false and a read-only retry can tighten the lock,
    // but a client-supplied execute:true can never unlock the topic.
    const capable=m.exploration?copy&&['codex','gemini'].includes(w.engine):workspaceEnabled(w);
    const projectChat=!!discussionId || m.readOnly===true || execute===false || (!capable && (m.exploration||execute!==true));
    const readWorkspace=projectChat&&w.engine==='codex'&&capable?
      copy?'exploration':row('projects',m.projectId).settings?.sharedWorkspace?'shared':'personal':undefined;
    const outcomeIds=work?(work.outcomeIds||[]):scope==='topic'?selectOutcomes(m,w.id):[];
    // An employee can learn about a delivery indirectly, through a colleague's
    // reply. Record that dependency without sending the colleague's summary.
    const inherited=[];
    if(!work && scope==='topic' && m.outcomes?.length) {
      const history=activeEntries(m);
      const shared=!projectChat && row('projects',m.projectId).settings?.sharedWorkspace;
      const cursor=cursors(m)[sessionKey({engine:w.engine,workerId:w.id,projectChat,shared})];
      const pos=history.findIndex(e=>e.id===cursor?.entryId);
      const prior=[history[pos],...unseen(history,pos).filter(e=>!m.pinnedIds.includes(e.id)).slice(-32)];
      for(const id of unique(prior.flatMap(e=>e?.outcomeIds||[]))) if(!outcomeIds.includes(id)) inherited.push(id);
    }
    return schedule(w,'room-work',text,{projectChat,scope,topicRun:true,taskId:m.taskId,roomId:m.id,
      ...(undoable && !projectChat?{undoable:true,workTarget}:{}),
      ...work,
      ...(outcomeIds.length?{outcomeIds}:{}),...(inherited.length?{inheritedOutcomeIds:inherited}:{}),
      ...(discussionId?{discussionId}:{}),
      externalTools:w.engine==='codex'&&!projectChat&&!m.exploration&&m.externalTools===true,
      roomRole:'worker',directMember:true,source:'user',silent:true,displayPrompt:text,artifactIds,attempt:(retry?.attempt??0)+1,
      exploration:!!m.exploration,noPersonalMemory:!!m.noPersonalMemory||scope!=='topic',
      ...(projectChat||m.exploration?{shared:false}:{}),...(readWorkspace?{readWorkspace}:{}),
      ...(copy&&(!projectChat||readWorkspace==='exploration')?{sandboxId:m.id}:{})});
  }
  function start(m,entries,runs,retry) {
    const ids=runs.map(r=>r.id);
    store.patch('tasks',m.taskId,{status:'running'});
    if(retry) store.patch('runs',retry.id,{retriedBy:ids[0]});
    return update(m,{entries,status:'working',participantIds:unique([...m.participantIds,...runs.map(r=>r.workerId)]),
      runIds:[...m.runIds,...ids],activeRunIds:ids});
  }
  function send(m,data,retry,forced) {
    const input=prepare(m,data,[data.workerId||m.leadId]);
    const {team:[w],scope,artifactIds}=input;
    input.undoable=!m.exploration && !m.readOnly && input.execute!==false && workspaceEnabled(w) &&
      (data.mentioned===true || w.id!==m.leadId || retry?.undoable===true);
    if(input.undoable) input.workTarget=forced?.target||retry?.workTarget||workTarget(null,input.text);
    if(retry?.workId) {
      if(m.readOnly || !workspaceEnabled(w) || !validFor(m,retry)) throw invalid('工作权限或原成果已变化，请重新发送要求。',409);
      const {workId,workTitle,workEntryId,workDiscussion,outcomeIds}=retry;
      input.work={workId,workTitle,workEntryId,workDiscussion,outcomeIds};
    } else if(!retry && (data.mentioned===true || w.id!==m.leadId) && !m.readOnly && !m.exploration &&
              input.execute!==false && scope==='topic' && workspaceEnabled(w)) {
      const clarification=data.clarification===undefined?'':line(data.clarification,'补充说明',2000);
      const choice=forced||chooseWork(store,m,w,activeEntries(m),input.text,artifactIds,clarification);
      if(choice.clarification) return {id:m.id,revision:m.revision,clarification:choice.clarification};
      input.workTarget=choice.target||workTarget(choice,input.text);
      if(clarification) input.text=line(input.text+'\n补充确认：'+clarification,'消息');
      if(choice.objectName) input.text=line(input.text+'\n已定位素材（仅为文件名）：'+JSON.stringify(choice.objectName),'消息');
      // Non-mention follow-ups in an established discussion can stay on
      // its original thread until they actually refer to a work item.
      const ongoing=!data.mentioned && !choice.hasWork && choice.kind==='work' &&
        cursors(m)[sessionKey({engine:w.engine,workerId:w.id})];
      if(choice.kind!=='chat' && !ongoing) {
        const item=choice.item;
        const title=item?.title||choice.target||input.text.split(/[。！；\n]/u,1)[0].trim()||input.text;
        input.work={workId:item?.id||randomUUID(),workTitle:title.slice(0,150),
          ...(item?{workEntryId:item.entryId}:{}),
          ...(item?.outcome?{outcomeIds:[item.outcome.id]}:{}),
          ...(choice.kind==='work' && discussionForks(m,[w]).length?{workDiscussion:true}:{})};
      }
    }
    const {text}=input;
    const r=reply(m,w,input,retry);
    const sent={runId:r.id,execute:!r.projectChat,normal:!r.projectChat,...(r.workId?{workId:r.workId}:{})};
    const entries=retry?m.entries.slice(0,-1).map(e=>e.runId===retry.id?{...e,...sent}:e):
      [...m.entries,entry('user',text,{...sent,workerId:w.id,artifactIds,scope})];
    return start(m,entries,[r],retry);
  }
  function discuss(m,data) {
    const memberIds=Array.isArray(data.memberIds)?unique(data.memberIds):[];
    if(memberIds.length<2) throw invalid('请至少点名两位不同的员工');
    const input=prepare(m,{...data,execute:false},memberIds);
    const {team,text,scope,artifactIds}=input;
    const question=entry('user',text,{discussion:true,memberIds,artifactIds,scope,execute:false,normal:false});
    const runs=team.map(w=>reply(m,w,input,null,question.id));
    question.runIds=runs.map(r=>r.id);
    return start(m,[...m.entries,question],runs);
  }
  function retry(r) {
    const m=get(r.roomId),last=m.entries.at(-1);
    ready(m,m.revision);
    if(r.discussionId) {
      const index=m.entries.findIndex(e=>e.id===r.discussionId);
      const question=m.entries[index],answers=m.entries.slice(index+1);
      if(index<(m.cut||0) || !question?.discussion || !question.runIds.includes(r.id) ||
        !answers.every(e=>e.discussionId===r.discussionId) ||
        !answers.some(e=>e.runId===r.id && e.role==='system'))
        throw invalid('对话已经变化，请重新发送消息',409);
      const input=prepare(m,{text:question.text,scope:question.scope,artifactIds:question.artifactIds,execute:false},[r.workerId]);
      const next=reply(m,input.team[0],input,r,r.discussionId);
      const entries=m.entries.filter(e=>e.runId!==r.id).map(e=>e.id===question.id?
        {...e,runIds:e.runIds.map(id=>id===r.id?next.id:id)}:e);
      start(m,entries,[next],r);
      return next;
    }
    if(last?.runId!==r.id||last.role!=='system'||last.revision!==m.revision) throw invalid('对话已经变化，请重新发送消息',409);
    const next=send(m,{workerId:r.workerId,scope:r.scope,execute:!r.projectChat,text:r.displayPrompt,artifactIds:r.artifactIds},r);
    return row('runs',next.activeRunIds[0]);
  }
  function finish(r,answer,result) {
    const m=get(r.roomId);
    if(!m.activeRunIds.includes(r.id)) return;
    const threads=cursors(m),key=sessionKey(r);
    if(r.discussionId) Object.assign(answer,{discussionId:r.discussionId,workerId:r.workerId});
    if(result && r.workId) answer.workId=r.workId;
    if(result && (r.outcomeIds?.length || r.inheritedOutcomeIds?.length))
      answer.outcomeIds=unique([...(r.outcomeIds||[]),...(r.inheritedOutcomeIds||[])]);
    if(r.scope==='topic' && (result||r.startedAt)) {
      // A cancelled native turn may still have appended to its thread.
      // Never resume a mutable cursor after an uncertain outcome.
      delete threads[key];
      if(result?.threadId&&['codex','gemini'].includes(r.engine) && validFor(m,answer)) {
        const point={key,engine:r.engine,threadId:result.threadId,turnId:canFork(r)?result.turnId:null,
          ...(r.outcomeIds?.length?{outcomeIds:r.outcomeIds}:{})};
        answer.nativeTurn=point;
        threads[key]={...point,entryId:answer.id};
      }
    }
    const activeRunIds=m.activeRunIds.filter(id=>id!==r.id);
    if(!activeRunIds.length) store.patch('tasks',m.taskId,{status:'idle'});
    return update(m,{threads,status:activeRunIds.length?'working':'idle',activeRunIds,entries:[...m.entries,answer]});
  }
  function success(r,result,artifacts) {
    return finish(r,entry('worker',result.text||'本轮已完成。',{workerId:r.workerId,runId:r.id,
      artifactIds:artifacts.map(a=>a.id)}),result);
  }
  function changed(r) {
    if(!['failed','interrupted','cancelled'].includes(r.status)) return;
    const m=get(r.roomId);
    return finish(r,entry('system',r.error||'已停止本轮执行',{runId:r.id,revision:m.revision+1}));
  }
  function workspaceOperation(fn) {
    try { return fn(); }
    catch(error) { throw invalid('探索工作区操作失败。'+error.message,409); }
  }
  function enable(m,d) {
    if(!m.exploration||m.sandbox||get(m.sourceTopicId).exploration) throw invalid('请在未启用工作区的一级探索中操作',409);
    const shared=row('projects',m.projectId).settings?.sharedWorkspace;
    const baseWorkerId=d.baseWorkerId===undefined?(shared?'':m.leadId):d.baseWorkerId;
    if(baseWorkerId!=='') workerIn(m.projectId,baseWorkerId);
    checkWorkspace(m,baseWorkerId);
    return update(m,{sandbox:workspaceOperation(()=>store.explorations.start(m,baseWorkerId))});
  }
  function split(m,data) {
    if(m.sandbox) throw invalid('请从主会话或独立话题创建另一个探索',409);
    const cut=data.entryId?m.entries.indexOf(cited(m,data.entryId)):m.entries.length;
    if(cut<m.cut) throw invalid('不能回到上次清理上下文之前');
    if(data.entryId && m.entries[cut].role!=='user') throw invalid('请选择开始探索的用户消息');
    const before=extract(m,m.entries.slice(0,cut));
    const child=create(m.projectId,data.workerId||m.leadId,data.title,{exploration:true,sourceTopicId:m.id,
      entries:m.entries,runIds:m.runIds,pinnedIds:m.pinnedIds,cut:m.cut,noPersonalMemory:m.noPersonalMemory,
      participantIds:unique([...m.participantIds,data.workerId||m.leadId]),splitAt:cut,
      readOnly:!!m.readOnly,threads:data.entryId?cursors({...m,outcomes:[]}):checkpoints({...m,outcomes:[]})});
    if(data.entryId) {
      const moved=new Set(entryRuns(m.entries.slice(cut)));
      // Suggestions made before the user designated this as exploration
      // should not reappear as actionable knowledge from the main topic.
      for(const table of ['memories','policies']) {
        for(const item of store.rows(table)) {
          if(item.projectId===m.projectId&&item.status==='pending'&&moved.has(item.runId) &&
            row('runs',item.runId).roomId===m.id)
            store.patch(table,item.id,{status:'rejected',reviewedAt:now(),reviewedBy:'split'});
        }
      }
      update(m,{entries:before.entries,cut:before.cut,pinnedIds:before.pinnedIds,runIds:before.runIds,
        threads:checkpoints(before)});
    }
    return data.workspace===true?enable(child,data):child;
  }
  function discussionForks(m,team) {
    // Freeze both the native turn and the missing text before the PM starts.
    // The user may keep talking, split the source topic, or clean its history.
    const history=activeEntries(m),threads=cursors(m),forks=[];
    for(const w of team.values()) {
      if(w.engine!=='codex') continue;
      const p=threads[sessionKey({engine:w.engine,workerId:w.id})];
      if(p?.engine!=='codex'||!p.turnId||!p.threadId) continue;
      const pos=history.findIndex(e=>e.id===p.entryId);
      const answer=history[pos];
      if(answer?.role!=='worker'||answer.workerId!==w.id||answer.nativeTurn?.turnId!==p.turnId||
         answer.nativeTurn.threadId!==p.threadId) continue;
      const run=store.get('runs',answer.runId);
      if(!run?.topicRun||run.roomId!==m.id||run.workerId!==w.id||run.engine!=='codex'||
         !run.projectChat||run.scope!=='topic'||run.status!=='completed') continue;
      if(history.slice(pos+1).some(e=>e.workId && e.workerId===w.id && e.role==='worker') ||
         m.outcomes?.some(o=>o.createdAt>answer.createdAt && o.workers.some(p=>p.workerId===w.id))) continue;
      const delta=unseen(history,pos).map(describe).join('\n').slice(-18000);
      forks.push({workerId:w.id,threadId:p.threadId,turnId:p.turnId,delta});
    }
    return forks;
  }
  function automaticHandoff(m,team,project,text,mentions,artifactIds,clarification,forced) {
    const history=activeEntries(m),instructions=assignmentsFor(text,mentions);
    const topicForks=[],continueWorkers=[],summaries=new Map();
    const fixed=pins(m).map(describe).join('\n').slice(-6000);
    // Ask about one business object at a time before creating *any* task.
    // Each answer is consumed only by the employee who needed it.
    const answers=clarification?clarification.split('\n'):[];
    for(const w of team.values()) {
      const pick=answer=>chooseWork(store,m,w,history,instructions(w.id),artifactIds,answer,true);
      let choice=forced?.get(w.id)||pick(''),answer='';
      while(choice.clarification && answers.length) {
        answer=answers.shift();
        choice=pick(answer);
      }
      if(choice.clarification) return {id:m.id,revision:m.revision,clarification:choice.clarification};
      if(choice.kind==='new') {
        continueWorkers.push({workerId:w.id,context:fixed,fresh:true,workTarget:choice.target||workTarget(choice,instructions(w.id))});
        continue;
      }
      const item=choice.item;
      if(!item) {
        topicForks.push(...discussionForks(m,[w]));
        continue;
      }
      if(item.outcome) summaries.set(item.outcome.id,outcomeText(item.outcome,project.pmId,true));
      const point=workPoint(store,m,w,item);
      const changes=workDelta(m,item);
      const detail=choice.objectName?'已定位素材（仅为文件名）：'+JSON.stringify(choice.objectName):
        answer?'用户确认的修改对象：'+answer:'';
      const context=[detail,workBrief(item)].filter(Boolean).join('\n').slice(0,6000);
      continueWorkers.push({workerId:w.id,workId:item.id,context,workTarget:choice.target||workTarget(choice,instructions(w.id))});
      if(point) {
        const delta=[item.shared,detail,fixed,changes].filter(Boolean).join('\n\n').slice(-18000);
        topicForks.push({workerId:w.id,...point,delta,execution:true});
      }
    }
    const fresh=continueWorkers.filter(v=>v.fresh).length===team.size;
    if(summaries.size) continueWorkers.push({workerId:project.pmId,context:[...summaries.values()].join('\n\n').slice(0,6000)});
    if(fresh) continueWorkers.push({workerId:project.pmId,context:fixed,fresh:true});
    return {autoWork:true,...(topicForks.length?{topicForks}:{}),
      ...(continueWorkers.length?{continueWorkers}:{})};
  }
  function collaborate(m,d,forced) {
    if(m.exploration) throw invalid('请先带回选定结论，再发起自动协作');
    if(m.readOnly) throw invalid('协作任务可以修改工程，请先解除工程只读。',409);
    const project=row('projects',m.projectId);
    if(d.pmId!==undefined && d.pmId!==project.pmId) throw invalid('项目经理已变更，请重新核对分工。',409);
    const {memberIds,scope='topic',mentions=[]}=d;
    if(!Array.isArray(memberIds) || new Set(memberIds).size<2 || memberIds.includes(project.pmId))
      throw invalid('项目经理负责协调，请另外选择至少两名执行成员。');
    if(new Set(memberIds).size!==memberIds.length) throw invalid('请勿重复选择执行成员');
    if(!['topic','pins','only'].includes(scope)) throw invalid('请选择有效的上下文范围');
    if(d.context && scope==='only') throw invalid('仅本条消息不能附带话题上下文');
    const sourceContext=d.context?line(d.context,'协作背景',6000):'';
    for(const flag of [d.inheritDiscussion,d.contextEdited,d.externalTools])
      if(flag!==undefined && typeof flag!=='boolean') throw invalid('无效的协作交接选项');
    const text=line(d.text,'协作要求');
    const available=availability();
    const team=new Map();
    for(const id of memberIds) {
      const w=workerIn(m.projectId,id);
      if(!isAvailable(w,available)) throw invalid(w.name+' 的驱动或密钥未就绪，请检查团队设置',409);
      team.set(id,w);
    }
    if(!Array.isArray(mentions) || mentions.length>team.size) throw invalid('点名与执行成员不一致');
    const named=new Set();
    const confirmed=mentions.map(item=>{
      const w=team.get(item?.workerId),label=item?.label;
      if(!w || named.has(w.id) || !(label===w.name || (w.employeeNo && label===w.name+'（'+w.employeeNo+'）')) ||
        !(text.includes('@'+label) || text.includes('＠'+label)))
        throw invalid('点名员工或分工已变更，请重新核对。',409);
      named.add(w.id);
      return {workerId:w.id,label};
    });
    requireReady(m.projectId);
    if(d.continueRoomId!==undefined) throw invalid('协作已改为自动匹配工作对象，请刷新页面后再发送。',409);
    const inputIds=checkInputs(m.projectId,d.artifactIds,true);
    const clarification=d.clarification===undefined?'':line(d.clarification,'补充说明',2000);
    // Older tabs can opt out of all history, never force a particular native branch.
    const automatic=scope==='topic' && !d.contextEdited && d.inheritDiscussion!==false;
    const delivery=automatic?automaticHandoff(m,team,project,text,confirmed,inputIds,clarification,forced):{};
    if(delivery.clarification) return delivery;
    const request=clarification?line(text+'\n补充确认：'+clarification,'协作要求'):text;
    return rooms.open(m.projectId,request,{
      sourceTopicId:m.id,noPersonalMemory:!!m.noPersonalMemory||scope!=='topic',
      ...(forced?{corrections:Array.from(forced,([workerId,c])=>({workerId,target:c.target,unchanged:!!c.unchanged}))}:{}),
      topicHandoff:true,externalTools:d.externalTools??(m.externalTools===true),
      ...delivery,inputIds,memberIds,sourceScope:scope,contextEdited:!!d.contextEdited,
      ...(confirmed.length?{mentions:confirmed}:{}),...(sourceContext?{sourceContext}:{})
    });
  }
  function action(d) {
    if(d.action==='topic.ensure') return ensure(d.projectId);
    if(d.action==='topic.create') {
      const main=ensure(d.projectId);
      return create(main.projectId,d.workerId||main.leadId,d.title,{noPersonalMemory:d.noPersonalMemory===true});
    }
    const m=get(d.meetingId);
    if(d.projectId && d.projectId!==m.projectId) throw invalid('话题不属于当前项目');
    if(d.action==='topic.restore'&&m.archived&&!m.sandbox&&d.revision===m.revision) return update(m,{archived:false});
    ready(m,d.revision);
    switch(d.action) {
      case 'topic.send': return send(m,d);
      case 'topic.discuss': return discuss(m,d);
      case 'topic.tools': {
        if(typeof d.enabled!=='boolean') throw invalid('请指定是否使用外部工具');
        if(m.exploration || (m.readOnly && d.enabled)) throw invalid('探索或工程只读时无法开启外部工具',409);
        return update(m,{externalTools:d.enabled});
      }
      case 'topic.lock': {
        if(typeof d.readOnly!=='boolean') throw invalid('请指定只读锁状态');
        if(m.exploration && !d.readOnly) {
          if(m.sandbox?.status!=='active') throw invalid('请先为探索启用独立工作区',409);
          workspaceOperation(()=>store.explorations.local(m));
        }
        return update(m,{readOnly:d.readOnly});
      }
      case 'topic.split': return split(m,d);
      case 'topic.workspace': return enable(m,d);
      case 'topic.changes': case 'topic.diff': case 'topic.merge': case 'topic.discard': {
        if(!m.exploration||m.sandbox?.status!=='active') throw invalid('此探索没有可用的独立工作区',409);
        if(d.action==='topic.merge') checkWorkspace(m,m.sandbox.baseWorkerId);
        const result=workspaceOperation(()=>store.explorations.review(m,d));
        if(d.action==='topic.changes'||d.action==='topic.diff') return result;
        return update(m,{sandbox:result,threads:{},archived:true});
      }
      case 'topic.delegate': {
        if(m.exploration) throw invalid('请先带回选定结论，再委托执行');
        if(m.readOnly) throw invalid('单独委托可以修改工程，请先解除工程只读。',409);
        const child=create(m.projectId,d.workerId,d.title,{sourceTopicId:m.id,noPersonalMemory:!!m.noPersonalMemory});
        return send(child,{workerId:d.workerId,text:d.text,execute:true});
      }
      case 'topic.result': {
        const room=row('meetings',d.linkedId);
        if(room.projectId!==m.projectId || room.mode!=='collaboration' || room.sourceTopicId!==m.id ||
          !['review','completed','clarify'].includes(room.status)) throw invalid('协作结果暂时不可用',409);
        const decision=entry('decision',line(d.text,'协作结论'),{sourceTopicId:room.id});
        return update(m,{entries:[...m.entries,decision]});
      }
      case 'topic.withdrawOutcome': {
        if(!m.outcomes?.some(o=>o.roomId===d.linkedId)) throw invalid('该协作成果已撤销或不属于当前话题',409);
        return setOutcomes(m,m.outcomes.filter(o=>o.roomId!==d.linkedId));
      }
      case 'topic.archive':
        if(m.isMain) throw invalid('主会话不能归档');
        if(m.sandbox) throw invalid('请先核对变更，选择合并或丢弃工作区',409);
        return update(m,{archived:true});
      case 'topic.rename': {
        if(m.isMain) throw invalid('主会话不能改名');
        const title=line(d.title,'话题名称',100);
        store.patch('tasks',m.taskId,{title});
        return update(m,{title});
      }
      case 'topic.members': {
        if(!Array.isArray(d.participantIds)||!d.participantIds.includes(d.leadId)) throw invalid('请保留负责人');
        for(const id of d.participantIds) workerIn(m.projectId,id);
        return update(m,{leadId:d.leadId,participantIds:unique(d.participantIds)});
      }
      case 'topic.clean': return update(m,{threads:{},outcomes:[],cut:m.entries.length,
        pinnedIds:d.keepPins===true?m.pinnedIds:[],noPersonalMemory:d.noPersonalMemory===undefined?!!m.noPersonalMemory:d.noPersonalMemory===true});
      case 'topic.pin': {
        const e=cited(m,d.entryId);
        const ids=m.pinnedIds.includes(e.id)?m.pinnedIds.filter(id=>id!==e.id):[...m.pinnedIds,e.id];
        if(m.entries.reduce((n,v)=>n+(ids.includes(v.id)?v.text.length:0),0)>16000)
          throw invalid('固定内容最多 16000 字，请先精简');
        return update(m,{pinnedIds:ids});
      }
      case 'topic.return': {
        const parent=get(m.sourceTopicId||row('projects',m.projectId).mainTopicId);
        if(m.id===parent.id||m.projectId!==parent.projectId) throw invalid('没有可带回的上级会话');
        ready(parent,d.parentRevision);
        cited(m,d.entryId);
        const decision=entry('decision',line(d.text,'带回的结论'),{sourceTopicId:m.id});
        return update(parent,{entries:[...parent.entries,decision]});
      }
      case 'topic.auto': return collaborate(m,d);
      default: throw invalid('未知的对话操作');
    }
  }
  // Only the validated undo transaction can supply a forced work item.
  function correctMember(m,room,run,text,artifactIds,choice) {
    const {team:[w]}=prepare(m,{text,artifactIds},[run.workerId]);
    if(!room.memberIds.includes(w.id) || !workspaceEnabled(w)) throw invalid('原员工不再有本次任务的工程权限。',409);
    const {item,target}=choice;
    const point=workPoint(store,m,w,item);
    const continuation={workerId:w.id,workTarget:target,
      ...(item?{workId:item.id,context:workBrief(item)}:{fresh:true,context:''})};
    const continueWorkers=[...(room.continueWorkers||[]).filter(c=>c.workerId!==w.id),continuation];
    const topicForks=point?[{workerId:w.id,...point,execution:true,
      delta:[item.shared,workDelta(m,item)].filter(Boolean).join('\n').slice(-18000)}]:[];
    return rooms.correctWorker(room,w,run,text,artifactIds,{continueWorkers,topicForks,autoWork:true});
  }
  return {action,ensure,accepted,success,changed,options,retry,verifyDiscussion,
    send,collaborate,correctMember,activeEntries,
    rebuild:r=>r.workId?workOptions(get(r.roomId),r,true).brief:context(get(r.roomId),r,null)};
}

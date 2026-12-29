import {createHash,randomUUID} from 'node:crypto';
import {assignmentsFor,chooseWork,workTarget} from './topic-work.mjs';
import {workspaceEnabled} from './providers.mjs';

const now=()=>new Date().toISOString();
const normalize=s=>s.normalize('NFKC').replaceAll('\\','/').toLowerCase();
const production=r=>r.roomRole==='worker' && ['room-work','art'].includes(r.kind);
const requestText=text=>text.split(/\n(?:补充确认|已定位素材（仅为文件名）|用户纠正)：/u,1)[0];
const corrected=(request,target)=>requestText(request)+'\n用户纠正：这次的正确修改对象是「'+target+'」。'+
  '仅沿用原要求中的操作，原先指错的对象和路径作废。请先核对当前文件，无法确定时先询问。';

export function createWorkUndo({store,row,line,invalid,topics,rooms,checkWorkspace,live,active,stop}) {
  function reject(text='工作状态已变化，请重新核对。') {throw invalid(text,409);}
  function inspect(runs,dryRun,expectedVersion) {
    try {return store.undoWork(runs,{dryRun,includeVersion:true,expectedVersion});}
    catch(error) {
      if(error.code==='undo-unavailable') reject(error.message);
      throw error;
    }
  }

  // A correction may choose a confirmed name or a real workspace file, but
  // never a client-supplied session, checkpoint, run path or artifact path.
  function resolve(m,ids,text,mentions,history,files,request) {
    const choices=new Map();
    // Members added in the confirmation dialog may not have an original
    // mention. Resolve labels against the actual roster, including numbers.
    const labels=ids.flatMap(id=>{
      const w=row('workers',id);
      return [w.name,...(w.employeeNo?[w.name+'（'+w.employeeNo+'）']:[])].map(label=>({label,workerId:id}));
    }).sort((a,b)=>b.label.length-a.label.length);
    const named=new Set();
    if(ids.length>1) for(const part of text.split(/[@＠]/u).slice(1)) {
      const label=labels.find(c=>part.startsWith(c.label));
      if(!label || labels.some(c=>c.label===label.label && c.workerId!==label.workerId))
        reject('请核对点名的员工。同名时请写上工号。');
      named.add(label.workerId);
    }
    const forWorker=assignmentsFor(text,labels);
    const shared=!!row('projects',m.projectId).settings?.sharedWorkspace;
    const lists=new Map();
    let resolved=false;
    for(const id of ids) {
      if(named.size && !named.has(id)) continue;
      const w=row('workers',id),target=forWorker(id);
      const value=normalize(target);
      if(!value || /^(?:[a-z]:|\/)|(?:^|\/)\.\.?(?:\/|$)|[\x00-\x1f]/u.test(value))
        reject('请填写工程内的对象名称或相对文件名。');
      const choice=history?chooseWork(store,m,w,topics.activeEntries(m),'修改 '+target,[],'',true,true):{};
      if(choice.clarification) reject(choice.clarification.question);
      let file;
      if(!choice.item && workspaceEnabled(w)) {
        const workerId=shared?undefined:id;
        if(!lists.has(workerId)) {
          // Validate against the workspace that will exist after the undo.
          const names=new Set(store.workspaceFiles(m.projectId,{workerId}).map(f=>f.name));
          for(const f of files) if(f.shared===shared && (shared||f.workerId===id)) {
            if(f.change==='created') names.delete(f.name);
            if(f.change==='deleted') names.add(f.name);
          }
          lists.set(workerId,[...names]);
        }
        const all=lists.get(workerId);
        file=all.find(f=>normalize(f)===value);
        if(!file) {
          const matches=all.filter(f=>normalize(f).split('/').at(-1)===value);
          if(matches.length>1) reject('有多个同名文件，请填写包含目录的文件名。');
          file=matches[0];
        }
      }
      const found=!!(choice.item||file);
      if(!found && (ids.length===1 || named.size)) reject('没有找到「'+target+'」，请填写明确的对象名或工程内的文件名。');
      resolved ||= found;
      choices.set(id,{...choice,kind:choice.item?'match':'new',target:(file||target).slice(0,150),
        objectName:choice.objectName||file});
    }
    if(!resolved) reject('没有找到要改的对象，请填写具体名称或文件名。');
    // A named deliverable belonging to just one employee does not replace
    // everybody else's assignment in a whole-team redo.
    const owners=named.size?[...named]:[...choices].filter(([,c])=>c.item).map(([id])=>id);
    const scoped=ids.length>1 && owners.length && owners.length<ids.length;
    if(scoped) {
      const original=assignmentsFor(request,mentions);
      for(const id of ids) if(!owners.includes(id)) {
        const w=row('workers',id),instruction=original(id);
        const choice=history?chooseWork(store,m,w,topics.activeEntries(m),instruction,[],'',true,true):{};
        choices.set(id,{...(choice.item?choice:{kind:'new'}),unchanged:true,target:workTarget(choice,instruction)});
      }
    }
    return {choices,owners:scoped?owners.map(id=>row('workers',id).name).join('、'):''};
  }

  function retract(m,room,ids,member) {
    const team=room.id!==m.id;
    const old=team && m.outcomes?.find(o=>o.roomId===room.id &&
      o.workers.some(w=>room.entries.some(e=>e.id===w.entryId && ids.has(e.runId))));
    const outcomes=old?m.outcomes.filter(o=>o!==old):m.outcomes;
    if(old && member) {
      const workers=old.workers.filter(w=>w.workerId!==member).map(w=>({...w,workId:w.workId||old.id}));
      if(workers.length) outcomes.push({...old,id:randomUUID(),workers,shared:'',summary:'部分工作已撤销，仅保留其他成员的交付。'});
    }
    let changed=false;
    const affected=new Set();
    const entries=m.entries.map(e=>{
      if(!team && ids.has(e.runId)) {
        changed=true;
        if(e.workId) affected.add(e.workId);
        return {...e,undone:true,nativeTurn:undefined};
      }
      if((old && e.outcomeIds?.includes(old.id)) || (team && e.sourceTopicId===room.id)) {
        changed=true;
        return {...e,invalidated:true,nativeTurn:undefined};
      }
      // Ordinary conversation may have read a withdrawn reply indirectly.
      // Independent work on other objects has its own isolated context.
      if(changed && e.role==='worker' && !e.workId) return {...e,invalidated:true,nativeTurn:undefined};
      if(affected.has(e.workId) && e.nativeTurn) return {...e,nativeTurn:undefined};
      return e;
    });
    if(!changed && !old) return m;
    const visible=new Set(entries.filter(e=>!e.undone && !e.invalidated).map(e=>e.id));
    const checkpoints=new Set(entries.filter(e=>e.nativeTurn).map(e=>e.id));
    const threads=Object.fromEntries(Object.entries(m.threads).filter(([,v])=>visible.has(v.entryId) && checkpoints.has(v.entryId)));
    return store.patch('meetings',m.id,{entries,threads,outcomes,pinnedIds:m.pinnedIds.filter(id=>visible.has(id)),
      revision:m.revision+1,updatedAt:now()});
  }

  function withdrawRoom(room,ids,member) {
    rooms.preserveAcceptance(room);
    const removed=new Set(store.rows('artifacts').filter(a=>ids.has(a.runId)).map(a=>a.id));
    const keep=list=>(list||[]).filter(id=>!removed.has(id));
    const entries=room.entries.map((e,index)=>{
      if(index<(room.undoStart||0)) return e;
      if(ids.has(e.runId)) return {...e,undone:true,superseded:true,nativeTurn:undefined};
      if(e.role==='coordinator'||e.verdict||e.text==='已验收本次交付。') return {...e,superseded:true};
      return e;
    });
    entries.push({role:'system',id:randomUUID(),createdAt:now(),artifactIds:[],
      text:member?'已撤销 '+row('workers',member).name+' 的本轮工作。':'已撤销本轮协作的修改。'});
    const task=row('tasks',room.taskId);
    store.patch('tasks',task.id,{status:'waiting',archivedAt:null,
      items:task.items.map(i=>ids.has(i.runId)?{...i,undone:true}:i)});
    const resultArtifactIds=keep(room.resultArtifactIds);
    return store.patch('meetings',room.id,{status:'clarify',entries,revision:room.revision+1,updatedAt:now(),
      resultArtifactIds,candidateIds:[...new Set([...resultArtifactIds,...keep(room.candidateIds)])],
      inputIds:keep(room.inputIds),reviews:{},reviewerIds:[],deliveryType:null,activeRunIds:[],
      pendingCoordination:false,singleRound:false,followUp:false,threads:{},topicForks:undefined,corrections:undefined,
      continueWorkers:room.continueWorkers?.filter(v=>member && v.workerId!==member && room.memberIds.includes(v.workerId))});
  }

  return function action(d) {
    const room=row('meetings',d.meetingId),single=room.mode==='topic';
    if(!d.projectId || room.projectId!==d.projectId || room.revision!==d.revision ||
       (single?d.workerId!==undefined:room.mode!=='collaboration'||!room.topicHandoff||d.runId!==undefined)) reject();
    const m=single?room:row('meetings',room.sourceTopicId);
    if(m.mode!=='topic'||m.projectId!==room.projectId||m.archived||m.exploration||room.archived) reject();
    if(m.readOnly) reject('请先解除来源话题的工程只读。');
    if(room.needsCheck||room.adjustmentId||room.stoppingIds?.length) reject('请先等任务调整完成，核对执行记录。');
    const member=d.workerId;
    if(!single && member!==undefined && (typeof member!=='string'||!member)) reject();
    if(single && !room.runIds.includes(d.runId)) reject();
    const all=(single?[...new Set([d.runId,...room.activeRunIds])]:room.runIds).map(id=>row('runs',id));
    const selected=all.filter(r=>!r.undone && (!r.superseded || r.status==='completed') && !r.retriedBy && production(r) &&
      (single?r.id===d.runId:r.undoBatch===(room.undoBatch||room.id) && (!member||r.workerId===member)));
    if(!selected.length || selected.some(r=>!r.undoable||r.roomId!==room.id||r.taskId!==room.taskId||
      r.projectId!==m.projectId||!!r.topicRun!==single||r.projectChat||r.sandboxId||r.recoveryError||r.unconfirmed)) reject();
    if(single && !room.entries.slice(room.cut).some(e=>e.runId===d.runId && !e.undone)) reject();
    const liveRuns=all.filter(r=>active.has(r.status)||live.has(r.id));
    if(liveRuns.some(r=>r.roomId!==room.id||r.projectId!==m.projectId||r.taskId!==room.taskId||r.adjustment)) reject();
    const running=!!(liveRuns.length||room.pendingCoordination);
    if(single && running && !liveRuns.every(r=>r.id===d.runId)) reject('请先等待本轮对话结束。');
    // Dispatch order can differ from publication order. Worker replies are
    // appended by the same transaction that commits their file versions.
    const positions=new Map(room.entries.filter(e=>e.role==='worker').map((e,i)=>[e.runId,i]));
    const done=selected.filter(r=>r.status==='completed').sort((a,b)=>positions.get(a.id)-positions.get(b.id));
    const last=selected.at(-1);
    const request=single||member?last.displayPrompt:room.entries.slice(room.undoStart||0).filter(e=>e.role==='user' &&
      !e.informational && !e.superseded && !e.memberCorrection && e.text!=='已验收本次交付。').map(e=>e.text).join('\n');
    if(!request) reject('找不到本次的原要求。');
    if(!running) {
      if(m.activeRunIds.length) reject('请等待来源话题的回答结束。');
      for(const id of new Set(selected.map(r=>r.shared?undefined:r.workerId))) checkWorkspace(m,id);
    }
    const plan=running?{files:[],conflicts:[]}:inspect(done,true);
    const token=createHash('sha256').update(JSON.stringify([m.id,m.revision,room.id,room.revision,room.status,member,
      room.entries.at(-1)?.id,running,plan.version,plan.conflicts,selected.map(r=>[r.id,r.status,r.undoProof])])).digest('hex');
    if(d.action!=='work.preview' && d.token!==token) reject('预览已过期，请重新核对。');
    if(d.action==='work.stop') {
      if(!running) reject();
      if(!single) {
        const idle=!liveRuns.length;
        store.patch('meetings',room.id,{undoStopping:!idle,pendingCoordination:false,followUp:false,
          ...(idle?{status:'clarify',activeRunIds:[],interruptedWork:true}:{})});
        if(idle) store.patch('tasks',room.taskId,{status:'waiting'});
      }
      for(const r of liveRuns) if(active.has(r.status)) stop(r.id);
      return {id:room.id,revision:row('meetings',room.id).revision};
    }
    if(d.action==='work.preview') return {files:plan.files,conflicts:plan.conflicts,running,token,request,...(single||member?{workerId:last.workerId}:{})};
    if(running) reject('请先暂停本次工作。');
    const conflict=names=>{if(names.length) reject('以下文件后来有过修改或无法安全分离，整批均未撤销。请核对 '+names.join('、'));};
    conflict(plan.conflicts);
    const correct=d.action==='work.correct';
    const ids=new Set(selected.map(r=>r.id));
    const source=retract(m,room,ids,member);
    const next=single?source:withdrawRoom(room,ids,member);
    const scope=single?last.scope:room.sourceScope||'topic';
    let choices,text;
    if(correct) {
      const target=line(d.target,'正确的修改对象',500);
      if(selected.some(r=>!!r.shared!==!!row('projects',m.projectId).settings?.sharedWorkspace)) reject('工程工作区已切换，请重新核对后发送。');
      const match=resolve(source,single||member?[last.workerId]:room.memberIds,target,room.mentions||[],scope==='topic' && (single||room.autoWork),plan.files,request);
      choices=match.choices;
      text=match.owners?requestText(request)+'\n用户纠正：仅将 '+match.owners+' 的修改对象改为「'+target+'」，其他成员按原分工执行，勿改动指错的对象。':
        corrected(request,target);
    }
    // All operations run inside the studio's transaction. File restoration
    // also registers a rollback in case input checks or scheduling fail.
    conflict(inspect(done,false,plan.version).conflicts);
    for(const id of ids) store.patch('runs',id,{undone:true,undoneAt:now(),superseded:true});
    for(const table of ['memories','policies']) {
      for(const v of store.rows(table)) if(ids.has(v.runId) && v.status==='pending')
        store.patch(table,v.id,{status:'rejected',reviewedAt:now(),reviewedBy:'undo'});
    }
    let result=next;
    if(correct) {
      const clean=list=>(list||[]).filter(id=>!ids.has(row('artifacts',id).runId));
      if(single) result=topics.send({...source,externalTools:source.externalTools===true && last.externalTools===true},{text,scope,workerId:last.workerId,mentioned:true,
        artifactIds:clean(last.artifactIds)},null,choices.get(last.workerId));
      else if(member) result=topics.correctMember(source,next,last,text,clean(last.artifactIds),choices.get(member));
      else result=topics.collaborate(source,{text,scope,memberIds:room.memberIds,
        mentions:room.mentions?.filter(v=>text.includes('@'+v.label)||text.includes('＠'+v.label)),
        artifactIds:clean(room.inputIds),context:room.sourceContext,contextEdited:room.contextEdited,
        externalTools:room.externalTools===true && source.externalTools===true,inheritDiscussion:!!room.autoWork},choices);
      if(!result.id || result.clarification) reject('请再具体说明要修改的对象。');
    }
    return {id:result.id,revision:result.revision,corrected:correct};
  };
}

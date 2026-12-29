'use strict';

const topicUI=(()=>{
  const active=new Map(), limits=new Map(), sending=new Set(), pendingSends=new Map();
  const main=()=>byId('projects',projectId)?.mainTopicId;
  const all=()=>projectRows('meetings').filter(m=>m.mode==='topic');
  const key=()=>'alaya.topic.'+projectId;
  const current=()=>all().find(m=>m.id===sessionStorage.getItem(key()))||selected('meetings',main());
  const pick=(id,fallback='')=>selected('meetings',id)||selected('meetings',fallback);
  const state=m=>active.get(m.id)||{scope:'topic'};
  const workspace=m=>m.exploration && m.sandbox?.status==='active';
  const completed=m=>m.exploration && ['merged','discarded'].includes(m.sandbox?.status);
  const freeze=m=>m.archived||completed(m)||m.activeRunIds.length||syncUI.readOnly()||sending.has(m.id);
  const forcedReadOnly=m=>m.exploration&&!workspace(m);
  const readOnly=m=>forcedReadOnly(m)||m.readOnly===true;
  const toolsAvailable=m=>!m.exploration&&workers().some(w=>w.engine==='codex');
  const changing=m=>busyActions.has('click:topic-lock:'+m.id)||busyActions.has('click:topic-tools:'+m.id);
  const workspaceAllowed=m=>!m.exploration || (!m.sandbox && !pick(m.sourceTopicId)?.exploration);
  const reviews=new WeakMap(),handoffs=new WeakMap();
  const questions=new WeakMap(),inlineQuestions=new Map();
  const fields=m=>({projectId:m.projectId,meetingId:m.id,revision:m.revision});
  const label=m=>m.isMain?'主会话':m.exploration?'探索':'独立话题';
  const pinList=m=>m.entries.filter(v=>!v.undone&&!v.invalidated&&m.pinnedIds.includes(v.id));
  const outcomes=m=>data.capabilities?.topicOutcomes&&m.outcomes?.length?m.outcomes:[];
  const validOutcomeEntry=(v,ids)=>!v.undone&&!v.invalidated&&(!v.outcomeIds||v.outcomeIds.every(id=>ids.has(id)));
  const draft=id=>'alaya.topicDraft.'+id;
  function go(id) {
    if(!id||selected('meetings',id)?.mode!=='topic') throw new Error('未找到这个话题，请刷新后再试。');
    tab='home';
    sessionStorage.setItem('alaya.tab',tab);
    sessionStorage.setItem(key(),id);
    draw();
  }
  function welcome() {
    return `<section class="topic-welcome">
      <div><div class="eyebrow">ALAYA &nbsp; / &nbsp; 2.0 PREVIEW</div>
      <h1>从一个项目开始</h1>
      <p>选一位主 AI 一起推进工作。需要第二种意见时，可以随时邀请同事，也可以把新方向拆出去单独探索。</p>
      <div class="actions">${button('project-new','＋ 新建项目','','primary')}${button('sync-join','接入已有项目','','quiet')}</div></div>
      <svg viewBox="0 0 390 300" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2">
        <g opacity=".18" stroke-width="1"><path d="M23 62H360M23 150H360M23 238H360M75 28V270M195 28V270M315 28V270"/></g>
        <path d="M20 150H360M75 150C135 150 125 62 195 62H315M195 150C250 150 250 238 315 238"/>
        <g fill="var(--surface)"><circle cx="75" cy="150" r="10"/><circle cx="195" cy="150" r="10"/><circle cx="195" cy="62" r="7"/><circle cx="315" cy="238" r="8"/></g>
        <circle fill="var(--red)" stroke="none" cx="315" cy="62" r="13"/><circle cx="315" cy="62" r="22" stroke="var(--red)"/>
        <path d="m350 140 10 10-10 10"/></svg>
    </section>`;
  }
  function sidebar(m) {
    const row=t=>`<button class="tp-row" data-action="topic-open" data-id="${e(t.id)}" aria-pressed="${m.id===t.id}">
      <span>${t.activeRunIds.length?'<i></i>':''}${e(t.title)}</span><small>${t.exploration?'探索 · ':''}${e(workerName(t.leadId))} · ${t.entries.length} 条</small></button>`;
    const rows=all().sort((a,b)=>(b.updatedAt||b.createdAt).localeCompare(a.updatedAt||a.createdAt));
    const archived=rows.filter(v=>v.archived),others=rows.filter(v=>!v.archived&&!v.isMain);
    return `<aside class="tp-nav"><div class="tp-line"><h2>项目对话</h2>${syncUI.readOnly()?'':button('topic-new','＋ 新话题','','small')}</div>
        <div class="tp-list">${rows.filter(v=>v.isMain).map(row).join('')}
        <div class="tp-caption">话题与探索 &nbsp; ${others.length}</div>
        ${others.map(row).join('')||'<p class="tp-muted">独立讨论和探索会保存在这里。</p>'}
        ${archived.length?'<details data-key="tp-archive-'+e(projectId)+'" '+(m.archived?'open':'')+'><summary>已归档 · '+archived.length+'</summary>'+archived.map(row).join('')+'</details>':''}</div>
        <div class="tp-bottom">${button('tab','管理团队 · '+workers().length,'workers','small quiet')}${syncUI.readOnly()?'':button('worker-new','添加员工','','small quiet')}</div>
      </aside>`;
  }
  function attachmentHint(id,worker,work) {
    const files=[...(refs.get(id)||[]).map(draftFile),...attachments.get(id).map(item=>item.file)];
    if(!files.length||!worker) return '';
    if(work) return '发送时缓存附件，当前员工可按需查看。';
    let remaining=64000;
    const cached=files.some(file=>{
      if(!file||file.deleted) return false;
      if(worker.engine==='codex'&&/\.(png|jpe?g|webp)$/i.test(file.name)) return false;
      return !attachments.isText(file)||(remaining-=file.size||0)<0;
    });
    if(!cached) return '';
    return worker.engine==='codex'?'发送时缓存附件，Codex 按需只读查看。':'附件将缓存并附上引用。当前员工无法直接查看原件。';
  }
  // Earlier previews reported a snapshot error even though discussion
  // attachments were refused before dispatch. Keep the persisted log intact.
  function rejectedInput(run) {
    return run?.topicRun && run.projectChat && run.status==='failed' && run.error?.includes('讨论支持合计 64 KB 以内的文本');
  }
  function messageFiles(m,v) {
    const images=[],files=[];
    for(const id of v.artifactIds||[]) {
      const a=byId('artifacts',id);
      if(a?.projectId!==m.projectId||a.deleted) continue;
      if(a.preview===true&&a.kind==='image'&&v.role==='worker') images.push(a);
      else files.push(button('file',fileName(a),id,'small quiet'));
    }
    const cards=images.map(a=>`<figure>
      <button type="button" data-action="file" data-id="${e(a.id)}" aria-label="放大预览图 ${e(fileName(a))}">
        <img loading="lazy" decoding="async" src="${e(fileUrl(a.id))}" alt="${e(fileName(a))}">
      </button>
      <figcaption><small>预览图 · 未写入工程</small>
        ${freeze(m)?'':button('topic-reference','引用此图',a.id,'small quiet',`data-topic="${e(m.id)}"`)}
      </figcaption></figure>`).join('');
    return (cards?'<div class="tp-previews">'+cards+'</div>':'')+(files.length?'<div class="actions">'+files.join('')+'</div>':'');
  }
  function row(v,i,m,displayName,lastDiscussion) {
    const run=v.runId&&runFor(v.runId),user=v.role==='user',system=v.role==='system',decision=v.role==='decision';
    const fixed=m.pinnedIds.includes(v.id);
    const sender=user&&v.discussion?v.memberIds.map(displayName).join('、'):displayName(v.workerId);
    const author=system?(v.discussionId?sender+' · 运行提示':'运行提示'):decision?'带回的结论':user?'你 → '+sender:sender;
    const frozen=freeze(m);
    const dest=pick(m.sourceTopicId,main());
    const canSplit=user && !m.sandbox && i>=m.cut && (!m.exploration||i>=m.splitAt);
    const mode=run?.contextRefreshed?'rebuild':run?.contextMode;
    const permission=v.discussion?'听取意见 · 工程只读':typeof v.normal==='boolean'?(v.normal?'正常工作':'工程只读'):(v.execute?'执行':'讨论');
    const detail=user?permission+(v.scope==='only'?' · 仅本条':v.scope==='pins'?' · 仅固定内容':''):
      ({fork:'原生分支',resume:'延续会话',rebuild:'记录接续',new:'新会话'})[mode]||'';
    const undone=run?.undone||v.undone;
    const canRetry=system && run && !undone && !run.retriedBy && !frozen && run.roomId===m.id &&
      (v.discussionId?v.discussionId===lastDiscussion:v.revision===m.revision);
    const rejected=system && !v.discussionId && rejectedInput(run);
    const message=rejected?'旧版讨论未能处理附件，本轮未调用模型。现在可以直接引用缓存的原件。':v.text;
    return `${i===m.splitAt?'<div class="tp-divider">从这里开始探索</div>':''}
      ${i===m.cut&&m.cut?'<div class="tp-divider">此处已重开上下文</div>':''}
      <article class="tp-msg tp-${e(v.role)}" id="entry-${e(v.id)}">
        <header><strong>${e(author)}</strong><small>${e(detail)}</small><time>${e(timeOf(v.createdAt))}</time></header>
        <div class="tp-text">${e(message)}</div>
        ${messageFiles(m,v)}
        <div class="tp-links">
        ${user?'':undone?'<small class="tp-undone">已撤销</small>':!frozen&&i>=m.cut?workUI.topic(m,run):''}
        ${system||frozen||undone||v.invalidated?(fixed?'<small>已固定</small>':''):button('topic-pin',fixed?'取消固定':'固定',v.id,'small quiet')+
          (canSplit?button('topic-split','从这里拆出',v.id,'small quiet'):'')+
          (!m.isMain&&dest?button('topic-return',dest.isMain?'带回主会话':'带回上级',v.id,'small quiet'):'')}
        ${run&&!user?button('topic-log','运行记录',run.id,'small quiet'):''}
        ${canRetry?button('run-retry',v.discussionId?'单独重试 · 工程只读':rejected?'用原附件重试':'重试本轮',run.id,'small'):''}
        ${rejected&&!frozen&&run.roomId===m.id?button('topic-redraft','重新编辑',run.id,'small quiet'):''}
        </div></article>`;
  }
  function messages(m) {
    const n=m.entries.length,limit=limits.get(m.id)||60,first=Math.max(n-limit,0);
    const names=new Set(),duplicates=new Set();
    for(const {name} of projectRows('workers')) {
      if(names.has(name)) duplicates.add(name);
      names.add(name);
    }
    const displayName=id=>duplicates.has(workerName(id))?employeeLabel(byId('workers',id)):workerName(id);
    const w=byId('workers',m.leadId);
    // A failure can precede the other answers. Only the latest contiguous
    // discussion can retry one employee without resending the whole message.
    const group=m.entries.at(-1)?.discussionId;
    let start=n;
    while(group&&start>m.cut&&m.entries[start-1].discussionId===group) start--;
    const lastDiscussion=group&&start>m.cut&&m.entries[start-1]?.id===group?group:null;
    const approvals=m.activeRunIds.length?projectRows('approvals').filter(a=>a.status==='pending'):[];
    const progress=m.activeRunIds.map(runFor).filter(Boolean).map(run=>{
      const name=displayName(run.workerId),activity=runActivity(run);
      const compact=m.activeRunIds.length>1&&activity&&!run.idleSince&&(!run.monitorState||run.monitorState==='working');
      const status=compact?`<details data-key="tp-progress-${e(run.id)}"><summary>${e(run.monitorDetail||'查看运行状态')}</summary>${activity}</details>`:activity;
      return `<div class="tp-progress" aria-live="polite"><div class="line"><strong>${e(name)} · ${e(statusText[run.status])}</strong>
        <div class="actions">${button('topic-log','运行记录',run.id)}${syncUI.readOnly()?'':button('run-cancel','停止',run.id,'small',`aria-label="停止 ${e(name)}"`)}</div></div>
        ${workUI.topic(m,run,true)}
        ${status}<div class="tp-text">${e(run.partialText||run.queueReason||'')}</div>${approvals.filter(a=>a.runId===run.id).map(approvalCard).join('')}</div>`;
    }).join('');
    return `<div class="messages tp-stream" data-worker="${e(m.id)}" tabindex="0" aria-label="对话内容">
      ${!n?`<div class="tp-blank"><div class="tp-symbol">${e([...(w?.name||'A')][0])}</div>
      <h2>${e(w?.name)}${m.isMain?' · 主 AI':''}</h2>
      <p>${m.exploration?(workspace(m)?'在独立副本里讨论和验证想法。':'探索中的结论由你选择带回。'):m.isMain?'直接和主 AI 聊聊，也可以输入 @ 点名其他员工。':'这是一个独立话题。主会话不会自动收到这里的消息。'}</p></div>`:''}
      ${first?button('topic-earlier','显示更早的记录 · '+first,m.id,'small quiet'):''}
      ${m.entries.slice(first).map((v,i)=>row(v,i+first,m,displayName,lastDiscussion)).join('')}
      ${n&&m.cut===n?'<div class="tp-divider">已重开上下文</div>':''}
      ${progress}
    </div>`;
  }
  // An address belongs to the draft, never to the next turn. Bind a picked
  // label to its worker ID so a rename or dismissal cannot redirect a draft.
  const addressStart=(text,pos)=>!pos || !/[a-zA-Z0-9._%+-]/.test(text[pos-1]);
  const job=w=>w.templateName || byId('templates',w.templateId)?.name || w.role?.split('\n')[0].slice(0,60) || '';
  function bindings(id) {
    const key=draft(id)+'.mention';
    try {
      const saved=JSON.parse(sessionStorage.getItem(key));
      return (Array.isArray(saved)?saved:[saved]).filter(v=>v?.id&&typeof v.label==='string');
    } catch {return [];}
  }
  function remember(id,items) {
    const key=draft(id)+'.mention';
    if(items.length) sessionStorage.setItem(key,JSON.stringify(items));
    else sessionStorage.removeItem(key);
  }
  function recipients(m,text,team=workers(),editing=true) {
    const saved=bindings(m.id);
    const labels=new Set([...team.flatMap(w=>[w.name,employeeLabel(w)]),...saved.map(v=>v.label)]);
    const choices=[...labels].filter(Boolean).sort((a,b)=>b.length-a.length);
    const marks=[];
    const people=new Map();
    for(const {index:start} of text.matchAll(/[@＠]/g)) {
      if(!addressStart(text,start) || start<(marks.at(-1)?.end||0)) continue;
      // Chinese assignments often have no separator after a name. Match the
      // longest label first, including the employee number for namesakes.
      const label=choices.find(v=>text.startsWith(v,start+1) &&
        /[\s\p{Script=Han}@＠，。！？、：；,.!?;:）)】\]]/u.test(text[start+1+v.length]||' '));
      if(!label) continue;
      const bound=saved.find(v=>v.label===label);
      const exact=team.filter(w=>w.name===label||employeeLabel(w)===label);
      const worker=bound?exact.find(w=>w.id===bound.id):exact.length===1?exact[0]:null;
      if(!worker) return {marks,people:[],error:bound?'点名的员工已变更或离职，请删除该点名并重新选择。':'有同名员工，请输入 @ 并从列表中按工号选择。'};
      const end=start+1+label.length;
      const mark={start,end:text[end]===' '?end+1:end,worker,label};
      marks.push(mark);
      if(!people.has(worker.id)) people.set(worker.id,mark);
    }
    if(editing) {
      const retained=saved.filter(v=>marks.some(mark=>mark.label===v.label));
      if(retained.length!==saved.length) remember(m.id,retained);
    }
    return {worker:marks[0]?.worker||byId('workers',m.leadId),marks,people:[...people.values()]};
  }
  const withoutMark=(text,mark)=>text.slice(0,mark.start)+text.slice(mark.end);
  const stripMarks=(text,marks)=>marks.reduceRight(withoutMark,text);
  const discussionUpgrade='当前工作站版本不支持多人听取意见，请在任务结束后重启工作站并刷新页面。';
  const collaborationBlock=m=>m.exploration?'探索中不能发起协作。可切换到工程只读，听取多人的意见。':
    m.readOnly?'协作任务可以修改工程，请先解除工程只读。':'';
  function setupComposer(form,m,reopen) {
    const {text:input,scope}=form.elements;
    const menu=form.querySelector('.tp-mentions'),to=form.querySelector('.tp-recipient');
    const warning=form.querySelector('.tp-warning');
    const issue=form.querySelector('.tp-file-hint');
    const hint=form.querySelector('.tp-hint'),error=form.querySelector('.form-error');
    const team=workers().sort((a,b)=>Number(a.id===m.leadId)-Number(b.id===m.leadId));
    const owner=m.isMain?'主 AI':'负责人';
    const submit=form.querySelector('[type=submit]');
    let choices=[],index=0,start=0,end=0,addresses=[],ime=false;
    function update() {
      const {worker:w,marks,people,error:problem}=recipients(m,input.value,team);
      addresses=marks;
      const group=people.length>1,discussion=group&&readOnly(m);
      const label=people.length?people.map(p=>'@'+p.label).join('、'):w?owner+' · '+w.name:'请核对点名';
      if(to.title!==label) {
        to.title=label;
        to.classList.toggle('multiple',group);
        to.innerHTML=people.length?people.map(({worker,label})=>
          '<span class="tp-address"><span>'+e((group?'':'本轮 ')+'@'+label)+'</span><button type="button" data-person="'+e(worker.id)+'" aria-label="取消点名 '+e(label)+'" title="取消点名">×</button></span>'
        ).join(''):'<span>'+e(label)+'</span>';
      }
      const unsupported=discussion&&!data.capabilities?.topicDiscuss;
      if(!freeze(m)) {
        submit.textContent=discussion?'听取意见':group?'发起协作':'发送';
        if(!data.capabilities?.topicDiscuss) submit.disabled=unsupported;
      }
      const missing=people.filter(v=>!driverReady(v.worker)).map(v=>v.label);
      warning.textContent=problem||(unsupported&&discussionUpgrade)||
        (group&&!discussion&&collaborationBlock(m))||(missing.length?missing.join('、')+' 未就绪，请检查团队设置。':
        !w||!driverReady(w)||w.dismissedAt?'当前员工未就绪，请用 @ 选择其他员工或检查团队设置。':'');
      warning.hidden=!warning.textContent;
      active.set(m.id,{scope:scope.value});
      if(discussion) {
        const textOnly=people.find(p=>p.worker.engine!=='codex');
        const guidance=attachmentHint(m.id,textOnly?.worker||w,false);
        issue.hidden=!guidance;
        issue.textContent=textOnly&&guidance?'附件将缓存并附上引用，部分员工无法直接查看原件。':guidance;
        hint.textContent=people.length+' 人将在本话题分别回复，不派工。'+
          (scope.value==='topic'?'':'本轮跳过个人记忆。');
        return;
      }
      if(group) {
        issue.hidden=true;
        const count=people.filter(v=>v.worker.id!==byId('projects',projectId).pmId).length;
        hint.textContent=collaborationBlock(m)?'':count<2?'项目经理负责协调，确认时请补选执行成员。':
          count+' 名执行成员 · 确认分工和背景后，由项目经理协调。';
        return;
      }
      const capable=w&&!w.dismissedAt&&(workspace(m)?['codex','gemini'].includes(w.engine):canEditProject(w));
      const work=capable&&!readOnly(m);
      const guidance=attachmentHint(m.id,w,work);
      issue.hidden=!guidance;
      issue.textContent=guidance;
      const target=workspace(m)?'探索副本':sharedWorkspaceEnabled()?(work?'共享工程副本':'共享工程'):'员工工作区';
      const info=work?'可按需修改'+target+'。':w?.engine!=='codex'?'本轮仅支持文字交流。':
        forcedReadOnly(m)?'无可用副本，可讨论和生成预览图。':'可查看'+target+'、生成预览图，不能修改工程。';
      hint.textContent=info+(scope.value!=='topic'?'本轮新开会话，保留岗位与项目规范，跳过个人记忆。':
        people.length?(readOnly(m)?'继续 @ 可听取多人意见。':m.exploration?'':'继续 @ 其他员工可发起协作。'):'Ctrl + Enter 发送');
    }
    function close() {
      menu.hidden=true;
      input.removeAttribute('aria-activedescendant');
      choices=[];
    }
    function highlight(next) {
      if(!choices.length) return;
      index=(next+choices.length)%choices.length;
      const options=menu.querySelectorAll('[role=option]');
      options.forEach((el,i)=>el.setAttribute('aria-selected',String(i===index)));
      const row=options[index];
      input.setAttribute('aria-activedescendant',row.id);
      if(row.offsetTop<menu.scrollTop) menu.scrollTop=row.offsetTop;
      else if(row.offsetTop+row.offsetHeight>menu.scrollTop+menu.clientHeight)
        menu.scrollTop=row.offsetTop+row.offsetHeight-menu.clientHeight;
    }
    function suggest(preferred) {
      if(ime || input.selectionStart!==input.selectionEnd || document.activeElement!==input) return close();
      end=input.selectionStart;
      const before=input.value.slice(0,end);
      start=Math.max(before.lastIndexOf('@'),before.lastIndexOf('＠'));
      if(start<0||!addressStart(before,start)) return close();
      const query=before.slice(start+1).toLowerCase();
      if(query.length>68||/[\s，。！？、：；]/.test(query)) return close();
      choices=team.filter(w=>[w.name,w.employeeNo,job(w)].some(s=>s?.toLowerCase().includes(query)));
      if(query) choices.sort((a,b)=>Number(b.name.toLowerCase()===query)-Number(a.name.toLowerCase()===query));
      if(!choices.length && query) return close();
      menu.innerHTML='<div class="tp-mention-head">点名员工 · 可继续 @ 多人<small>↑ ↓ 选择　Enter 确认</small></div>'+
        (choices.length?choices.map((w,i)=>
          '<button id="tp-option-'+i+'" type="button" role="option" tabindex="-1" data-worker="'+e(w.id)+'" data-index="'+i+'">'+
          '<span class="tp-initial" aria-hidden="true">'+e([...w.name][0])+'</span><span><strong>'+e(w.name)+'</strong>'+
          (w.id===m.leadId?'<b>'+owner+'</b>':'')+'<small>'+e([w.employeeNo,job(w)].filter(Boolean).join(' · '))+'</small></span>'+
          '<small>'+e(driverReady(w)?workerDriver(w):'未就绪')+'</small></button>').join(''):'<p>请先在团队中添加员工。</p>');
      menu.hidden=false;
      positionMentions();
      highlight(Math.max(0,choices.findIndex(w=>w.id===preferred)));
    }
    function replace(text,caret) {
      input.value=text;
      input.focus({preventScroll:true});
      input.setSelectionRange(caret,caret);
      input.dispatchEvent(new Event('input',{bubbles:true}));
      close();
    }
    function choose(i) {
      const w=choices[i];
      if(!w) return;
      const label=team.some(other=>other.id!==w.id&&other.name===w.name)?employeeLabel(w):w.name;
      const current=addresses.find(mark=>mark.start===start);
      const until=Math.max(end,current?.end||end);
      const token='@'+label+' ';
      const text=input.value.slice(0,start)+token+input.value.slice(until);
      if(text.length>input.maxLength) {error.textContent='消息过长，请缩短后再点名。';return;}
      remember(m.id,[...bindings(m.id).filter(v=>v.label!==label),{id:w.id,label}]);
      replace(text,start+token.length);
    }
    to.addEventListener('click',ev=>{
      const id=ev.target.closest('button')?.dataset.person;
      const remove=addresses.filter(mark=>mark.worker.id===id);
      if(remove.length) replace(stripMarks(input.value,remove),remove[0].start);
    });
    menu.addEventListener('mousedown',ev=>ev.preventDefault());
    menu.addEventListener('click',ev=>{
      const option=ev.target.closest('[role=option]');
      if(option) choose(Number(option.dataset.index));
    });
    input.addEventListener('compositionstart',()=>{ime=true;close();});
    input.addEventListener('compositionend',()=>{ime=false;update();suggest();});
    input.addEventListener('beforeinput',ev=>{
      if(ime||ev.isComposing||!ev.cancelable||input.selectionStart!==input.selectionEnd) return;
      const mark=addresses.find(v=>(ev.inputType==='deleteContentBackward'&&input.selectionStart===v.end) ||
         (ev.inputType==='deleteContentForward'&&input.selectionStart===v.start));
      if(mark) {
        ev.preventDefault();
        replace(withoutMark(input.value,mark),mark.start);
      }
    });
    input.addEventListener('input',ev=>{
      if(ime||ev.isComposing) return;
      error.textContent='';
      update();
      suggest();
    });
    input.addEventListener('click',()=>suggest());
    input.addEventListener('blur',close);
    input.addEventListener('keydown',ev=>{
      if(ime||ev.isComposing||ev.keyCode===229||ev.metaKey||ev.ctrlKey||ev.altKey||ev.shiftKey) return;
      if(menu.hidden) return;
      if(['ArrowDown','ArrowUp','Escape','Enter','Tab'].includes(ev.key)) {
        ev.preventDefault();
        if(ev.key==='Escape') close();
        else if(ev.key==='ArrowDown'||ev.key==='ArrowUp') highlight(index+(ev.key==='ArrowDown'?1:-1));
        else choose(index);
      } else if(['ArrowLeft','ArrowRight','Home','End'].includes(ev.key)) close();
    });
    scope.addEventListener('change',update);
    update();
    // A background state refresh or IME commit may replace the composer.
    // draw() restores the caret immediately after render().
    if(reopen) requestAnimationFrame(()=>{if(input.isConnected) suggest(reopen);});
  }
  function positionMentions() {
    const menu=$('.tp-mentions:not([hidden])');
    if(!menu) return;
    const rect=$('.tp-composer textarea').getBoundingClientRect();
    const view=window.visualViewport,top=view?.offsetTop||0,bottom=top+(view?.height||innerHeight);
    const above=rect.top-top,below=bottom-rect.bottom,up=above>=Math.min(300,below);
    Object.assign(menu.style,{left:rect.left+'px',width:Math.min(rect.width,380)+'px',
      maxHeight:Math.max(80,Math.min(300,(up?above:below)-14))+'px',
      top:up?'auto':rect.bottom+5+'px',bottom:up?innerHeight-rect.top+5+'px':'auto'});
  }
  window.addEventListener('resize',positionMentions);
  window.visualViewport?.addEventListener('resize',positionMentions);
  window.addEventListener('scroll',positionMentions,true);
  function lockButton(m) {
    const locked=readOnly(m);
    const title=forcedReadOnly(m)?'没有可用的探索副本':freeze(m)?'本轮结束后可切换':
      locked?'恢复正常工作，允许按需修改工程':'本话题设为工程只读，Codex 仍可生成预览图';
    return `<button type="button" class="tp-lock" data-action="topic-lock" data-id="${e(m.id)}"
      aria-pressed="${locked}" aria-label="工程只读" title="${title}" ${forcedReadOnly(m)||freeze(m)?'disabled':''}>
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <rect x="4" y="10" width="14" height="11" rx="2"/><path d="${locked?'M7 10V6a4 4 0 0 1 8 0v4':'M14 10V6a4 4 0 0 1 8 0'}"/><path d="M11 14v3"/>
      </svg>${locked?'工程只读':'正常工作'}</button>`;
  }
  function compose(m) {
    if(m.archived||completed(m)) return `<div class="tp-note">已归档，记录仍可查看。 ${syncUI.readOnly()||m.sandbox?'':button('topic-restore','恢复话题',m.id)}</div>`;
    if(syncUI.readOnly()) return '<div class="tp-note">当前项目为只读，请在项目同步中接管。</div>';
    const s=state(m),busy=freeze(m),id=m.id;
    const lead=byId('workers',m.leadId);
    const hasFiles=attachments.get(id).length||refs.get(id)?.length;
    return `<form class="room-composer tp-composer" data-form="topic-send" data-id="${e(id)}" data-revision="${m.revision}">
      <div class="tp-options">
        <div class="tp-recipient" aria-live="polite"></div>
        <select name="scope" aria-label="提供的对话记录"><option value="topic">当前话题</option><option value="pins" ${s.scope==='pins'?'selected':''}>固定内容 + 本条</option><option value="only" ${s.scope==='only'?'selected':''}>仅本条消息</option></select>
        ${lockButton(m)}
      </div>
      <div class="tp-warning" role="alert" hidden></div>
      ${attachments.tray(id)}<div class="actions task-refs">${(refs.get(id)||[]).map(referenceChip).join('')}</div>
      <div class="tp-file-hint" hidden></div>
      <div class="tp-mentions" id="tp-mentions" role="listbox" aria-label="选择本轮回复或协作的员工" hidden></div>
      <textarea id="room-text" name="text" aria-label="发送消息" aria-autocomplete="list" aria-controls="tp-mentions" maxlength="16000" rows="3" placeholder="${busy?'可以先写下下一条消息…':'发给 '+e(lead?.name)+'，输入 @ 点名其他员工…'}" data-draft="${draft(id)}" ${hasFiles?'':'required'}>${e(sessionStorage.getItem(draft(id))||'')}</textarea>
      <div class="line"><div class="actions">${attachments.picker(id)}${button('reference','引用文件',id,'small quiet')}<small class="tp-hint" role="status"></small></div>
      <button type="submit" class="primary" ${busy?'disabled':''}>${busy?'等待中':'发送'}</button></div><p class="form-error" role="alert"></p></form>`;
  }
  function toolsSwitch(m) {
    if(!toolsAvailable(m)) return '';
    const enabled=m.externalTools===true,paused=enabled&&readOnly(m);
    const info=readOnly(m)?(paused?'电脑操作和插件已暂停，解锁工程后自动恢复。':'解锁工程后可开启电脑操作和插件。'):
      (enabled?'Codex 可按需':'开启后 Codex 可')+'操作电脑、使用插件。切换会增加 Token 用量。';
    return `<div class="tp-tools">
      <div class="tp-line"><strong>外部工具</strong>
        <button type="button" class="tp-switch" role="switch" aria-label="外部工具" aria-checked="${enabled}"
          data-action="topic-tools" data-id="${e(m.id)}" data-revision="${m.revision}" ${readOnly(m)||freeze(m)?'disabled':''}>
          ${paused?'已暂停':enabled?'已开启':'已关闭'}<i aria-hidden="true"></i>
        </button>
      </div>
      <p class="tp-muted">${info}</p>
    </div>`;
  }
  function inspector(m) {
    const locked=freeze(m),pins=pinList(m),pending=peopleUI.pendingMemories(),rules=peopleUI.pending();
    const members=m.participantIds.map(id=>byId('workers',id)).filter(Boolean).sort((a,b)=>Number(b.id===m.leadId)-Number(a.id===m.leadId));
    const linked=projectRows('meetings').filter(t=>t.sourceTopicId===m.id&&t.mode==='collaboration');
    const approvals=(title,count)=>title+(count?' · '+count+' 待审':'');
    return `<aside class="tp-info">
      <section><div class="tp-line"><h3>话题成员</h3>${locked?'':button('topic-members','调整成员')}</div>
      ${members.map(w=>`<button data-action="worker-open" data-id="${e(w.id)}" class="tp-person"><span>${e(w.name)}${w.id===m.leadId?'<b>'+(m.isMain?'主 AI':'负责人')+'</b>':''}</span><small>${w.dismissedAt?'已离职':e(workerDriver(w))}</small></button>`).join('')}
      ${locked||readOnly(m)||m.exploration?'':'<div class="actions">'+button('topic-delegate','单独委托')+button('topic-auto','自动协作','','small quiet')+'</div>'}
      ${toolsSwitch(m)}</section>
      <section><div class="tp-line"><h3>上下文</h3>${locked?'':button('topic-clean','重新开始')}</div>
      <p class="tp-muted">${m.entries.length-m.cut} 条记录 · 个人记忆${m.noPersonalMemory?'关闭':'开启'}<br>${m.exploration?'探索不提议长期记忆。':'只使用已确认的记忆和规范。'}</p>
      <div class="tp-caption">固定内容 &nbsp; ${pins.length}</div>
      ${pins.map(v=>button('topic-locate',v.text.slice(0,65),v.id,'tp-pin')).join('')||'<p class="tp-muted">固定关键约束，重开上下文时可选择保留。</p>'}
      ${m.runIds.length||projectRows('runs').some(r=>r.roomId===m.id)?button('room-usage','查看用量',m.id,'small quiet',m.activeRunIds.length?'disabled':''):''}</section>
      <section><h3>项目知识</h3><div class="actions">
      ${button('project-rules',approvals('项目规范',rules),'',rules?'small dark':'small quiet')}
      ${button('project-memories',approvals('员工记忆',pending),'',pending?'small dark':'small quiet')}</div></section>
      ${linked.length?'<section><h3>关联协作</h3>'+linked.map(t=>button('meeting-open',t.title,t.id,'tp-pin')).join('')+'</section>':''}
      ${m.isMain||locked?'':`<section class="actions">${button('topic-rename','重命名',m.id)}${m.sandbox?'':button('topic-archive',m.exploration?'归档探索':'归档话题',m.id,'small quiet')}</section>`}
    </aside>`;
  }
  function outcomePanel(m) {
    const items=outcomes(m);
    if(!items.length) return '';
    const person=w=>byId('workers',w.workerId);
    const card=o=>`<article class="tp-outcome">
      <header class="tp-line"><span><strong>${e(o.title)}</strong> <time>${e(timeOf(o.createdAt))}</time></span>
        <div class="actions">${button('meeting-open','查看协作',o.roomId,'small')}
          ${freeze(m)?'':button('topic-withdraw-outcome','撤销回流',o.roomId,'small quiet',`data-topic="${e(m.id)}"`)}</div>
      </header>
      ${o.summary?`<p>${e(o.summary)}</p>`:''}
      ${o.shared?`<p class="tp-agreed"><b>共同约定</b> ${e(o.shared.replace(/^共同约定\s*[:：]\s*/gm,''))}</p>`:''}
      ${o.workers.map(w=>`<div class="tp-contribution"><b>${e(employeeLabel(person(w)))}</b>
        ${w.summary?`<p>${e(w.summary)}</p>`:''}
        ${w.files?.length?`<ul aria-label="涉及文件">${w.files.map(name=>`<li><bdi>${e(name)}</bdi></li>`).join('')}</ul>`:''}</div>`).join('')}
    </article>`;
    return `<details class="tp-outcomes" data-key="tp-outcomes-${e(m.id)}">
      <summary><strong>协作成果 · ${items.length} 项已回流</strong>　${e(items.at(-1).title)}</summary>
      <div class="tp-outcome-list"><p class="tp-muted">在「当前话题」中，主 AI 可参考近期验收结论，点名员工可参考本人交付与共同约定。</p>
        ${[...items].reverse().map(card).join('')}</div>
    </details>`;
  }
  function workspaceBar(m) {
    if(!m.exploration) return '';
    const status=m.sandbox?.status||'discussion',base=m.sandbox?.baseWorkerId;
    const target=base?workerName(base)+' 的工位':'共享工程';
    const caption={active:'独立副本 · '+target,merged:'已合入'+target,discarded:'已放弃副本，原工作区未更改',
      unavailable:'探索副本不可用 · 工程只读',discussion:'未启用副本 · 可选择结论带回上级'}[status];
    let controls='';
    if(workspace(m)&&!syncUI.readOnly()) {
      controls=button('topic-folder','打开目录',m.id,'small quiet')+
        button('topic-changes','审阅并合入',m.id,'small dark',freeze(m)?'disabled':'')+
        button('topic-discard','放弃副本',m.id,'small quiet destructive',freeze(m)?'disabled':'');
    } else if(!freeze(m)&&workspaceAllowed(m)) {
      controls=button('topic-workspace','启用独立工作区',m.id);
    }
    return `<div class="tp-sandbox" data-status="${e(status)}"><strong>${e(caption)}</strong>
      ${controls?'<div class="actions">'+controls+'</div>':''}</div>`;
  }
  function render() {
    const m=current();
    if(!m) {
      $('#workspace').innerHTML=largeEmpty('开始项目对话','设置主会话后，可以直接与主 AI 讨论并在需要时点名其他员工。',
        syncUI.readOnly()?'':button('topic-ensure','启用主会话','','primary'));
      return;
    }
    const parent=pick(m.sourceTopicId,main());
    const prompt=inlineQuestions.get(m.id);
    const answering=prompt&&prompt.contains(document.activeElement);
    const navTop=$('.tp-list')?.scrollTop||0,infoTop=$('.tp-info')?.scrollTop||0;
    const same=$('.tp-stream')?.dataset.worker===m.id;
    const reopen=same && document.activeElement===$('.tp-composer textarea') && $('.tp-mentions [aria-selected=true]')?.dataset.worker;
    $('#workspace').innerHTML=`<div class="tp-layout">${sidebar(m)}<section class="topic-center">
      <header class="tp-head"><div><div class="eyebrow">${m.isMain?'MAIN':m.exploration?'EXPLORATION':'TOPIC'} &nbsp; / &nbsp; ${e(workerName(m.leadId))}</div>
        <h2>${e(m.title)}</h2></div><div class="actions">
        ${!m.isMain&&parent?button('topic-open',parent.isMain?'回主会话':'回上级',parent.id,'small quiet'):''}
        ${freeze(m)||m.exploration?'':button('topic-split','拆出探索','','small')}
        ${button('topic-info','成员与上下文','','small tp-toggle')}</div></header>
      ${workspaceBar(m)}${outcomePanel(m)}
      ${messages(m)}${prompt?'':compose(m)}</section>${inspector(m)}</div>`;
    $('.tp-list').scrollTop=navTop;
    if(same) $('.tp-info').scrollTop=infoTop;
    if(prompt) {
      $('.topic-center').append(prompt);
      if(answering) prompt.elements.clarification.focus({preventScroll:true});
    } else {
      const form=$('.tp-composer');
      if(form) setupComposer(form,m,reopen);
    }
  }

  const option=(name,label,checked=false)=>`<label class="choice"><input type="checkbox" name="${name}" ${checked?'checked':''}>${e(label)}</label>`;
  const note=s=>'<p class="tp-muted">'+e(s)+'</p>';
  const titleField=value=>field('话题名称',`<input name="title" required maxlength="100" value="${e(value)}" placeholder="例如，战斗节奏验证">`);
  const ownerField=id=>field('负责人','<select name="workerId" required>'+getWorkerOptions(id)+'</select>');
  function checkboxes(list,ids) {
    return list.map(w=>`<label class="choice"><input type="checkbox" name="members" value="${e(w.id)}" ${ids.includes(w.id)?'checked':''}>${e(employeeLabel(w))} · ${e(workerDriver(w))}</label>`).join('');
  }
  function handoffContext(m,scope) {
    if(scope==='only') return '';
    const describe=v=>(v.role==='user'?'用户':v.role==='decision'?'已确认':workerName(v.workerId))+'：'+v.text;
    const pins=pinList(m).map(describe).join('\n');
    const ids=new Set(outcomes(m).map(o=>o.id));
    const recent=scope==='topic'?m.entries.slice(m.cut||0).filter(v=>
      ['worker','user','decision'].includes(v.role)&&!m.pinnedIds.includes(v.id)&&validOutcomeEntry(v,ids)).slice(-2).map(describe).join('\n'):'';
    const clip=(s,n)=>s.length<=n?s:s.slice(0,Math.floor(n/2))+'…（节选）…'+s.slice(-Math.floor(n/2)+6);
    const fixed=pins?'固定内容\n'+pins:'',last=recent?'近期对话\n'+recent:'';
    if(!fixed || !last) return clip(fixed||last,6000);
    const first=clip(fixed,Math.max(2999,5998-last.length));
    return first+'\n\n'+clip(last,5998-first.length);
  }
  const handoffUpgrade='当前服务不支持自动交接，请在任务结束后重启工作站并刷新页面。';
  function confirmTeam(m,source) {
    if(collaborationBlock(m)) throw new Error(collaborationBlock(m));
    if(inlineQuestions.has(m.id)) throw new Error('请先回答当前问题或取消发送。');
    if(!data.capabilities?.topicAutoContext) throw new Error(handoffUpgrade);
    const pmId=byId('projects',projectId).pmId;
    const staff=workers().filter(w=>w.id!==pmId);
    if(staff.length<2) return modal('发起协作',note('项目经理负责协调，还需要至少两名执行成员。单人工作可以直接点名。')+button('worker-new','添加员工'));
    const selected=source?source.people.map(p=>p.worker.id).filter(id=>id!==pmId):m.participantIds;
    staff.sort((a,b)=>Number(selected.includes(b.id))-Number(selected.includes(a.id)));
    const text=source?source.original:pinList(m).map(v=>v.text).join('\n');
    const context=source?handoffContext(m,source.scope).replace(/\r\n?/g,'\n'):'';
    const names=source?[...source.linked.map(id=>draftFile(id)?.name||'引用已失效'),...source.files.map(v=>v.file.name)]:[];
    const body=`<div class="tp-handoff">
      <p>由项目经理 <strong>${e(workerName(pmId))}</strong> 协调。确认后新建协作任务，可修改工程，会产生多轮用量。</p>
      ${field('分工与要求',textarea('text','例如，@美术 画素材，@程序 把素材接入第一关',text,3))}
      <fieldset><legend>执行成员 · <span data-team-count></span></legend><div class="tp-team-list">${checkboxes(staff,selected)}</div></fieldset>
      ${names.length?'<div class="tp-team-files">随任务交接 '+names.length+' 份附件'+names.map(name=>'<bdi>'+e(name)+'</bdi>').join('')+'</div>':''}
      ${source&&source.scope!=='only'?field(source.scope==='topic'?'交接背景 · 固定内容和最近两条，可编辑':'交接背景 · 可编辑或清空',`<textarea name="context" rows="3" maxlength="6000" placeholder="可补充已确定的方案及约束">${e(context)}</textarea>`):''}
      ${toolsAvailable(m)?`<div class="tp-handoff-settings">
        ${option('externalTools','本次协作启用外部工具',m.externalTools===true)}
        <p class="tp-muted" data-tool-hint></p>
      </div>`:''}
    </div>`;
    modal(source?'确认协作分工':'发起自动协作',form('topic-auto',body,'启动协作',
      `data-id="${e(m.id)}" data-project="${e(projectId)}" data-revision="${m.revision}"`));
    const el=$('#dialog-body form');
    const tools=el.elements.externalTools;
    const update=()=>{
      const n=el.querySelectorAll('[name=members]:checked').length;
      el.querySelector('[data-team-count]').textContent='已选 '+n+' 人'+(n<2?'，至少选两人':'');
      if(tools) el.querySelector('[data-tool-hint]').textContent=tools.checked?
        'Codex 可按权限使用插件和电脑操作。此设置只对本次协作生效。':
        'Codex 使用精简工具，可读写工程，不调用插件或操作桌面。';
    };
    el.addEventListener('change',update);
    update();
    handoffs.set(el,{pmId,source,context});
  }
  function clearSent(id,{original,files,linked}) {
    if(sessionStorage.getItem(draft(id))===original) {
      sessionStorage.removeItem(draft(id));
      remember(id,[]);
    }
    attachments.remove(id,files);
    saveRefs(id,(refs.get(id)||[]).filter(ref=>!linked.includes(ref)));
    active.delete(id);
  }
  async function launchTeam(el,m,text,context,memberIds) {
    const handoff=handoffs.get(el);
    if(!data.capabilities?.topicAutoContext) throw new Error(handoffUpgrade);
    if(!handoff||freeze(m)||changing(m)||current()?.id!==m.id) throw new Error('话题状态已变化，请重新确认。');
    const {pmId,source}=handoff;
    if(!text) throw new Error('请填写分工与要求。');
    if(memberIds.length<2) throw new Error('项目经理负责协调，请另外选择至少两名执行成员。');
    if(pmId!==byId('projects',projectId).pmId) throw new Error('项目经理已变更，请重新核对。');
    const {people,marks,error}=recipients(m,text,workers(),false);
    if(error) throw new Error(error);
    const mentions=people.filter(p=>p.worker.id!==pmId).map(({worker,label})=>({workerId:worker.id,label}));
    const missing=mentions.find(mark=>!memberIds.includes(mark.workerId));
    if(missing) throw new Error('请勾选已点名的 '+missing.label+'，或从分工中移除该点名。');
    if(people.length && !stripMarks(text,marks).trim())
      throw new Error('请在点名后补充分工与要求。');
    const body={...fields(m),pmId,text,memberIds,mentions,context,scope:source?.scope||'topic',
      contextEdited:context!==handoff.context.trim(),
      externalTools:!!el.elements.externalTools?.checked};
    return dispatch(el,m,{action:'topic.auto',body,source,team:el});
  }
  function workspaceFields(m,optional) {
    const base=sharedWorkspaceEnabled()?'':m.leadId;
    return `<div class="tp-workspace-options">
      ${optional?option('workspace','创建独立工作区',true):''}
      <div data-workspace-base>
      ${field('复制来源与合入目标',`<select name="baseWorkerId">
        <option value="">共享工程 · Shared/Workspace</option>
        ${workers().map(w=>`<option value="${e(w.id)}" ${w.id===base?'selected':''}>${e(employeeLabel(w))} 的工位</option>`).join('')}
      </select>`)}
      ${note('从所选目录的当前文件创建副本。只有你审阅并确认合入后，原目录才会更新。')}
      ${note('仅 Codex 或 Gemini 员工可在副本中执行。终端沙箱强制开启。Gemini 能否运行命令取决于其自身能力和员工权限。')}
      </div>${optional?'<p class="tp-muted" data-workspace-off hidden>不创建副本，之后可以启用独立工作区。</p>':''}
    </div>`;
  }
  const changeNames={created:'新增',modified:'修改',deleted:'删除'};
  function changeRow(file,index) {
    const tag=file.conflict?'有冲突':file.identical?'内容相同':file.autoMerged?'可自动合并':'';
    return `<li class="tp-change${file.conflict?' conflict':''}" data-change="${e(file.change)}">
      <div class="tp-change-line"><span>${e(changeNames[file.change])}</span><bdi>${e(file.name)}</bdi>
        ${tag?`<strong>${tag}</strong>`:''}
        ${button('topic-diff','查看差异',String(index),'small quiet','aria-expanded="false"')}</div>
      <div class="tp-diff" hidden></div></li>`;
  }
  // Compare text locally. Bound both the alignment table and the rendered
  // excerpt so a generated file cannot freeze a review dialog.
  function compareText(before,after) {
    if(before===after) return note('两份内容相同。');
    if((before?.length||0)+(after?.length||0)>500000) return note('文本较大，请打开目录核对完整文件。');
    const lines=s=>s===null?[]:s.split('\n');
    const a=lines(before),b=lines(after);
    let first=0,endA=a.length,endB=b.length;
    while(first<endA&&first<endB&&a[first]===b[first]) first++;
    while(endA>first&&endB>first&&a[endA-1]===b[endB-1]) {endA--;endB--;}
    const n=endA-first,k=endB-first,stride=k+1;
    const table=(n+1)*stride<=400000?new Uint32Array((n+1)*stride):null;
    if(table) for(let i=n-1;i>=0;i--) for(let j=k-1;j>=0;j--) {
      const p=i*stride+j;
      table[p]=a[first+i]===b[first+j]?1+table[p+stride+1]:Math.max(table[p+stride],table[p+1]);
    }
    const rows=[];
    let clipped=false;
    const line=(sign,text)=>{
      if(text.length>2000) clipped=true;
      rows.push(`<span class="${sign==='+'?'add':sign==='-'?'remove':'same'}">${sign} ${e(text.slice(0,2000).replace(/\r$/,'␍'))}</span>`);
    };
    for(let i=Math.max(0,first-2);i<first;i++) line(' ',a[i]);
    let i=0,j=0;
    while((i<n||j<k)&&rows.length<250) {
      const p=i*stride+j;
      if(i<n&&j<k&&a[first+i]===b[first+j]) {line(' ',a[first+i++]);j++;}
      else if(j===k||(i<n&&(!table||table[p+stride]>=table[p+1]))) line('-',a[first+i++]);
      else line('+',b[first+j++]);
    }
    if(i<n||j<k) clipped=true;
    else for(let t=endA;t<Math.min(endA+2,a.length);t++) line(' ',a[t]);
    return `<small>从第 ${Math.max(1,first-1)} 行开始${table?'':' · 已按整段比较'}</small><pre dir="ltr">${rows.join('')}</pre>`+
      (clipped?note('仅展示部分差异，请打开目录核对完整文件。'):'');
  }
  function preview(file,{base,head,mine,merged,binary},discard) {
    if(binary) return note('二进制或较大文件，仅显示文件名。');
    const section=(label,a,b)=>`<section><h3>${label}</h3>${compareText(a,b)}</section>`;
    if(file.conflict) return section('探索副本相对底稿的改动',base,mine)+section('原目录相对底稿的改动',base,head)+
      (!discard&&file.resolvable?section('如采用副本，原目录将发生以下变化',head,mine):'');
    if(discard) return section('将放弃的副本改动',base,mine);
    if(file.identical) return note('副本与原目录内容相同。')+section('从创建时到探索副本',base,mine);
    return section('原目录当前内容 → 合入结果',head,merged)+
      (file.autoMerged?section('从创建时到探索副本',base,mine):'');
  }
  function updateChoices(f) {
    const review=reviews.get(f);
    const conflicts=review.files.filter(file=>file.conflict);
    const choices=[...f.querySelectorAll('[data-resolution]')].filter(input=>input.value);
    for(const input of f.querySelectorAll('[data-resolution]')) {
      const label=input.closest('.tp-change').querySelector('.tp-change-line strong');
      label.textContent={mine:'采用副本',head:'保留原版'}[input.value]||'有冲突';
    }
    review.resolutions=choices.map(input=>({name:review.files[input.dataset.resolution].name,choice:input.value}));
    const unresolved=conflicts.length-choices.length;
    const keep=choices.filter(x=>x.value==='head').length;
    const writes=review.files.filter(file=>!file.identical).length-keep;
    review.blocked=!!unresolved||!writes;
    f.querySelector('[type=submit]').disabled=review.blocked;
    f.querySelector('.tp-danger').textContent=unresolved?
      '还有 '+unresolved+' 项冲突。请展开差异逐项选择。若路径不可用，请先修复后重新审阅。':
      !writes?'没有文件需要写回。若不再需要副本，请选择「放弃副本」。':
      '冲突已处理。保留原版 '+keep+' 项，采用副本 '+(choices.length-keep)+' 项。确认后共写回 '+writes+' 项变更，并清理副本。';
  }
  async function toggleDiff(el) {
    const f=el.form,review=reviews.get(f),box=el.closest('.tp-change').querySelector('.tp-diff');
    const file=review.files[Number(el.dataset.id)];
    box.hidden=!box.hidden;
    el.setAttribute('aria-expanded',String(!box.hidden));
    el.textContent=box.hidden?'查看差异':'收起差异';
    if(box.hidden||box.dataset.loaded) return;
    box.textContent='正在读取差异…';
    try {
      const result=await requestAction('topic.diff',{...review.fields,name:file.name,token:review.token});
      if(!f.isConnected||!$('#dialog').open) return;
      const discard=f.dataset.form==='topic-discard';
      box.innerHTML=preview(file,result,discard);
      if(!discard && file.conflict && file.resolvable) {
        const mine=file.change==='deleted'?'采用副本，删除原文件':file.headExists?'采用副本，覆盖原文件':'采用副本，重新创建文件';
        const head=file.headExists?'保留原文件，忽略副本改动':'保持原目录的删除，忽略副本改动';
        box.insertAdjacentHTML('beforebegin',`<label class="tp-choice">冲突处理
          <select data-resolution="${e(el.dataset.id)}" aria-label="处理 ${e(file.name)} 的冲突">
            <option value="">请选择要保留的版本</option><option value="head">${head}</option><option value="mine">${mine}</option>
          </select></label>`);
      }
      box.dataset.loaded='1';
    } catch(error) {
      box.innerHTML=`<p class="tp-warning" role="alert">${e(error.message)}</p>`;
    }
  }
  async function reviewWorkspace(m,discard) {
    if(!workspace(m)||freeze(m)) throw new Error('请在探索工作区空闲时审阅变更。');
    const title=discard?'放弃探索副本？':'审阅探索变更';
    modal(title,'<p class="tp-loading" role="status">正在核对副本与原目录…</p>');
    const loading=$('#dialog .tp-loading');
    try {
      const {token,files,target}=await requestAction('topic.changes',fields(m));
      if(!loading.isConnected||!$('#dialog').open) return;
      const conflicts=files.filter(f=>f.conflict).length;
      const blocked=!discard&&(conflicts||!files.some(file=>!file.identical));
      const counts=Object.entries(changeNames).map(([key,name])=>name+' '+files.filter(f=>f.change===key).length);
      const warning=discard?'确认后会删除整个探索副本，未合入的文件将丢失。原目录保持不变，对话会归档，无法恢复副本。':
        conflicts?'有 '+conflicts+' 个文件冲突，已暂停合入。请展开差异逐项选择。若要综合双方改动，请先编辑副本再重新审阅。':
        blocked?'没有需要写回的文件变更。可以关闭此窗口继续探索，或放弃副本。':
        '确认后将一次性合入以下全部变更，包括所列删除操作。探索随后归档。';
      const body=`<div class="tp-target"><strong>${discard?'原目录':'合入目标'}</strong> <bdi>${e(target)}</bdi></div>
        <p>${counts.join(' · ')} · 冲突 ${conflicts}</p>
        <p class="${discard||conflicts?'tp-danger':'tp-muted'}">${warning}</p>
        ${files.length?`<ul class="tp-changes">${files.map(changeRow).join('')}</ul>`:''}
        <div>${button('topic-refresh','重新审阅',m.id,'small quiet')}</div>`;
      modal(title,form(discard?'topic-discard':'topic-merge',body,discard?'确认删除副本':'确认整批合入',
        `data-id="${e(m.id)}" data-project="${e(m.projectId)}" data-revision="${m.revision}"`));
      const f=$('#dialog [data-form^="topic-"]');
      f.classList.add('tp-review');
      f.querySelector('[type=submit]').disabled=!!blocked;
      reviews.set(f,{token,files,fields:fields(m),blocked});
      $('#dialog').scrollTop=0;
    } catch(error) {
      if(loading.isConnected&&$('#dialog').open) modal(title,`<p class="form-error" role="alert">${e(error.message)}</p>
        <div class="form-foot">${button('modal-close','关闭')}${button(discard?'topic-discard':'topic-changes','重试',m.id)}</div>`);
    }
  }
  async function click(action,id,el) {
    const m=current();
    if(action==='topic-cancel-clarification') {
      const prompt=el.form,request=questions.get(prompt);
      if(!request||sending.has(id)) return;
      if(request.team) {
        prompt.replaceWith(request.team);
        request.team.elements.text.focus();
      } else {
        inlineQuestions.delete(id);
        draw();
        $('#room-text')?.focus();
      }
      return;
    }
    if(action==='topic-diff') return toggleDiff(el);
    if(['topic-refresh','topic-folder','topic-changes','topic-discard','topic-workspace','topic-lock','topic-tools'].includes(action)&&m?.id!==id)
      throw new Error('话题已切换，请重新打开。');
    if(action==='topic-refresh') return reviewWorkspace(m,el.form.dataset.form==='topic-discard');
    if(action!=='topic-tools'&&el.closest('dialog')) $('#dialog').close();
    const show=(title,body,confirm,extra='')=>modal(title,form(action,body,confirm,
      `data-id="${e(m?.id||'')}" data-project="${e(projectId)}" data-revision="${m?.revision||0}" ${extra}`));
    switch(action) {
      case 'topic-ensure': return go((await post('topic.ensure',{projectId})).id);
      case 'topic-open': return go(id);
      case 'topic-reference': {
        const a=byId('artifacts',id);
        if(m?.id!==el.dataset.topic||freeze(m)||!a?.preview||a.deleted||a.projectId!==m.projectId)
          throw new Error('请在原话题空闲时引用可用的预览图。');
        const linked=refs.get(m.id)||[];
        if(linked.includes(id)) return say('已引用此图');
        if(linked.length+attachments.get(m.id).length>=32) throw new Error(referenceLimitMessage);
        saveRefs(m.id,[...linked,id]);
        draw();
        $('#room-text')?.focus();
        return;
      }
      case 'topic-tools': case 'topic-lock': {
        const tools=action==='topic-tools';
        if(freeze(m)||forcedReadOnly(m)||tools&&(readOnly(m)||!toolsAvailable(m))) return;
        if(busyActions.has('click:topic-'+(tools?'lock':'tools')+':'+id)) return;
        if(m.revision!==Number(tools?el.dataset.revision:el.form.dataset.revision)) throw new Error('话题已更新，请核对后重试。');
        const controls=document.querySelectorAll('.tp-composer [type=submit]:enabled,.tp-lock:enabled,.tp-switch:enabled');
        controls.forEach(b=>b.disabled=true);
        try {
          if(tools) await post('topic.tools',{...fields(m),enabled:m.externalTools!==true});
          else await post('topic.lock',{...fields(m),readOnly:!readOnly(m)});
          if(el.isConnected&&el.closest('dialog[open]')&&current()?.id===id) modal('话题设置',inspector(current()));
        } finally { controls.forEach(b=>{if(b.isConnected) b.disabled=false;}); }
        return;
      }
      case 'topic-result': {
        const room=selected('meetings',id),source=selected('meetings',room?.sourceTopicId);
        if(!source||freeze(source)) throw new Error('来源话题暂不可用，请在话题空闲且未归档时带回。');
        const answer=room.entries.findLast(v=>!v.superseded&&['worker','coordinator'].includes(v.role));
        return modal('带回「'+source.title+'」',form('topic-result',
          field('确认要带回的文字',textarea('text','写下协作结论',answer?.text,7))+note('只带回这段文字，不复制协作记录或附件。'),
          '带回结论',`data-id="${e(source.id)}" data-project="${e(projectId)}" data-revision="${source.revision}" data-room="${e(id)}"`));
      }
      case 'topic-withdraw-outcome': {
        const outcome=m&&outcomes(m).find(o=>o.roomId===id);
        if(!outcome||m.id!==el.dataset.topic||freeze(m)) throw new Error('话题或协作成果已变化，请重新核对。');
        return show('撤销「'+outcome.title+'」的回流？',
          note('后续对话和协作不再自动参考这次成果。')+
          note('保留验收记录、历史消息和手动固定的内容，不会回退代码或删除文件。'),
          '确认撤销回流',`data-room="${e(id)}"`);
      }
      case 'topic-info': return modal('话题设置',inspector(m));
      case 'topic-earlier': {
        const before=$('.tp-stream').scrollHeight;
        limits.set(id,(limits.get(id)||60)+60);
        draw();
        $('.tp-stream').scrollTop+=$('.tp-stream').scrollHeight-before;
        return;
      }
      case 'topic-locate': {
        limits.set(m.id,m.entries.length);
        draw();
        const node=document.getElementById('entry-'+id);
        node?.scrollIntoView({block:'center'});
        node?.classList.add('tp-highlight');
        return;
      }
      case 'topic-log': {
        const r=runFor(id);
        if(!r) return;
        const view=runDetails({...r,retriedBy:true,error:rejectedInput(r)?
          '旧版讨论未能处理附件，消息未提交给模型。可使用缓存的原件重试。':r.error});
        modal('运行记录',view.replace('<details ','<details open '));
        return;
      }
      case 'topic-redraft': {
        const r=runFor(id),v=m.entries.find(entry=>entry.runId===id&&entry.role==='user');
        if(!v||freeze(m)||!rejectedInput(r)||r.roomId!==m.id) throw new Error('请在原话题空闲时重新编辑。');
        const key=draft(m.id);
        if(sessionStorage.getItem(key)||attachments.get(m.id).length||refs.get(m.id)?.length)
          throw new Error('输入框已有草稿，请先处理草稿再重新编辑。');
        const worker=workers().find(w=>w.id===v.workerId);
        if(!worker) throw new Error('原回复人已离职，请手动选择其他员工。');
        const label=workers().some(w=>w.id!==worker.id&&w.name===worker.name)?employeeLabel(worker):worker.name;
        const addressed=worker.id!==m.leadId;
        if(addressed) sessionStorage.setItem(key+'.mention',JSON.stringify({id:worker.id,label}));
        sessionStorage.setItem(key,(addressed?'@'+label+' ':'')+v.text);
        saveRefs(m.id,v.artifactIds);
        active.set(m.id,{scope:v.scope||'topic'});
        draw();
        $('.tp-composer textarea')?.focus();
        return;
      }
      case 'topic-new': return show('新建独立话题',titleField(id?('与'+workerName(id)+'的对话').slice(0,100):'')+
        ownerField(id||m?.leadId)+option('noPersonalMemory','关闭个人记忆')+
        note('新话题沿用岗位和项目规范，不复制主会话。负责人可以随时调整。'),'创建话题');
      case 'topic-rename': return show('重命名话题',titleField(m.title),'保存');
      case 'topic-folder': return requestAction('folder.open',{projectId,meetingId:m.id});
      case 'topic-changes': return reviewWorkspace(m,false);
      case 'topic-discard': return reviewWorkspace(m,true);
      case 'topic-workspace': return show('启用独立工作区',workspaceFields(m,false),'创建副本');
      case 'topic-split': {
        const i=id?m.entries.findIndex(v=>v.id===id):m.entries.length;
        if(i<0) throw new Error('未找到切点。');
        const end=m.entries[i-1];
        const excerpt=end?'「'+end.text.slice(0,72)+'」':'空白会话';
        return show(id?'回溯拆出探索':'从现在开始探索',titleField('')+
          note(id?'原话题保留到 '+excerpt+'。其后 '+(m.entries.length-i)+' 条消息移到探索，相关待审建议自动撤下。':
            '探索继承当前话题，之后的对话各自独立。')+
          (m.exploration?note('嵌套探索无法创建独立工作区。'):workspaceFields(m,true))+
          note('探索不产生记忆建议。已写入的文件、已确认的记忆与项目规范不会回退。拆分本身不调用模型。'),
          '拆出探索',`data-entry="${e(id)}"`);
      }
      case 'topic-return': {
        const parent=pick(m.sourceTopicId,main());
        if(!parent||freeze(parent)) throw new Error('上级会话正在运行或已归档，请稍后再带回。');
        const v=m.entries.find(v=>v.id===id);
        return show('带回「'+parent.title+'」',field('确认要带回的文字',textarea('text','写下结论',v.text,7))+
          note('只追加上面这段文字，下一次发言时生效。不复制原会话、附件或记忆。'),'确认带回',
          `data-entry="${e(id)}" data-parent="${parent.revision}"`);
      }
      case 'topic-pin': return post('topic.pin',{...fields(m),entryId:id});
      case 'topic-restore': return post('topic.restore',fields(m),'已恢复话题');
      case 'topic-archive': return show(m.exploration?'归档这次探索？':'归档话题？',
        note('对话会移至已归档，可随时恢复。其他会话不会收到通知。已带回的结论和已交付的文件保留。'),'归档');
      case 'topic-members': return show('调整话题成员',ownerField(m.leadId)+
        field('常用成员',checkboxes(workers(),m.participantIds))+
        note('负责人默认回复。可以临时点名其他人加入，移出成员不会删除历史发言。'),'保存');
      case 'topic-clean': return show('重新开始上下文',note('下次从新会话开始，旧记录仍可查阅，岗位和已确认项目规范继续生效。')+
        (outcomes(m).length?note('已回流的协作成果不再自动带入，已验收的代码和文件保留。'):'')+
        (m.pinnedIds.length?option('keepPins','保留 '+m.pinnedIds.length+' 条固定内容',true):'')+
        option('noPersonalMemory','关闭个人记忆，不读取或提议个人经验',m.noPersonalMemory),'重新开始');
      case 'topic-delegate': return show('单独委托',titleField('')+ownerField(workers().find(w=>w.id!==m.leadId)?.id||m.leadId)+
        field('交办内容',textarea('text','任务目标、范围和交付要求',pinList(m).map(v=>v.text).join('\n'),5))+
        note('另开独立话题，由一名员工直接执行。只交接上方文字，允许按该员工的执行权限操作工作区。原话题可以继续使用。'),'委托执行');
      case 'topic-auto': return confirmTeam(m);
    }
  }
  // Asking a follow-up is a local interaction. Keep the original draft or
  // the entire team editor intact until the server accepts the request.
  function ask(el,m,request,{workerId,question}) {
    const {team,body,source}=request;
    if(team&&!el.closest('dialog[open]')) return;
    const prompt=document.createElement('form');
    Object.assign(prompt.dataset,{form:'topic-clarify',id:m.id,project:m.projectId,revision:m.revision});
    prompt.className='form tp-clarify'+(team?'':' tp-composer');
    const text=team?body.text:source.original.trim()||body.text;
    prompt.innerHTML=`
      <div class="tp-question">
        <p class="tp-request">${e(text)}${body.clarification?'\n补充 · '+e(body.clarification):''}</p>
        <div role="status"><strong>${e(employeeLabel(byId('workers',workerId)))}</strong>
          <p id="tp-question-text">${e(question)}</p></div>
      </div>
      <textarea name="clarification" rows="2" required maxlength="2000" aria-labelledby="tp-question-text" placeholder="补充要修改的对象或文件名…"></textarea>
      <p class="form-error" role="alert"></p>
      <div class="form-foot">${button('topic-cancel-clarification',team?'返回编辑':'取消发送',m.id,'quiet')}
        <button class="primary" type="submit">${team?'补充并启动协作':'补充并发送'}</button>
      </div>`;
    prompt.addEventListener('keydown',ev=>{
      if(ev.key==='Enter'&&(ev.ctrlKey||ev.metaKey)&&!ev.isComposing) {
        ev.preventDefault();
        if(!sending.has(m.id)) prompt.requestSubmit();
      }
    });
    questions.set(prompt,request);
    if(team) el.replaceWith(prompt);
    else {
      inlineQuestions.set(m.id,prompt);
      if(tab!=='home'||current()?.id!==m.id) return;
      draw();
    }
    const quote=prompt.querySelector('.tp-request');
    quote.scrollTop=quote.scrollHeight;
    prompt.elements.clarification.focus();
  }
  async function dispatch(el,m,request) {
    const {action,body,source,team}=request,id=m.id;
    const answer=el.elements.clarification;
    let result;
    sending.add(id);
    if(answer) answer.readOnly=true;
    try {
      if(source&&!body.artifactIds) body.artifactIds=[...source.linked,...await attachments.upload(el,source.files)];
      if(team&&!el.closest('dialog[open]')) return;
      // Preserve the request ID only when retrying an identical failed POST.
      // Each accepted clarification, even a repeated one, starts a fresh turn.
      const key=JSON.stringify([action,body]),previous=pendingSends.get(id);
      const requestId=previous?.key===key?previous.requestId:crypto.randomUUID();
      pendingSends.set(id,{key,requestId});
      result=await requestAction(action,{...body,requestId});
      pendingSends.delete(id);
    } finally {
      if(answer) answer.readOnly=false;
      sending.delete(id);
    }
    if(result.clarification) {
      const recipients=body.memberIds||[body.workerId];
      if(result.id!==id||result.revision!==body.revision||!result.clarification.question||
         !recipients.includes(result.clarification.workerId))
        throw new Error('话题已更新，请核对后重试。');
      return ask(el,m,request,result.clarification);
    }
    if(source) clearSent(id,source);
    inlineQuestions.delete(id);
    await refresh(true);
    if(team) {
      if(!el.closest('dialog[open]')||projectId!==body.projectId) return;
      $('#dialog').close();
      return clickAction('meeting-open',result.id);
    }
    if(tab==='home'&&current()?.id===id) {
      const stream=$('.tp-stream');
      if(stream) stream.scrollTop=stream.scrollHeight;
      $('#room-text')?.focus({preventScroll:true});
    }
  }
  async function send(el,fd,m) {
    if(changing(m)) throw new Error('正在切换话题权限，请稍候。');
    if(freeze(m)) throw new Error('请等待本轮结束。');
    const original=el.elements.text.value;
    const {worker,marks,people,error}=recipients(m,original);
    if(error) throw new Error(error);
    const id=m.id,files=[...attachments.get(id)],linked=[...(refs.get(id)||[])];
    const source={original,files,linked,people,scope:fd.get('scope')};
    const discussion=people.length>1&&readOnly(m);
    if(discussion&&!data.capabilities?.topicDiscuss) throw new Error(discussionUpgrade);
    if(people.length>1&&!discussion) return confirmTeam(m,source);
    const text=stripMarks(original,marks).trim();
    if(!text&&!files.length&&!linked.length) throw new Error('请输入消息。');
    const action=discussion?'topic.discuss':'topic.send';
    const body={...fields(m),scope:source.scope,...(discussion?
      {memberIds:people.map(p=>p.worker.id),text:original.trim()}:
      {workerId:worker.id,text:text||'请查看附件。',...(people.length===1?{mentioned:true}:{})})};
    return dispatch(el,m,{action,body,source});
  }
  async function submit(el,fd) {
    const {id,form:type,revision,project,entry:entryId,parent}=el.dataset;
    const value=k=>String(fd.get(k)||'').trim();
    const m=selected('meetings',id);
    if(type!=='topic-new'&&(!m||m.revision!==Number(revision))) throw new Error('话题已更新，请核对后重试。');
    if(type==='topic-send') return send(el,fd,m);
    if(project!==projectId) throw new Error('项目已切换，请重新选择。');
    if(type==='topic-clarify') {
      const request=questions.get(el),answer=value('clarification');
      if(!request||current()?.id!==id||freeze(m)||changing(m)) throw new Error('话题状态已变化，请返回编辑后重试。');
      if(!answer) throw new Error('请补充要修改的对象。');
      const clarification=[request.body.clarification,answer].filter(Boolean).join('\n');
      return dispatch(el,m,{...request,body:{...request.body,clarification}});
    }
    const body=m?fields(m):{projectId};
    const title=value('title'),workerId=value('workerId'),noPersonalMemory=fd.has('noPersonalMemory');
    const text=value('text'),memberIds=fd.getAll('members');
    let result;
    switch(type) {
      case 'topic-new': result=await post('topic.create',{projectId,title,workerId,noPersonalMemory});break;
      case 'topic-delegate': result=await post('topic.delegate',{...body,title,workerId,text},'已单独委托');break;
      case 'topic-result': result=await post('topic.result',{...body,linkedId:el.dataset.room,text},'协作结论已带回');break;
      case 'topic-withdraw-outcome': await post('topic.withdrawOutcome',{...body,linkedId:el.dataset.room},'已撤销回流，工程文件保留');break;
      case 'topic-rename': await post('topic.rename',{...body,title});break;
      case 'topic-split': {
        const copy=!m.exploration&&fd.has('workspace');
        result=await post('topic.split',{...body,title,entryId,workspace:copy,...(copy?{baseWorkerId:value('baseWorkerId')}:{})},
          copy?'已创建探索副本，尚未调用模型':'已拆出探索，尚未调用模型');
        break;
      }
      case 'topic-workspace':
        await post('topic.workspace',{...body,baseWorkerId:value('baseWorkerId')},'已创建探索副本');
        active.delete(m.id);
        break;
      case 'topic-merge':
      case 'topic-discard': {
        const review=reviews.get(el),discard=type==='topic-discard';
        if(!workspace(m)||freeze(m)||!review?.token||review.blocked) throw new Error('请先重新审阅工作区变更。');
        await post(discard?'topic.discard':'topic.merge',{...body,token:review.token,confirmed:true,resolutions:review.resolutions},
          discard?'已删除探索副本，对话已归档':'已合入变更，探索已归档');
        active.delete(m.id);
        result={id:m.sourceTopicId||main()};
        break;
      }
      case 'topic-return': result=await post('topic.return',{...body,text,entryId,parentRevision:Number(parent)},'结论已带回');break;
      case 'topic-members': await post('topic.members',{...body,leadId:workerId,participantIds:[...new Set([workerId,...memberIds])]},'已更新成员');active.delete(id);break;
      case 'topic-clean': await post('topic.clean',{...body,noPersonalMemory,keepPins:fd.has('keepPins')},'已重开上下文');active.delete(id);break;
      case 'topic-archive': await post('topic.archive',body,'已归档，可随时恢复');result={id:m.sourceTopicId||main()};break;
      case 'topic-auto': return launchTeam(el,m,text,value('context'),memberIds);
    }
    $('#dialog').close();
    if(result) go(result.id);
    else draw();
  }
  document.addEventListener('change',ev=>{
    const f=ev.target.form;
    if(f?.dataset.form==='topic-merge'&&ev.target.matches('[data-resolution]')) return updateChoices(f);
    if(f?.dataset.form==='topic-split'&&ev.target.name==='workspace') {
      const enabled=ev.target.checked;
      f.querySelector('[data-workspace-base]').hidden=!enabled;
      f.elements.baseWorkerId.disabled=!enabled;
      f.querySelector('[data-workspace-off]').hidden=enabled;
      return;
    }
  });
  return {welcome,render,submit,click};
})();

// Topic actions address one run. In a collaboration they address either
// one employee or everyone in the current batch of work.
const workUI=(()=>{
  const reviews=new WeakMap();
  const names={created:'移除新增文件',modified:'还原修改',deleted:'恢复删除的文件'};
  const person=id=>employeeLabel(byId('workers',id));
  const visible=el=>!!el?.closest('dialog[open]');
  const running=r=>activeRun(r)||r?.status==='stopping';
  const enabled=m=>data.capabilities?.workUndo&&!syncUI.readOnly()&&!m.archived;
  const eligible=r=>r?.undoable&&!r.undone&&!r.retriedBy&&!r.recoveryError&&!r.unconfirmed&&
    (r.status==='completed'?!!r.undoProof:!r.superseded);
  function target(r) {
    if(r.undone) return '<small class="tp-undone">已撤销</small>';
    if(!r.workTarget) return '';
    return `<span class="tp-work-target">处理对象 <bdi>${e(r.workTarget)}</bdi></span>`;
  }
  function controls(m,r,live) {
    const attrs='aria-haspopup="dialog"'+(r?` data-run="${e(r.id)}"`:' data-whole');
    if(live) return button('work-correct',r?'停下改错':'暂停并改错',m.id,'small',attrs);
    return button('work-undo','撤销修改',m.id,'small quiet',attrs)+button('work-correct','改错了',m.id,'small quiet',attrs);
  }
  function topic(m,r,live=false) {
    if(!eligible(r)||r.roomId!==m.id||r.projectChat||m.readOnly||m.exploration||!enabled(m)) return '';
    return live?`<div class="tp-work-line">${target(r)}${controls(m,r,true)}</div>`:controls(m,r,false);
  }
  function team(m) {
    if(!m.topicHandoff||!enabled(m)) return;
    const runs=roomRuns(m),latest=new Map();
    for(const r of runs) if(eligible(r)&&r.roomRole==='worker'&&r.undoBatch===(m.undoBatch||m.id)&&
      !latest.has(r.workerId)) latest.set(r.workerId,r);
    if(!latest.size) return;
    const replies=new Set(m.entries.filter(v=>v.role==='worker'&&!v.undone).map(v=>v.runId));
    const buttons=new Map(),rows=[];
    for(const r of latest.values()) {
      if(replies.has(r.id)) buttons.set(r.id,controls(m,r,false));
      else rows.push(`<div class="tp-work-line"><strong>${e(person(r.workerId))}</strong>${target(r)}
        <div class="actions">${controls(m,r,running(r))}</div></div>`);
    }
    const live=runs.some(running)||m.stoppingIds?.length||m.pendingCoordination;
    const footer=`<div class="tp-work-group">${rows.join('')}
      <div class="tp-work-line"><strong>整次协作</strong><div class="actions">${controls(m,null,live)}</div></div></div>`;
    return {buttons,footer};
  }
  function heading(ctx) {
    return (ctx.correct?'改错了':'撤销修改')+' · '+(ctx.whole?'整次协作':person(ctx.workerId));
  }
  function show(ctx,body) {
    modal(heading(ctx),`<form class="form tp-work-review" data-form="work-confirm" data-id="${e(ctx.meetingId)}">
      ${body}</form>`);
    const el=$('#dialog-body form');
    reviews.set(el,ctx);
    return el;
  }
  const cancel=()=>button('modal-close','取消','','quiet');
  const recheck=ctx=>button('work-refresh','重新核对',ctx.meetingId,'quiet');
  function issue(ctx,message) {
    show(ctx,`<p role="alert">${e(message)}</p><div class="form-foot">${cancel()}${recheck(ctx)}</div>`);
  }
  function review(ctx,preview) {
    const {files,conflicts,running:live,request}=preview;
    const block=!live&&conflicts.length;
    const scope=ctx.whole?'本轮协作中所有员工的修改':ctx.team?'该员工在本轮协作中的全部修改':'该员工本轮的修改';
    const effect=block?'本次核对涉及'+scope+'。':'仅撤销'+scope+(ctx.team&&!ctx.whole?'，保留其他人的成果。':'。');
    const stop=ctx.team?'这会暂停整次协作。其他员工已完成的工作会保留。':'这会停止本轮执行。';
    const impact=ctx.whole?'确认后将新建协作，按你补充的要求重做。':
      ctx.team?'确认后由该员工在原协作中重做。':'确认后由该员工在本话题重做。';
    const list=files.map(f=>{
      const preserved=live||block?'':[...new Set(f.preservedWorkerIds)].map(person).join('、');
      return `<li><span>${preserved?'仅撤销所选改动':e(names[f.change]||f.change)}</span><bdi>${e(f.name)}</bdi>
        <small>${e(f.shared?'共享工程':person(f.workerId)+' 的工位')}</small>
        ${preserved?`<small class="tp-work-preserved">保留 ${e(preserved)} 的后续修改</small>`:''}</li>`;
    }).join('');
    const action=live?(ctx.team?'暂停整次协作':'停止本轮执行'):ctx.correct?'撤销并重做':'确认撤销修改';
    const el=show(ctx,`
      ${request?`<details><summary>查看原要求</summary><p>${e(request)}</p></details>`:''}
      <p class="tp-work-scope">${e(live?stop+'停止后请再次核对文件，确认前不会执行撤销。':effect)}</p>
      ${list?`<div><strong>涉及 ${files.length} 个文件</strong><ul class="tp-work-files">${list}</ul></div>`:
        live||block?'':'<p>没有需要还原的工程文件。确认后会将所选工作标记为已撤销。</p>'}
      ${conflicts.length?`<section class="tp-work-conflict" role="alert"><strong>以下文件存在冲突，整批均不会撤销</strong>
        <p>后续修改与所选改动重叠，或无法安全分离。</p>
        <ul>${conflicts.map(name=>'<li>'+e(name)+'</li>').join('')}</ul></section>`:''}
      ${ctx.correct&&!live?field('正确的对象或文件名',textarea('target',ctx.whole?'写下共同目标，或 @员工 分别说明':'填写已有的工作对象或工程文件名',ctx.target,2))+
        (block?'':'<small>'+e(impact)+'</small>'):''}
      <small>仅还原工作站记录的工程文件。已发送的消息、外部服务中的操作无法撤回。</small>
      <p class="form-error" role="alert"></p>
      <div class="form-foot">${cancel()}${recheck(ctx)}${block?'':`<button type="submit" class="primary">${action}</button>`}</div>`);
    if(!block) el.elements.target?.focus();
  }
  async function inspect({projectId:owner,meetingId,selection,workerId,team,whole,correct,target},stopping=false) {
    const ctx={projectId:owner,meetingId,selection,workerId,team,whole,correct,target};
    const wait=show(ctx,`<p role="status">${stopping?'正在等待执行停止…':'正在核对修改…'}</p>
      <div class="form-foot">${button('modal-close','关闭')}</div>`);
    try {
      const until=Date.now()+30000;
      let m;
      do {
        await refresh(true);
        if(!visible(wait)) return;
        m=selected('meetings',ctx.meetingId);
        if(!m||ctx.projectId!==projectId||!enabled(m)) throw new Error('项目或权限已变化，请关闭后重新核对。');
        if(!stopping||(!m.stoppingIds?.length&&!projectRows('runs').some(r=>r.roomId===m.id&&running(r)))) break;
        if(Date.now()>until) throw new Error('仍在等待执行停止。停止后可重新核对。');
        await new Promise(resolve=>setTimeout(resolve,400));
      } while(visible(wait));
      if(!visible(wait)) return;
      const fields={projectId,meetingId:m.id,revision:m.revision,...ctx.selection};
      // Each preview must be computed against the current files. Never
      // attach an idempotency key or reuse a token after stopping a run.
      const preview=await requestAction('work.preview',fields);
      if(!visible(wait)) return;
      review({...ctx,fields,preview},preview);
    } catch(err) {
      if(visible(wait)) issue(ctx,err.message);
    }
  }
  function open(action,id,el) {
    if(action==='work-refresh') {
      const ctx=reviews.get(el.form);
      if(ctx&&!busyActions.has('form:work-confirm:'+id))
        return inspect({...ctx,target:el.form.elements.target?.value??ctx.target});
      return;
    }
    const m=selected('meetings',id),r=runFor(el.dataset.run);
    const team=m?.mode==='collaboration',whole=team&&el.hasAttribute('data-whole');
    if(!m||!enabled(m)||(team&&!m.topicHandoff)||(!whole&&(!eligible(r)||r.roomId!==id)))
      throw new Error('这次工作的状态已变化，请重新核对。');
    const selection=whole?{}:team?{workerId:r.workerId}:{runId:r.id};
    return inspect({projectId,meetingId:id,team,whole,workerId:r?.workerId,selection,correct:action==='work-correct'});
  }
  async function confirm(el,fd) {
    const ctx=reviews.get(el),preview=ctx?.preview;
    if(!preview?.token||ctx.projectId!==projectId||syncUI.readOnly()||(!preview.running&&preview.conflicts.length))
      throw new Error('当前无法执行，请重新核对。');
    const action=preview.running?'work.stop':ctx.correct?'work.correct':'work.undo';
    const body={...ctx.fields,token:preview.token};
    if(action==='work.correct') {
      body.target=String(fd.get('target')||'').trim();
      if(!body.target) throw new Error('请填写正确的对象或文件名。');
    }
    const key=JSON.stringify([action,body]);
    if(ctx.key!==key) Object.assign(ctx,{key,requestId:crypto.randomUUID()});
    const result=await requestAction(action,{...body,requestId:ctx.requestId});
    if(preview.running&&visible(el)) return inspect(ctx,true);
    await refresh(true);
    if(!visible(el)) return;
    $('#dialog').close();
    say(result.corrected?'已撤销原修改，并提交更正要求。':'已撤销修改。');
    if(result.corrected&&ctx.whole&&result.id!==ctx.meetingId) return clickAction('meeting-open',result.id);
    if(ctx.team&&tab==='meetings'&&meetingId===ctx.meetingId) roomThread.latest();
    if(!ctx.team&&result.corrected&&tab==='home') {
      const stream=$('.tp-stream');
      if(stream?.dataset.worker===ctx.meetingId) stream.scrollTop=stream.scrollHeight;
    }
  }
  return {topic,target,team,open,confirm};
})();

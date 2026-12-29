'use strict';

// The workbench has one timeline per employee. The selected routing hint applies
// to the next message only and follows that employee's draft across tab changes.
const conversations = (() => {
  const hints = new Map();
  const deliveries = {saved:'已保存',pending:'等待送达',sending:'发送中',sent:'已送达',processed:'已处理',failed:'处理失败',withdrawn:'已撤回'};
  const modes = {solo:'独立任务',assisted:'授权协作',managed:'PM 委托'};
  const taskNames = {paused:'已暂停',assisting:'等待协作',waiting:'等你回复'};
  const filters = {all:'全部',message:'消息',task:'任务',archive:'已归档',file:'文件',meeting:'会议'};
  const short = (text,n=50) => {
    const chars=Array.from(String(text || '').trim().replace(/\s+/g,' '));
    return chars.slice(0,n).join('')+(chars.length>n?'…':'');
  };
  const dateKey = stamp => {
    const d=new Date(stamp);
    return [d.getFullYear(),d.getMonth()+1,d.getDate()].map(s=>String(s).padStart(2,'0')).join('-');
  };
  const btn = (action,label,id,cls='small quiet',extra='') => button('cv-'+action,label,id,cls,extra);
  const chip = (action,label,id) => btn(action,label,id,'small cv-link');
  const held = r => ['running','waiting','waiting_approval'].includes(r.status);
  const ongoing = r => activeRun(r) || r.status==='paused';
  const status = t => t.archivedAt?'已归档':taskNames[t.status] || statusText[t.status] || t.status;
  const tag = t => badge(status(t)===statusText[t.status]?t.status:status(t));
  const standalone = t => t?.workflow==='direct';
  function roleOf(m,ctx) {
    if(m.role==='system') return '系统';
    if(m.role!=='user') return ctx.worker.name;
    const r=ctx.byRun.get(m.runId);
    if(!m.delivery && r?.source==='pm') return 'PM 派发';
    if(!m.delivery && r?.kind==='room-coordinate') return '会议室';
    return '你';
  }
  const targetOf = (m,ctx) => m.taskId || ctx.byRun.get(m.runId)?.taskId;
  // Desktop polling retains unchanged collections. Index large ones only
  // when a new array arrives so a progress tick never scans all project files.
  const grouped=new WeakMap();
  function forWorker(key,worker) {
    const rows=list(key);
    let groups=grouped.get(rows);
    if(!groups) {
      groups=new Map();
      for(const row of rows) {
        if(key==='artifacts' && row.deleted) continue;
        const id=row.projectId+'/'+row.workerId;
        if(!groups.has(id)) groups.set(id,[]);
        groups.get(id).push(row);
      }
      grouped.set(rows,groups);
    }
    return groups.get(worker.projectId+'/'+worker.id) || [];
  }
  const context = worker => {
    const project=byId('projects',worker.projectId);
    const own = key=>forWorker(key,worker);
    const runs=own('runs').filter(r=>!r.adjustment && !['import','restore'].includes(r.kind));
    const messages=own('messages');
    const byRun=new Map(runs.map(r=>[r.id,r]));
    const byMessage=new Map(messages.map(m=>[m.id,m]));
    const approvals=projectRows('approvals').filter(a=>a.workerId===worker.id || byRun.has(a.runId));
    const files=own('artifacts');
    const taskIds=new Set([...runs,...messages].map(m=>m.taskId));
    const tasks=sortRecent(projectRows('tasks').filter(t=>t.ownerId===worker.id || taskIds.has(t.id) ||
      t.items?.some(i=>i.workerId===worker.id)));
    const byTask=new Map(tasks.map(t=>[t.id,t]));
    const queue=runs.filter(r=>r.status==='queued').sort((a,b)=>a.queueOrder-b.queueOrder);
    const active=runs.find(held);
    const paused=runs.filter(r=>r.status==='paused');
    const canSend=!worker.dismissedAt && !project.blockedReason && !syncUI.readOnly();
    return {project,worker,runs,messages,byRun,byMessage,approvals,files,tasks,byTask,queue,active,paused,canSend};
  };
  const canAppend = (t,ctx) => t && !t.archivedAt &&
    (standalone(t) ? t.ownerId===ctx.worker.id : !t.workflow && t.items?.some(i=>i.workerId===ctx.worker.id && i.runId)) &&
    !['completed','cancelled','draft','drafting'].includes(t.status);
  const needsApproval = (t,ctx) => ctx.approvals.some(a=>a.taskId===t.id && a.kind==='support' && a.status==='pending');
  const canAsk = (t,ctx) => standalone(t) && t.mode==='solo' && !t.noSupport &&
    t.ownerId===ctx.worker.id && ['review','waiting'].includes(t.status) && !t.archivedAt && !needsApproval(t,ctx);
  const canAuthorize = (t,ctx) => standalone(t) && t.mode!=='managed' && !t.pendingSupport &&
    canAppend(t,ctx) && !['assisting','failed'].includes(t.status) && !needsApproval(t,ctx);
  const taskLabel = t => modes[t.mode] || (t.workflow==='meeting'?'会议分工':'协作工单');
  function reference(m,ctx,action) {
    return '<div class="cv-reference">'+btn('locate',roleOf(m,ctx)+' · '+short(m.content,88),m.id,'small cv-link')+(action||'')+'</div>';
  }
  const {update,pageSize}=chatWindow;
  let view;
  function textBubble(id,content='',actions='',inDialog=false) {
    const key=(inDialog?'cv-detail-text-':'cv-text-')+id;
    return `<div class="rt-bubble"><p class="copy rt-text" id="${e(key)}">${e(content.slice(0,1600))}</p>
      <div class="rt-actions">${btn('toggle','展开全文',id,'small rt-toggle',`hidden aria-expanded="false" aria-controls="${e(key)}"`)}${actions}</div></div>`;
  }
  function fullText(ctx,id) {
    return id.startsWith('live-')?ctx.byRun.get(id.slice(5))?.partialText:ctx.byMessage.get(id)?.content;
  }
  function setExpanded(record,open) {
    const {body,content,toggle}=record;
    body.closest('.cv-msg').classList.toggle('rt-open',open);
    body.textContent=open?content:content.slice(0,1600);
    toggle.textContent=open?'收起':'展开全文';
    toggle.setAttribute('aria-expanded',String(open));
  }
  function measure(root=view.entries) {
    const expanded=root===view.entries?view.expanded:detailPages.expanded;
    const records=Array.from(root.querySelectorAll('.rt-toggle'),toggle=>{
      const id=toggle.dataset.id, body=toggle.closest('.rt-bubble').querySelector('.rt-text');
      const record={body,toggle,content:fullText(view.ctx,id)||''};
      if(expanded.has(id) && toggle.getAttribute('aria-expanded')!=='true') setExpanded(record,true);
      return record;
    });
    chatWindow.measure(records);
  }
  function toggleText(toggle,id) {
    const detail=toggle.closest('#cv-detail');
    const expanded=detail?detailPages.expanded:view.expanded;
    const body=toggle.closest('.rt-bubble').querySelector('.rt-text');
    const open=!expanded.has(id);
    if(open) expanded.add(id);
    else expanded.delete(id);
    setExpanded({body,toggle,content:fullText(view.ctx,id)||''},open);
    const stream=detail?$('#dialog'):view.stream;
    const offset=body.closest('.cv-msg').getBoundingClientRect().top-stream.getBoundingClientRect().top;
    if(offset<0) stream.scrollTop+=offset;
    if(!detail) view.follow=atBottom();
  }
  function bubble(m,ctx,inDialog=false) {
    const quoted=ctx.byMessage.get(m.quoteId);
    const r=ctx.byRun.get(m.runId);
    const mine=m.role==='user' && roleOf(m,ctx)==='你';
    const withdrawn=m.delivery==='withdrawn';
    const pending=['pending','saved'].includes(m.delivery);
    const tools=(inDialog?chip('locate','定位原消息',m.id):'')+
      (ctx.canSend && !withdrawn && m.role!=='system'?chip('quote','引用',m.id):'')+
      (pending || m.delivery==='failed'?chip('withdraw','撤回',m.id):'');
    const t=ctx.byTask.get(targetOf(m,ctx));
    const note=deliveries[m.delivery] || '';
    const files=m.artifactIds || (mine && !m.delivery ? r?.artifactIds : []);
    return `<article class="message cv-msg ${mine?'user':''}" ${inDialog?'':'id="cv-msg-'+e(m.id)+'"'} tabindex="-1">
      <div class="message-head"><strong>${e(roleOf(m,ctx))}</strong><time>${e(timeOf(m.createdAt))}</time>
      ${t && !inDialog && t.title!==m.content ? chip('detail',short(t.title,20),t.id) : ''}</div>
      ${quoted?reference(quoted,ctx):''}
      ${withdrawn?'<small>这条要求已撤回</small>':textBubble(m.id,m.content,
        roomLists.workerText(m.id,m.content)+roomLists.workerFiles(m.id,files),inDialog)}
      ${note||tools?`<div class="cv-msg-tools">${note?`<span class="cv-delivery ${pending?'pending':m.delivery==='failed'?'error':''}">${e(note)}</span>`:''}${tools}</div>`:''}
    </article>`;
  }
  function approval(a,ctx) {
    if(a.kind!=='support') return approvalCard(a);
    const t=ctx.byTask.get(a.taskId);
    return `<article class="approval">
      <div class="line"><strong>协作申请</strong>${badge(a.status)}</div>
      <small>${e(ctx.worker.name)} · ${e(t?.title)}</small>
      <p class="copy">${e(a.description)}</p>
      ${a.status==='pending'?`<small>同意后由 PM 协调本次协助，主任务仍由${e(ctx.worker.name)}负责。</small>
        <div class="actions">${button('approve','同意协作',a.id,'small primary')}${button('reject','拒绝',a.id)}</div>`:''}
    </article>`;
  }
  function taskActions(t,ctx) {
    let tools='';
    if(t.meetingId || t.roomId) tools+=btn('meeting','查看会议',t.meetingId || t.roomId);
    if(!t.workflow || t.workflow==='comic') tools+=btn('ticket','查看工单',t.id);
    if(standalone(t) && t.ownerId===ctx.worker.id && t.status==='waiting' && !t.meetingId &&
      !needsApproval(t,ctx) && !ctx.runs.some(r=>r.taskId===t.id && ongoing(r))) {
      tools+=btn('cancel-task','取消任务',t.id,'small quiet destructive');
    }
    if(!ctx.canSend) return tools;
    if(canAppend(t,ctx)) tools+=btn('append','追加要求',t.id);
    if(!standalone(t) || t.ownerId!==ctx.worker.id) return tools;
    if(canAsk(t,ctx)) tools+=btn('support','申请协作',t.id);
    if(!t.archivedAt && t.status==='review') tools+=btn('accept','验收任务',t.id,'small primary');
    if(!t.archivedAt && ['completed','cancelled'].includes(t.status)) tools+=btn('archive','归档',t.id);
    if(['completed','failed','cancelled'].includes(t.status)) tools+=btn('reopen','继续任务',t.id);
    return tools;
  }
  function taskCard(t,ctx) {
    const state=needsApproval(t,ctx)?badge('waiting_approval'):tag(t);
    return `<div class="cv-task"><div class="line">
      <button type="button" class="cv-task-title" data-action="cv-detail" data-id="${e(t.id)}">
        <small>${e(taskLabel(t))}</small><strong>${e(short(t.title,64))}</strong></button>
      ${state}</div><div class="actions">${btn('detail','查看详情',t.id)}${taskActions(t,ctx)}</div></div>`;
  }
  function timeline(ctx) {
    // Link cards to the latest message across the full history before paging.
    const latestRun=new Map(), latestTask=new Map();
    const rows=ctx.messages.map(m=>{
      const taskId=targetOf(m,ctx), row={id:m.id,m,createdAt:m.createdAt};
      if(taskId) latestTask.set(taskId,row);
      if(m.runId) latestRun.set(m.runId,row);
      return row;
    });
    for(const [id,row] of latestRun) row.run=ctx.byRun.get(id);
    for(const t of ctx.tasks) {
      const row=latestTask.get(t.id);
      if(row) row.task=t;
      else if(standalone(t)) rows.push({id:'task-'+t.id,task:t,createdAt:t.createdAt});
    }
    for(const a of ctx.approvals) rows.push({id:'approval-'+a.id,approval:a,createdAt:a.createdAt});
    return rows.sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
  }
  function runButton(r) {
    const status=runStatus(r);
    const label=(statusText[status] || status)+' · 执行记录'+(r.shared?' · Shared/Workspace':'');
    const retry=failedRun(r) && !r.retriedBy && !byId('workers',r.workerId)?.dismissedAt;
    return '<div class="actions">'+btn('events',label,r.id,'small cv-link','aria-haspopup="dialog"')+
      (retry?button('run-retry','重试此步骤',r.id):'')+'</div>';
  }
  function rowHTML(row,ctx) {
    const {m,run:r,task:t}=row;
    if(row.approval) return approval(row.approval,ctx);
    const html=m?[bubble(m,ctx)]:[];
    if(r) {
      if(r.partialText && ['running','waiting'].includes(r.status) && !['room-coordinate','room-review','profile','plan'].includes(r.kind)) {
        html.push(`<article class="message cv-msg"><div class="message-head"><strong>${e(ctx.worker.name)}</strong>${badge(runStatus(r))}</div>${textBubble('live-'+r.id,r.partialText)}</article>`);
      }
      const feedback=runFeedback(r,m.content);
      if(feedback) html.push(feedback);
      else if(failedRun(r) && r.error && m.content!==r.error) html.push('<div class="form-error">'+e(short(r.error,260))+'</div>');
      if(!ctx.byTask.has(targetOf(m,ctx)) || failedRun(r)) html.push(runButton(r));
      if(r.status==='paused' && ctx.canSend) html.push(btn('resume','恢复执行',r.id));
    }
    if(t) html.push(taskCard(t,ctx));
    return html.join('');
  }
  function composer(ctx) {
    const {worker:w,project:p,canSend,tasks,byTask}=ctx;
    if(w.dismissedAt) return '<div class="composer archived-note">员工已离职，工位记录可继续查阅。</div>';
    const locked=canSend?'':'disabled';
    const hint=hints.get(w.id) || {};
    const target=byTask.get(hint.taskId);
    const quote=ctx.byMessage.get(hint.quoteId);
    const linked=refs.get(w.id) || [];
    const pm=p.pmId===w.id;
    const appendable=tasks.filter(t=>canAppend(t,ctx));
    const route=hint.taskId?hint.mode+':'+hint.taskId:(hint.mode || 'auto');
    const option=(key,name)=>`<option value="${e(key)}" ${route===key?'selected':''}>${e(name)}</option>`;
    const support=tasks.filter(t=>canAsk(t,ctx));
    const collaboration=appendable.filter(t=>canAuthorize(t,ctx));
    const stale=hint.taskId && !(hint.mode==='collaborate'?canAuthorize(target,ctx):canAppend(target,ctx));
    const choices=option('auto','自动判断')+option('new',pm?'委托 PM':'新建任务')+option('chat','日常沟通')+
      (pm?'':option('collaborate','新建多人协作任务'))+
      (appendable.length?`<optgroup label="追加到任务">${appendable.map(t=>option('append:'+t.id,'追加 · '+short(t.title,34))).join('')}</optgroup>`:'')+
      (collaboration.length?`<optgroup label="授权 PM 协助">${collaboration.map(t=>option('collaborate:'+t.id,'协助 · '+short(t.title,34))).join('')}</optgroup>`:'')+
      (stale?option(route,'任务已变更，请重新选择'):'');
    const topic=byTask.get(w.focusId);
    const workspaceHint=!canEditProject(w)
      ? '正式任务的文字交付由工作站代存到 <code>Shared/Workspace</code>。'
      : '正式任务在独立副本中执行，完成后合入 <code>Shared/Workspace</code>。日常沟通使用个人工位。';
    const hintLine=stale?'目标任务状态已改变，请重新选择。':
      hint.mode==='collaborate'?'PM 负责协调，原员工仍负责交付':hint.taskId?'将补充当前所选任务':
      route==='new' && pm?'由 PM 拆解任务并协调分工':route==='chat'?'仅作日常交流':
      route==='auto' && p.settings?.autoLink && canAppend(topic,ctx)?'近期话题 · '+short(topic.title,15):ctx.active?'新任务将按顺序排队':'Ctrl + Enter 发送';
    return `<form class="composer cv-composer" data-form="chat" data-id="${e(w.id)}">
      ${quote?reference(quote,ctx,chip('unquote','取消引用',w.id)):''}
      ${linked.length?`<div class="cv-reference"><span>${e(linked.map(id=>byId('artifacts',id)?.name).join('、'))}</span>${chip('unlink','移除文件',w.id)}</div>`:''}
      <div class="cv-mode"><select id="cv-mode" name="mode" aria-label="消息用途" ${locked}>${choices}</select>
      <small id="chat-status" role="status">${syncUI.readOnly()?'本机当前只读':e(p.blockedReason || hintLine)}</small></div>
      ${sharedWorkspaceEnabled(p) && route!=='chat' && !hint.taskId?`<small>${workspaceHint}</small>`:''}
      ${attachments.tray(w.id)}
      <textarea id="chat-text" aria-label="给员工发消息" aria-describedby="chat-status" name="text" placeholder="${e(pm?'向 PM 交办任务或询问进度':'给'+w.name+'发消息')}，可拖入文件…" ${locked} maxlength="16000" ${linked.length || attachments.get(w.id).length?'':'required'}></textarea>
      <div class="line"><div class="actions">
        ${attachments.picker(w.id,locked)}
        ${button('reference','引用文件',w.id,'small quiet',locked)}
        ${canSend && support.length?btn('support','申请协作',canAsk(target,ctx)?target.id:''):''}
      </div><button type="submit" class="primary" ${locked || (busyActions.has('form:chat:'+w.id)?'disabled':'')}>发送</button></div><p class="form-error" role="alert"></p>
    </form>`;
  }
  function runTitle(r,ctx) {
    return ctx.byTask.get(r.taskId)?.title || r.displayPrompt || r.prompt || '日常沟通';
  }
  function welcome(ctx) {
    const w=ctx.worker, pm=ctx.project.pmId===w.id;
    return w.dismissedAt?empty('该员工没有工位消息'):`<div class="welcome">
      <img src="/brand.svg" width="44" height="44" alt="">
      <h3>给${e(w.name)}交办第一项任务</h3>
      <p>${e(pm?'向 PM 说明目标，由 PM 组织分工。也可以选择日常沟通。':'直接交办的任务由员工独立完成。多人协作需由你授权。')}</p>
      ${ctx.canSend?`<div class="actions">${button('start-writing','写下任务','','small quiet')}${button('reference','引用交付文件',w.id,'small quiet')}</div>`:''}</div>`;
  }
  function header(ctx) {
    const {worker:w,active,queue,paused,project}=ctx;
    const pm=project.pmId===w.id;
    const n=queue.length+paused.length+(active?1:0);
    const current=active || queue[0];
    const jobs=current?`<div class="cv-current">
      ${badge(current.status)} ${btn(current.taskId?'detail':'queue',short(runTitle(current,ctx),46),current.taskId || w.id,'small cv-link cv-running')}
      ${active?runControls(active,ctx):''}${runActivity(active)}</div>`:'';
    return `<header class="chat-head cv-head"><div>
      <h2>${e(w.name)}${pm?' <span class="badge active">PM</span>':''}</h2>
      <small>${e(w.templateName && w.templateName!=='自定义岗位'?w.templateName:short(w.role,30))} · ${e(workerDriver(w))}</small>
      </div><div class="actions">
      ${w.dismissedAt||syncUI.readOnly()||!data.capabilities?.topics?'':button('topic-new','独立对话',w.id,'small primary')}
      ${w.dismissedAt||syncUI.readOnly()||pm?'':button('member-start','新建任务',w.id,'small')}
      ${w.dismissedAt?badge('已离职'):btn('queue','任务队列'+(n?' '+n:''),w.id)}
      </div></header>
      ${jobs}`;
  }
  function reset() {
    view?.observer.disconnect();
    view=null;
  }
  function mount(w) {
    reset();
    $('#workspace').innerHTML=`<div class="rt-top"></div><div class="grid">
      <aside class="column roster-column"></aside>
      <section class="column chat-column">
        <div class="cv-mast"></div><div class="rt-navigation cv-nav"></div>
        <div class="messages cv-stream scroll" tabindex="0" aria-label="员工任务" data-worker="${e(w.id)}">
          <div class="cv-entries"></div>
        </div>
        <div class="cv-input"></div>
      </section>
      <aside class="column inspector"></aside></div>`;
    view={id:w.id,project:w.projectId,stream:$('.cv-stream'),entries:$('.cv-entries'),top:$('.rt-top'),
      roster:$('.roster-column'),header:$('.cv-mast'),tools:$('.cv-nav'),sidebar:$('.inspector'),input:$('.cv-input'),
      records:new Map(),expanded:new Set(),start:0,end:0,follow:true};
    chatWindow.observe(view,measure,atBottom);
  }
  function atBottom() {
    const {stream,end,rows}=view;
    return end===rows.length && stream.scrollHeight-stream.clientHeight-stream.scrollTop<32;
  }
  function navigation() {
    const {rows,start,end}=view;
    const more=rows.length-end;
    const pending=rows.filter(row=>row.approval?.status==='pending');
    const earlier=start?btn('older','← 更早记录'):'';
    const range=start || more?`<span class="metadata">${start+1}–${end} / ${rows.length}</span>`:'';
    const newer=more>pageSize?btn('newer','较新记录 →'):'';
    const latest=more?btn('latest','回到最新 ↓','','small dark',`title="后面还有 ${more} 条记录"`):'';
    const approvals=pending.length?btn('pending','待审批 · '+pending.length):'';
    update(view.tools,range || approvals?`<div class="actions">${earlier}${range}${newer}</div><div class="actions">${approvals}${latest}</div>`:'');
  }
  function reconcile() {
    const {rows,start,end,ctx,entries,stream}=view;
    const records=new Map();
    let day='', changed=false;
    stream.classList.toggle('unstarted',!rows.length);
    if(!rows.length) update(entries,welcome(ctx));
    else if(!view.records.size) update(entries,'');
    for(const row of rows.slice(start,end)) {
      const node=view.records.get(row.id)?.node || document.createElement('div');
      const date=dateKey(row.createdAt);
      const heading=day!==date?'<div class="cv-date"><time>'+e(date)+'</time></div>':'';
      day=date;
      if(!node.dataset.entry) {
        node.className='cv-row';
        node.dataset.entry=row.id;
      }
      if(update(node,heading+rowHTML(row,ctx))) changed=true;
      else if(row.run?.partialText && view.expanded.has('live-'+row.run.id)) {
        // Streaming past the 1,600-character preview need not change the row HTML.
        const body=document.getElementById('cv-text-live-'+row.run.id);
        if(body && body.textContent!==row.run.partialText) body.textContent=row.run.partialText;
      }
      records.set(row.id,{node});
    }
    navigation();
    if(chatWindow.reconcile(view,records) || changed) measure();
  }
  function render(w,heading) {
    const fresh=view?.id!==w.id || view?.project!==w.projectId;
    if(fresh) mount(w);
    const ctx=view.ctx=context(w);
    ctx.canSend=false;
    const {members,inspector}=workersView(ctx);
    update(view.top,heading);
    update(view.roster,members,'.roster');
    update(view.sidebar,inspector,'.scroll');
    update(view.header,header(ctx));
    const tasks=ctx.tasks.filter(t=>!t.convertedRoomId && !(t.workflow==='direct' && t.meetingId));
    const approvals=ctx.approvals.filter(a=>a.status==='pending').map(approvalCard).join('');
    const daily=oldItem('chat-'+w.id);
    const history=ctx.messages.some(m=>!m.taskId)?button('meeting-open','查看历史对话',daily.id,'small quiet'):'';
    const records=tasks.map(t=>button('task-open',t.title+' · '+(statusText[t.status]||t.status),t.id,'mini-row')).join('');
    const latest=ctx.runs.findLast(r=>!r.superseded && !r.retriedBy && r.endedAt);
    const issue=latest && failedRun(latest)?section('最近一次执行',runFeedback(latest)+progressLinks(latest)):'';
    update(view.entries,approvals+issue+section('参与的任务',records||empty('暂无任务'))+history);
    view.rows=[];
  }
  function page(start,end,bottom=false) {
    view.start=start;
    view.end=end;
    reconcile();
    view.stream.scrollTop=bottom?view.stream.scrollHeight:0;
    view.follow=atBottom();
  }
  function latest() {
    const n=view.rows.length;
    page(Math.max(0,n-pageSize),n,true);
  }
  function locate(id) {
    const i=view.rows.findIndex(row=>row.id===id);
    if(i<0) throw new Error('原记录已不可用');
    $('#dialog').close();
    if(i<view.start || i>=view.end) {
      const start=Math.max(0,Math.min(i-5,view.rows.length-pageSize));
      page(start,Math.min(start+pageSize,view.rows.length));
    }
    const row=view.records.get(id).node;
    const node=row.querySelector('.cv-msg,.approval');
    const toggle=node.querySelector('.rt-toggle');
    if(toggle && !toggle.hidden && !view.expanded.has(id)) toggleText(toggle,id);
    view.stream.scrollTop+=node.getBoundingClientRect().top-view.stream.getBoundingClientRect().top;
    node.tabIndex=-1;
    node.focus({preventScroll:true});
    view.follow=atBottom();
  }
  function runControls(r,ctx) {
    let controls='';
    if(held(r)) {
      if(!r.roomId && !r.comicStep) controls+=btn('pause','暂停',r.id,'small quiet','title="恢复时从本轮开始前的文件状态继续"');
      controls+=btn('cancel','停止',r.id,'small quiet destructive');
    } else if(r.status==='paused') {
      if(ctx.canSend) controls+=btn('resume','恢复执行',r.id);
      controls+=btn('cancel','取消任务',r.id,'small quiet destructive');
    } else if(r.status==='queued') {
      if(ctx.queue[0]?.id!==r.id) controls+=btn('top','置顶',r.id);
      if(!r.roomId && !r.comicStep) controls+=btn('pause','暂停',r.id);
      controls+=btn('cancel','取消排队',r.id,'small quiet destructive');
    }
    return controls;
  }
  function queueRow(r,ctx,index) {
    const t=ctx.byTask.get(r.taskId);
    const event=list('events').findLast(v=>v.runId===r.id);
    return `<div class="entry"><div class="line">
      <small>${index?String(index).padStart(2,'0')+' · ':''}${r.source==='pm'||r.roomId?'PM':'用户'} · ${e(timeOf(r.createdAt))}${r.shared?' · 共享工程':''}${r.status==='queued' && r.queueReason?' · '+e(r.queueReason):''}</small>${tag(r)}</div>
      <strong>${e(short(runTitle(r,ctx),100))}</strong>
      ${runActivity(r)}
      ${event?`<p class="cv-meta">${e(short(event.text,90))}</p>`:''}
      <div class="actions">
        ${t?btn('detail','详情',t.id):''}${canAppend(t,ctx)&&ctx.canSend?btn('append','追加要求',t.id):''}
        ${runControls(r,ctx)}
      </div></div>`;
  }
  function queueBody(ctx) {
    const {active,queue,paused,tasks,runs}=ctx;
    const waiting=tasks.filter(t=>standalone(t) && !t.archivedAt && ['waiting','assisting'].includes(t.status) &&
      !runs.some(r=>r.taskId===t.id && ongoing(r)));
    return '<p class="cv-meta">每人一次执行一项工作。置顶只调整排队顺序，暂停后恢复会从本轮开始前的文件状态继续。</p>'+
      section('正在执行',active?queueRow(active,ctx):'<small>当前没有运行中的任务</small>')+
      section('排队中 · '+queue.length,queue.map((r,i)=>queueRow(r,ctx,i+1)).join('') || '<small>暂无排队任务</small>')+
      (paused.length?section('已暂停',paused.map(r=>queueRow(r,ctx)).join('')):'')+
      (waiting.length?section('等待回复或协作',waiting.map(t=>taskCard(t,ctx)).join('')):'');
  }
  let detailPages={}, eventView;
  function paged(items,state,key,render,size=20,latestFirst=false) {
    const pages=Math.ceil(items.length/size);
    const n=state[key]=Math.max(0,Math.min(state[key]||0,pages-1));
    const start=latestFirst?Math.max(0,items.length-(n+1)*size):n*size;
    const end=latestFirst?items.length-n*size:start+size;
    const nav=pages>1?`<div class="rt-pages">
      ${btn(key+'-prev',latestFirst?'较新记录':'上一页',n-1,'small',n?'':'disabled')}
      <small>${n+1} / ${pages} · 共 ${items.length} 条</small>
      ${btn(key+'-next',latestFirst?'更早记录':'下一页',n+1,'small',n+1<pages?'':'disabled')}</div>`:'';
    return nav+items.slice(start,end).map(render).join('');
  }
  function eventBody(r) {
    const events=list('events').filter(ev=>ev.runId===r.id);
    return (eventView.task?btn('return-task','← 任务详情',eventView.task):'')+
      '<div class="cv-meta">'+e(statusText[runStatus(r)] || runStatus(r))+(r.shared?' · Shared/Workspace':'')+'</div>'+
      (r.timings && typeof runTimingDetails==='function'?runTimingDetails(r):'')+
      (r.error?'<p class="copy long">'+e(r.error)+'</p>':'')+
      (paged(events,eventView,'events',ev=>'<p class="copy cv-event"><time>'+e(timeOf(ev.createdAt))+'</time> '+e(ev.text)+'</p>',30,true) || empty('暂无执行记录'));
  }
  function taskBody(t,ctx) {
    const messages=ctx.messages.filter(m=>targetOf(m,ctx)===t.id);
    const runs=ctx.runs.filter(r=>r.taskId===t.id);
    const meetings=projectRows('meetings').filter(m=>m.parentId===t.id || m.taskId===t.id);
    const files=roomLists.taskFiles(t.id);
    return `<div class="line"><small>${e(taskLabel(t))} · ${e(dateKey(t.createdAt))}</small>${tag(t)}</div>
      <h3 class="cv-name">${e(t.title)}</h3>
      ${t.brief!==t.title?'<p class="copy long">'+e(t.brief)+'</p>':''}
      ${t.summary?section('工作摘要','<p class="copy long">'+e(t.summary)+'</p>'):''}
      <div class="actions">${taskActions(t,ctx)}</div>
      ${files?section('交付文件',files):''}
      ${meetings.length>1?section('相关会议',paged(meetings,detailPages,'meetings',m=>btn('meeting',m.title,m.id,'mini-row'))):''}
      ${runs.length?section('执行记录',paged(runs,detailPages,'runs',r=>runButton(r)+(ongoing(r)?'<div class="actions">'+runControls(r,ctx)+'</div>':''),20,true)):''}
      ${section('工位消息',paged(messages,detailPages,'messages',m=>bubble(m,ctx,true),20,true) || '<small>该任务暂无工位消息</small>')}`;
  }
  function showPanel(title,body) {
    modal(title,'<div class="cv-panel" data-owner="'+e(workerId)+'">'+body+'<p class="form-error cv-error" role="alert"></p></div>');
    $('#dialog').scrollTop=0;
    sync();
  }
  function detail(t,ctx,from,reuse=false) {
    if(!reuse) detailPages={from,expanded:new Set()};
    const back=from==='history'?btn('back','← 聊天记录',ctx.worker.id):from==='queue'?btn('queue','← 任务队列',ctx.worker.id):'';
    showPanel('任务详情 · '+ctx.worker.name,back+`<div id="cv-detail" data-id="${e(t.id)}"></div>`);
    if(reuse) $('#dialog').scrollTop=eventView.top;
  }
  function support(id,ctx) {
    const choices=ctx.tasks.filter(t=>canAsk(t,ctx));
    if(!choices.length) throw new Error('任务状态已变更，请返回工位查看。');
    modal('申请协作',form('cv-support',
      field('所属任务','<select name="taskId" required>'+choices.map(t=>`<option value="${e(t.id)}" ${id===t.id?'selected':''}>${e(t.title)}</option>`).join('')+'</select>')+
      field('协助事项','<textarea name="description" placeholder="说明需要谁协助、原因和预期交付。" maxlength="4000" rows="5" required></textarea>')+
      '<small>提交后由你审批。批准后 PM 仅协调本次协助，主任务仍由'+e(ctx.worker.name)+'负责。</small>',
      '提交申请',`data-id="${e(ctx.worker.id)}"`));
  }
  let search={};
  function showHistory(ctx,reuse=false,filter='all') {
    if(!reuse) search={filter,query:'',day:'',top:0};
    showPanel('聊天记录 · '+ctx.worker.name,`<div class="cv-search">
      <input type="search" id="cv-query" placeholder="搜索记录、文件或任务" aria-label="搜索聊天记录" value="${e(search.query)}">
      <input type="date" id="cv-day" aria-label="按日期查找" value="${e(search.day)}"></div>
      <div class="filterbar">${Object.entries(filters).map(([key,label])=>btn('filter',label,key,'small quiet',`aria-pressed="${key===search.filter}"`)).join('')}</div>
      <div id="cv-results"></div>`);
    $('#cv-results').scrollTop=search.top;
    $('#cv-query').focus();
  }
  const meetingTexts=new WeakMap();
  function meetingText(m) {
    if(!meetingTexts.has(m)) meetingTexts.set(m,m.entries?.map(entry=>entry.text).join('\n') || '');
    return meetingTexts.get(m);
  }
  function results(ctx) {
    const {messages,tasks,files,runs,worker}=ctx, found=[];
    const q=search.query.trim().toLowerCase();
    const include=kind=>search.filter==='all'||search.filter===kind;
    function add(kind,record,name,body,action,t) {
      if(search.day && dateKey(record.createdAt)!==search.day) return;
      const pos=q?(body||'').toLowerCase().indexOf(q):0;
      if(pos===-1 && !(name||'').toLowerCase().includes(q)) return;
      found.push({createdAt:record.createdAt,kind,record,name,body,pos,action,t});
    }
    if(include('message')) for(const m of messages) {
      if(m.delivery==='withdrawn') continue;
      const t=ctx.byTask.get(targetOf(m,ctx));
      add('message',m,roleOf(m,ctx)+(t?' · '+t.title:''),m.content,'locate',t);
    }
    if(include('task') || search.filter==='archive') for(const t of tasks) {
      if(search.filter==='archive' && !t.archivedAt) continue;
      add(t.archivedAt?'archive':'task',t,t.title,t.summary || t.brief,'detail');
    }
    if(include('file')) for(const a of files) add('file',a,a.name,ctx.byTask.get(a.taskId)?.title,'file');
    if(include('meeting')) {
      const joined=new Set(runs.map(r=>r.roomId || r.meetingId));
      for(const m of projectRows('meetings')) {
        if(!joined.has(m.id) && m.hostId!==worker.id && !m.workerIds?.includes(worker.id) && m.requesterId!==worker.id) continue;
        add('meeting',m,m.title,q?meetingText(m):'','meeting');
      }
    }
    if(!found.length) return empty('没有匹配的记录','可更改搜索词、日期或类型后重试。');
    // Format only the visible hits, even when thousands of files match.
    return paged(sortRecent(found),search,'results',({kind,record,name,body,pos,action,t})=>{
      const desc=kind==='meeting'?meetingText(record):body || '';
      const start=pos>42?pos-25:0;
      const snippet=(start?'…':'')+short(desc.slice(start,start+450),115);
      let extra='';
      if(kind==='message') extra=chip('locate','定位原消息',record.id)+
        (ctx.canSend && record.role!=='system'?chip('quote','引用',record.id):'')+(t?chip('detail','详情',t.id):'');
      if(kind==='task' || kind==='archive') extra=tag(record)+chip('detail','查看详情',record.id);
      if(kind==='meeting') extra=badge(record.status);
      return `<article class="cv-result">
        <small>${e(filters[kind])} · ${e(timeOf(record.createdAt))}</small>
        ${btn(action,short(name,85),record.id,'mini-row cv-name')}
        ${snippet?'<p>'+e(snippet)+'</p>':''}
        ${extra?'<div class="actions">'+extra+'</div>':''}</article>`;
    },30);
  }
  function sync() {
    const panel=$('#dialog[open] .cv-panel');
    if(!panel) return;
    if(view?.id!==workerId || panel.dataset.owner!==workerId || tab!=='workers') { $('#dialog').close(); return; }
    const ctx=view.ctx;
    const pane=panel.querySelector('#cv-queue,#cv-results,#cv-detail,#cv-events');
    if(!pane) return;
    const id=pane.dataset.id;
    let html;
    if(pane.id==='cv-queue') html=queueBody(ctx);
    if(pane.id==='cv-results') html=results(ctx);
    if(pane.id==='cv-events') html=ctx.byRun.has(id)?eventBody(ctx.byRun.get(id)):empty('此记录已不在当前工位');
    if(pane.id==='cv-detail') html=ctx.byTask.has(id)?taskBody(ctx.byTask.get(id),ctx):empty('此任务已不在当前工位');
    const prev=pane.scrollTop, top=$('#dialog').scrollTop;
    if(!update(pane,html)) return;
    if(pane.id==='cv-detail') measure(pane);
    pane.scrollTop=prev;
    $('#dialog').scrollTop=top;
  }
  window.addEventListener('resize',()=>{
    const detail=$('#dialog[open] #cv-detail');
    if(detail && view) measure(detail);
  });
  function choose(hint) {
    hints.set(workerId,hint);
    $('#dialog').close();
    draw();
    $('#chat-text')?.focus();
  }
  document.addEventListener('change',ev=>{
    if(ev.target.id!=='cv-mode') return;
    const [mode,taskId]=ev.target.value.split(':');
    const hint={mode,taskId};
    const previous=hints.get(workerId);
    if(previous?.quoteId && (taskId?taskId===previous.taskId:mode!=='collaborate')) hint.quoteId=previous.quoteId;
    choose(hint);
  });
  document.addEventListener('input',ev=>{
    if(!['cv-query','cv-day'].includes(ev.target.id)) return;
    search.results=0;
    search.query=$('#cv-query').value;
    search.day=$('#cv-day').value;
    $('#cv-results').scrollTop=0;
    sync();
  });
  async function click(action,id,el) {
    try {
      if(!view || view.id!==workerId || tab!=='workers') return;
      const ctx=view.ctx;
      const paging=/^cv-(results|messages|meetings|runs|events)-(?:next|prev)$/.exec(action);
      if(paging) {
        const key=paging[1], state=key==='results'?search:key==='events'?eventView:detailPages;
        state[key]=Number(id);
        sync();
        if(key==='results') $('#cv-results').scrollTop=0;
        else if(key==='events') $('#dialog').scrollTop=0;
        else $('#cv-detail [data-action="cv-'+key+'-prev"]')?.scrollIntoView({block:'start'});
        return;
      }
      if($('#cv-results')) search.top=$('#cv-results').scrollTop;
      const t=ctx.byTask.get(id);
      switch(action) {
        case 'cv-toggle': return toggleText(el,id);
        case 'cv-older': return page(Math.max(0,view.start-pageSize),view.start,true);
        case 'cv-newer': return page(view.end,Math.min(view.rows.length,view.end+pageSize));
        case 'cv-latest': return latest();
        case 'cv-pending': {
          const pending=view.rows.filter(row=>row.approval?.status==='pending').reverse();
          if(!pending.length) return;
          const index=(pending.findIndex(row=>row.id===view.lastApproval)+1)%pending.length;
          view.lastApproval=pending[index].id;
          return locate(view.lastApproval);
        }
        case 'cv-tasks': return showHistory(ctx,false,'task');
        case 'cv-history': return showHistory(ctx);
        case 'cv-back': return showHistory(ctx,true);
        case 'cv-filter':
          search.results=0;
          search.filter=id;
          $('#cv-results').scrollTop=0;
          $('#dialog .filterbar').querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',b.dataset.id===id));
          return sync();
        case 'cv-queue': return showPanel('任务队列 · '+ctx.worker.name,'<div id="cv-queue"></div>');
        case 'cv-events':
          eventView={task:$('#cv-detail')?.dataset.id,top:$('#dialog').scrollTop};
          return showPanel('执行记录 · '+ctx.worker.name,'<div id="cv-events" data-id="'+e(id)+'"></div>');
        case 'cv-return-task':
          if(t) return detail(t,ctx,detailPages.from,true);
          throw new Error('未找到关联任务');
        case 'cv-detail':
          if(!t) throw new Error('未找到关联任务');
          return detail(t,ctx,$('#cv-results')?'history':$('#cv-queue')?'queue':'');
        case 'cv-locate': return locate(id);
        case 'cv-quote': {
          const m=ctx.byMessage.get(id);
          if(!m) throw new Error('原消息已不可用');
          const task=ctx.byTask.get(targetOf(m,ctx));
          if(canAppend(task,ctx)) choose({mode:'append',taskId:task.id,quoteId:id});
          else choose({mode:task && task.ownerId!==workerId?'new':'auto',quoteId:id});
          return;
        }
        case 'cv-append': return choose({mode:'append',taskId:id});
        case 'cv-unquote': return choose({mode:'auto'});
        case 'cv-unlink': saveRefs(workerId,[]); draw(); return;
        case 'cv-support': return support(id,ctx);
        case 'cv-file': return openFile(byId('artifacts',id));
        case 'cv-meeting':
        case 'cv-ticket':
          $('#dialog').close();
          return clickAction(action==='cv-ticket'?'task-open':'meeting-open',id,el);
        case 'cv-withdraw': await post('message.withdraw',{messageId:id},'已撤回追加要求'); break;
        case 'cv-reopen':
          await post('task.resume',{taskId:id},'输入追加要求以继续任务');
          if(workerId===ctx.worker.id) choose({mode:'append',taskId:id});
          break;
        case 'cv-archive': await post('task.archive',{taskId:id},'任务已归档'); break;
        case 'cv-accept': await post('task.complete',{taskId:id},'任务已验收'); break;
        case 'cv-cancel-task':
          await post('task.cancel',{taskId:id},'任务已取消');
          if(hints.get(ctx.worker.id)?.taskId===id) { hints.delete(ctx.worker.id); draw(); }
          break;
        case 'cv-top': await post('run.top',{runId:id},'任务已移到队首'); break;
        case 'cv-pause': await post('run.pause',{runId:id},'已申请暂停'); break;
        case 'cv-resume': await post('run.resume',{runId:id},'已重新排队'); break;
        case 'cv-cancel': await post('run.cancel',{runId:id},'已申请停止'); break;
      }
    } catch(error) {
      const output=$('#dialog[open] .cv-error');
      if(!output) throw error;
      output.textContent=error.message;
      output.scrollIntoView({block:'nearest'});
    }
  }
  function disambiguate(fields,choices,snapshot) {
    const items=choices.map(c=>{
      const t=selected('tasks',c.id);
      return t?`<label class="choice"><input type="radio" name="route" value="append:${e(t.id)}" required><span>${e(t.title)}<small> · ${e(status(t))} · ${e(timeOf(t.createdAt))}</small></span></label>`:'';
    }).join('');
    modal('这条消息要发到哪里？',form('cv-route',
      '<p class="cv-route-prompt">'+e(short(fields.text,120))+'</p>'+
      '<div class="cv-choices">'+items+
      '<label class="choice"><input type="radio" name="route" value="new" required>新建任务</label>'+
      '<label class="choice"><input type="radio" name="route" value="chat" required>日常沟通</label></div>',
      '确认发送',`data-id="${e(fields.workerId)}"`));
    $('#dialog form').pendingChat={fields,snapshot};
  }
  async function submit(el) {
    const type=el.dataset.form, id=el.dataset.id;
    const fd=new FormData(el);
    if(type==='cv-support') {
      await post('support.request',{workerId:id,taskId:fd.get('taskId'),description:fd.get('description')},'协作申请已提交，请在工位审批');
      $('#dialog').close();
      return;
    }
    const pending=el.pendingChat;
    const route=fd.get(type==='cv-route'?'route':'mode');
    if(!route) throw new Error('请选择消息用途');
    const [mode,taskId]=route.split(':');
    const snapshot=pending?.snapshot || {draft:String(fd.get('text')||'').trim(),hint:hints.get(id),
      linked:refs.get(id) || [],files:attachments.get(id)};
    const {draft,hint,linked,files}=snapshot;
    if(!draft && !linked.length && !files.length) throw new Error('请输入消息内容或添加附件');
    const eligible=mode==='collaborate'?canAuthorize:canAppend;
    if(!pending && taskId && !eligible(selected('tasks',taskId),context(selected('workers',id)))) throw new Error('请选择其他任务或恢复这项任务');
    let result,fields;
    try {
      const artifactIds=pending?.fields.artifactIds || [...new Set([...linked,...await attachments.upload(el,files,id)])];
      fields={workerId:id,text:draft || '请确认收到附件。',mode,taskId,quoteId:hint?.quoteId,artifactIds};
      if(type==='chat') el.querySelector('#chat-status').textContent=mode==='auto'?'正在判断消息用途…':'正在发送…';
      result=await post('chat.send',fields);
    }
    catch(error) {
      if(el.isConnected && type==='chat') el.querySelector('#chat-status').textContent='未发送，草稿已保留';
      throw error;
    }
    if(Array.isArray(result?.choices)) {
      if(workerId===id && tab==='workers') disambiguate(fields,result.choices,snapshot);
      return;
    }
    if(type==='cv-route') $('#dialog').close();
    // A slow semantic lookup must not erase a newer draft or its attachment.
    attachments.remove(id,files);
    if((drafts.get(id)||'').trim()===draft) {
      drafts.delete(id);
      if(hints.get(id)===hint) hints.delete(id);
      if(refs.get(id)===linked) saveRefs(id,[]);
    }
    if(workerId===id && tab==='workers') {
      draw();
      if(view?.id===id) latest();
      if(!$('#dialog').open && document.activeElement===document.body) $('#chat-text')?.focus({preventScroll:true});
    }
  }
  return {render,reset,click,submit,sync};
})();

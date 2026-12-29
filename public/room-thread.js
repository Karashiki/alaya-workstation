'use strict';

// Shared by both chat views. DOM updates are bounded by the visible page.
const chatWindow=(()=>{
  const pageSize=40;
  const markup=new WeakMap();
  function update(node,html,scroller) {
    if(markup.get(node)===html) return false;
    const old=scroller && node.querySelector(scroller);
    const top=old?.scrollTop, left=old?.scrollLeft;
    node.innerHTML=html;
    markup.set(node,html);
    if(old) node.querySelector(scroller)?.scrollTo(left,top);
    return true;
  }
  function anchor(view) {
    const {stream,entries}=view;
    const y=stream.getBoundingClientRect().top;
    for(const row of entries.children) {
      const rect=row.getBoundingClientRect();
      if(rect.bottom>y) return {id:row.dataset.entry,offset:rect.top-y};
    }
  }
  function restore(view,point) {
    const row=point && view.records.get(point.id)?.node;
    if(!row) return;
    const s=view.stream;
    s.scrollTop+=row.getBoundingClientRect().top-s.getBoundingClientRect().top-point.offset;
  }
  function measure(records) {
    if(!records.length) return;
    const limit=5*parseFloat(getComputedStyle(records[0].body).lineHeight)+1;
    // Finish all layout reads first. Only short, unusually wide previews need a second pass.
    const short=records.filter(r=>r.body.scrollHeight<=limit && r.body.textContent.length<r.content.length);
    for(const r of short) r.body.textContent=r.content;
    const heights=records.map(r=>r.body.scrollHeight);
    records.forEach((r,i)=>{r.toggle.hidden=heights[i]<=limit;});
  }
  function reconcile(view,records) {
    const {entries}=view;
    let changed=false;
    for(const [id,record] of view.records) if(records.get(id)?.node!==record.node) {
      record.node.remove();
      changed=true;
    }
    let next=entries.firstChild;
    for(const {node} of records.values()) {
      if(node!==next) {entries.insertBefore(node,next);changed=true;}
      else next=next.nextSibling;
    }
    view.records=records;
    return changed;
  }
  function observe(view,measure,atBottom) {
    const {stream}=view;
    const observer=new ResizeObserver(()=>{
      if(!stream.isConnected) return;
      const pin=view.follow;
      if(view.width!==stream.clientWidth) measure();
      view.width=stream.clientWidth;
      view.height=stream.clientHeight;
      if(pin) stream.scrollTop=stream.scrollHeight;
    });
    view.observer=observer;
    observer.observe(stream);
    stream.addEventListener('scroll',()=>{
      // A resize can dispatch a scroll event before ResizeObserver runs.
      if(view.width===stream.clientWidth && view.height===stream.clientHeight) {
        view.follow=atBottom();
      }
    },{passive:true});
  }
  return {pageSize,update,anchor,restore,measure,reconcile,observe};
})();

// The timeline may be showing an older page. Use the scheduler snapshot,
// never the last speaker, to decide whether a person needs to act.
function roomMonitor(m) {
  const state=(tone,label,detail,action='',cta='',id=m.id)=>({tone,label,detail,action,cta,id});
  if(m.status==='completed') return state('done','已验收','任务已结束。');
  if(returnedToOwner(m)) return state('idle','已交回负责人','请在原任务中继续。');
  const ids=executionMembers(m);
  const runs=[...(m.activeRunIds||[]),m.adjustmentId].filter(Boolean).map(runFor).filter(r=>r && !r.superseded && !r.retriedBy);
  const active=runs.filter(activeRun);
  const waiting=active.find(r=>r.status==='waiting' || r.status==='waiting_approval');
  if(waiting) return state('attention','等你审批',workerName(waiting.workerId)+' 需要你的许可才能继续。','rt-step','查看申请',waiting.id);
  if(syncUI.readOnly()) return state('idle','本机只读','请在项目同步中查看使用权。','sync-open','项目同步',m.projectId);
  if(syncUI.queueHeld() && (active.some(r=>r.status==='queued') || m.pendingCoordination))
    return state('attention','队列暂停','请在项目同步中恢复任务队列。','sync-open','项目同步',m.projectId);
  if(m.stoppingIds?.length) return state('busy','正在停止','正在收尾并核对文件，请稍候。');
  if(m.needsCheck) return state('error','需要核查','请先核对执行记录和文件，再说明下一步。','rt-steps','查看记录');
  if(m.adjustmentId) return state('busy','正在调整分工','正在处理你追加的要求。');
  if(active.length) {
    const running=active.filter(r=>r.status==='running');
    if(!running.length) return state('busy','排队中',active.find(r=>r.queueReason)?.queueReason || '工位空闲后会自动开始。');
    const first=running[0];
    if(first.roomRole==='coordinator') return state('busy','协调中',workerName(first.workerId)+' 正在安排下一步。');
    const who=workerName(first.workerId)+(running.length>1?' 等 '+running.length+' 人':'');
    const reviewing=running.every(r=>r.kind==='room-review');
    return state('busy',reviewing?'审阅中':'执行中',who+(reviewing?' 正在核对交付。':' 正在工作。')+(m.followUp?'已收到追加要求。':''));
  }
  if(m.status==='review') return state('attention','等你验收','本轮已交付，可确认验收或回复修改意见。','rt-delivery','查看交付');
  if(ids?.length===0) {
    if(!availableMembers(ids).length) return state('attention','已暂停','请先为项目添加一名员工。','worker-new','添加员工','');
    return state('attention','已暂停','添加成员后，发送要求继续。','rt-members','添加成员');
  }
  if(m.status==='failed') {
    const failed=runs.find(failedRun);
    return state('error','执行中断','请查看原因，处理后重试或调整要求。',failed?'rt-step':'rt-steps','查看原因',failed?.id);
  }
  if(byId('projects',m.projectId)?.blockedReason && (!ids || ids.length>1))
    return state('error','任务受阻','请检查项目经理设置。','project-settings','项目设置');
  if(m.coordinationError) return state('error','协调中断','已有成果已保留，请重试协调。','rt-coordination','去重试');
  if(m.status==='clarify') {
    if(m.reopened) return state('attention','进行中','任务已恢复，发送下一步要求后继续。','rt-reply','追加要求');
    const findings=Object.values(m.reviews||{});
    if(findings.some(r=>r.verdict==='missing')) return state('attention','等你补充资料','按审阅意见补齐缺项后发送。','rt-reply','去补充');
    if(findings.some(r=>r.verdict==='blocked')) return state('attention','等待复测','环境恢复后，请回复并要求复测。','rt-reply','去回复');
    return state('attention','等你回复','自动执行已暂停，发送下一步要求后继续。','rt-reply','去回复');
  }
  return state('busy','处理中',m.pendingCoordination?'正在交接本轮成果。':'正在安排下一步。');
}

const roomThread=(()=>{
  const {pageSize,update}=chatWindow;
  const labels={user:'你',coordinator:'PM',system:'系统'};
  const verdicts={pass:'审阅通过',missing:'待补资料',blocked:'环境受阻，待复测',revise:'要求返修'};
  const speaker=entry=>labels[entry.role] || workerName(entry.workerId);
  let view;
  function reset() {
    view?.observer.disconnect();
    view=null;
  }
  function mount(m) {
    reset();
    const root=$('#workspace');
    root.innerHTML=`<div class="rt-top"></div>
      <div class="room-layout"><aside class="room-nav"></aside>
      <section class="paper room-session">
        <header class="stack-head"></header>
        <div class="rt-navigation"></div>
        <div class="room-transcript messages scroll" tabindex="0" aria-label="任务记录" data-worker="room.${e(m.id)}">
          <div class="rt-entries"></div><div class="rt-end"></div>
        </div>
        <div class="rt-state" role="status" aria-live="polite" aria-atomic="true"></div>
        <div class="rt-input"></div>
      </section><aside class="room-sidebar"></aside></div>`;
    const stream=$('.room-transcript');
    view={id:m.id,project:m.projectId,stream,expanded:new Set(),records:new Map(),
      end:0,start:0,follow:true,top:$('.rt-top'),nav:$('.room-nav'),sidebar:$('.room-sidebar'),
      header:$('.room-session > header'),tools:$('.rt-navigation'),entries:$('.rt-entries'),
      delivery:$('.rt-end'),state:$('.rt-state'),composer:$('.rt-input')};
    chatWindow.observe(view,measure,atBottom);
  }
  function atBottom() {
    const {stream,end,m}=view;
    return end===m.entries.length && stream.scrollHeight-stream.clientHeight-stream.scrollTop<32;
  }
  function header(m) {
    const editable=data.capabilities?.taskRename && !syncUI.readOnly();
    if(!editable) view.editing=null;
    // Keep the same form node and selection through polling and PM updates.
    if(view.editing) return view.editing;
    const title=editable?`<button type="button" class="rt-title" data-action="rt-rename" title="重命名任务" aria-label="重命名任务，当前标题为${e(m.title)}">
      <span>${e(m.title)}</span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M4 16 16 4a2.83 2.83 0 0 1 4 4L8 20l-5 1zM14 6l4 4"/></svg></button>`:e(m.title);
    const usage=['review','completed'].includes(m.status)?button('room-usage','生成用量报告',m.id,'small usage-trigger','aria-haspopup="dialog"'):'';
    const progress=m.status!=='completed' && !returnedToOwner(m) && !byId('projects',projectId)?.blockedReason
      ?button('room-progress','查看进度',m.id,'small','title="查询当前执行记录，不调用模型，也不会发送草稿"'):'';
    const source=m.sourceTopicId?button('topic-open','回到来源话题',m.sourceTopicId)+
      (!syncUI.readOnly()&&['review','completed','clarify'].includes(m.status)?button('topic-result','带回结论',m.id):''):'';
    return `<h2>${title}</h2><div class="actions room-tools">${source}${progress}${usage}${deliveryButton(m.taskId)}${taskTree.archiveButton(m)}</div>`;
  }
  function editTitle() {
    const m=view.m;
    view.editing=`<form class="rt-title-form" data-form="room-rename" data-id="${e(m.id)}" data-version="${m.titleRevision??0}">
      <input name="title" aria-label="任务标题" autocomplete="off" required maxlength="150" value="${e(m.title)}">
      <button type="submit" class="small primary">保存</button>
      ${button('rt-cancel-rename','取消','','small quiet')}
      <p class="form-error" role="alert"></p></form>`;
    update(view.header,header(m));
    const input=view.header.querySelector('input');
    input.select();
    input.addEventListener('keydown',event=>{
      if(event.key==='Escape' && !event.isComposing) {
        event.preventDefault();
        cancelTitle();
      }
    });
  }
  function cancelTitle() {
    if(view.header.querySelector('[type=submit]')?.disabled) return;
    view.editing=null;
    update(view.header,header(view.m));
    view.header.querySelector('.rt-title')?.focus({preventScroll:true});
  }
  async function rename(el,title) {
    if(!title) throw new Error('请填写任务标题');
    const field=el.elements.title, cancel=el.querySelector('[data-action=rt-cancel-rename]');
    field.readOnly=cancel.disabled=true;
    try {
      await post('task.rename',{meetingId:el.dataset.id,title,titleRevision:Number(el.dataset.version)});
      if(view?.header.contains(el)) {
        view.editing=null;
        update(view.header,header(view.m));
        view.header.querySelector('.rt-title')?.focus({preventScroll:true});
      }
    } finally {
      field.readOnly=cancel.disabled=false;
    }
  }
  function navigation() {
    const {start,end,m}=view;
    const count=m.entries.length, more=count-end;
    const older=start?button('rt-older','← 更早记录','','small quiet'):'';
    const newer=more>pageSize?button('rt-newer','较新记录 →','','small quiet'):'';
    const latest=more?button('rt-latest','回到最新 ↓','','small dark',`title="后面还有 ${more} 条发言"`):'';
    const range=start || more?(start+1)+'–'+end+' / '+count:count+' 条发言';
    update(view.tools,`<div class="actions">${older}<span class="metadata">${range}</span>${newer}</div>
      <div class="actions">${latest}${button('rt-search','查找记录','','small quiet','aria-haspopup="dialog"')}</div>`);
  }
  function finalBlock(m) {
    if(view.end!==m.entries.length) return '';
    if(view.outgoing) return outgoingBubble(view.outgoing);
    const work=view.work?.footer||'';
    if(!['review','completed'].includes(m.status)) return work;
    return `<section class="room-delivery"><div class="line"><h3>${m.status==='completed'?'已验收交付':'待验收交付'}</h3>
      <div class="actions">${roomLists.files(m,null,'final')}${m.status==='review'?button('room-accept','确认验收',m.id,'primary small',`data-revision="${e(m.revision)}"`):''}</div></div>${work}</section>`;
  }
  function messageText(entry) {
    // File buttons open the saved version. Strip local CLI links from assistant prose.
    if(entry.role==='user' || !entry.text.includes('](')) return entry.text;
    return entry.text.replace(/\[([^\]\n]+)\]\(<?(?:[A-Za-z]:[\\\/]|\/)[^\n]*?>?\)/g,'$1');
  }
  function message(m,entry,retry) {
    const name=speaker(entry);
    const undone=entry.undone||(entry.runId&&runFor(entry.runId)?.undone);
    const status=undone?'已撤销':entry.superseded?'已替换':verdicts[entry.verdict];
    const pending=entry.pending?`<div class="actions room-pending"><small role="status">已收到 · ${m.adjustmentId?'正在判断影响':'等待本轮结束或协调处理'}</small>
      ${retry?button('room-reassess','重新处理',m.id,'small',`data-revision="${e(m.revision)}" title="重新处理任务中待处理的追加要求"`):''}</div>`:'';
    const old=view.records.get(entry.id);
    const images=(entry.artifactIds||[]).slice(0,4).map(id=>byId('artifacts',id))
      .filter(a=>a?.projectId===projectId && a.kind==='image' && !a.deleted);
    const previews=images.length>1?'<div class="task-images">'+images.map(a=>
      '<button type="button" data-action="file" data-id="'+e(a.id)+'"><img loading="lazy" src="'+e(fileUrl(a.id))+'" alt="'+e(fileName(a))+'"></button>').join('')+'</div>':'';
    const work=entry.role==='worker'&&!undone?view.work?.buttons.get(entry.runId):'';
    const files=previews+roomLists.files(m,entry,'received')+roomLists.files(m,entry,'sent')+(work||'');
    const title=name+(status?' · '+status:'');
    const sourceContext=entry===m.entries[0] && entry.role==='user' ? m.sourceContext : undefined;
    if(old && old.text===entry.text && old.title===title && old.files===files && old.pending===pending &&
       old.role===entry.role && old.createdAt===entry.createdAt && old.sourceContext===sourceContext) return old;
    const node=document.createElement('article');
    const content=messageText(entry), open=view.expanded.has(entry.id);
    const key='rt-message-'+entry.id;
    node.className='room-entry'+(entry.role==='user'?' from-user':'')+(open?' rt-open':'');
    node.dataset.entry=entry.id;
    node.innerHTML=`<header><strong>${e(title)}</strong><time>${e(timeOf(entry.createdAt))}</time></header>
      <div class="rt-bubble">
        <p class="copy rt-text" id="${e(key)}"></p>
        ${sourceContext?'<details><summary>来源话题的参考资料</summary><pre>'+e(sourceContext)+'</pre></details>':''}
        <div class="rt-actions">${button('rt-toggle',open?'收起':'展开全文',entry.id,'small rt-toggle',`hidden aria-expanded="${open}" aria-controls="${e(key)}"`)}${roomLists.textButton(entry,content)}${files}</div>
      </div>${pending}`;
    const body=node.querySelector('.rt-text');
    // Keep megabyte-scale pasted logs out of layout until expanded.
    body.textContent=open?content:content.slice(0,1600);
    return {node,body,toggle:node.querySelector('.rt-toggle'),text:entry.text,content,files,pending,title,role:entry.role,createdAt:entry.createdAt,sourceContext};
  }
  function measure() { chatWindow.measure([...view.records.values()]); }
  function reconcile() {
    const {m,start,end}=view;
    const retry=canAdjustRoom(m) && m.entries.findLast(entry=>entry.pending);
    const records=new Map();
    for(let i=start;i<end;i++) {
      const entry=m.entries[i];
      records.set(entry.id,message(m,entry,entry===retry));
    }
    const changed=chatWindow.reconcile(view,records);
    navigation();
    update(view.delivery,finalBlock(m));
    if(changed) measure();
  }
  function monitor(m,offline=false) {
    if(view.outgoing && !offline) return update(view.state,'');
    const s=offline?{tone:'error',label:'连接中断',detail:'任务状态暂未更新。',action:'refresh',cta:'重新连接'}:roomMonitor(m);
    const action=s.action?button(s.action,s.cta,s.id,'small'):'';
    update(view.state,'<div class="rt-signal '+s.tone+'"><strong>'+e(s.label)+'</strong><span>'+e(s.detail)+'</span>'+action+'</div>');
  }
  function offline() {
    if(view) monitor(view.m,true);
  }
  function render(m,heading) {
    const fresh=view?.id!==m.id || view?.project!==m.projectId;
    if(fresh) mount(m);
    const {stream}=view;
    const pin=fresh || atBottom();
    const outgoing=pendingRoomMessage(m);
    const undo=m.topicHandoff&&data.capabilities?.workUndo&&!syncUI.readOnly();
    const changed=view.m!==m || view.artifacts!==data.artifacts || outgoing!==view.outgoing ||
      view.undo!==undo || (undo&&view.runs!==data.runs);
    view.undo=undo;
    view.runs=data.runs;
    if(changed) view.work=undo?workUI.team(m):null;
    view.outgoing=outgoing;
    const point=!pin && changed && chatWindow.anchor(view);
    view.m=m;
    view.artifacts=data.artifacts;
    update(view.top,heading);
    update(view.nav,meetingList(),'.rows');
    update(view.header,header(m));
    update(view.sidebar,roomProgress(m),'.room-side-body');
    monitor(m,loaded && !isOnline);
    update(view.composer,m.status==='completed'?'':roomComposer(m,true));
    const input=$('#room-text');
    if(input) {
      // A new revision alone must not replace the textarea or disturb selection.
      input.form.dataset.revision=String(m.revision);
      const draft=sessionStorage.getItem(input.dataset.draft)||'';
      if(input.value!==draft) input.value=draft;
    }
    if((pin && changed) || view.end>m.entries.length) {
      view.end=m.entries.length;
      view.start=Math.max(0,view.end-pageSize);
    }
    if(changed || view.retry!==canAdjustRoom(m)) {
      view.retry=canAdjustRoom(m);
      reconcile();
    }
    if(pin) stream.scrollTop=stream.scrollHeight;
    else chatWindow.restore(view,point);
    view.follow=atBottom();
  }
  function page(start,end,bottom) {
    view.start=start;view.end=end;
    reconcile();
    view.stream.scrollTop=bottom?view.stream.scrollHeight:0;
    view.follow=atBottom();
  }
  function latest() {
    if(!view) return;
    const n=view.m.entries.length;
    page(Math.max(0,n-pageSize),n,true);
  }
  function toggle(id) {
    const r=view.records.get(id);
    const open=r.node.classList.toggle('rt-open');
    if(open) view.expanded.add(id);
    else view.expanded.delete(id);
    r.body.textContent=open?r.content:r.content.slice(0,1600);
    r.toggle.setAttribute('aria-expanded',String(open));
    r.toggle.textContent=open?'收起':'展开全文';
    const top=r.node.getBoundingClientRect().top-view.stream.getBoundingClientRect().top;
    if(top<0) view.stream.scrollTop+=top;
    view.follow=atBottom();
  }
  function showSteps(index=0) {
    const runs=roomRuns(view.m);
    const pages=Math.max(1,Math.ceil(runs.length/20));
    const n=Math.min(pages-1,Math.max(0,index));
    const steps=runs.slice(n*20,n*20+20).map(r=>roomStep(view.m,r,true)).join('');
    const pagesBar=pages>1?`<div class="rt-pages">${button('rt-steps-page','上一页',n-1,'small',n?'':'disabled')}<small>${n+1} / ${pages}</small>${button('rt-steps-page','下一页',n+1,'small',n+1<pages?'':'disabled')}</div>`:'';
    modal('执行清单',`<div class="rt-records">${steps}</div>${pagesBar}`);
    $('#dialog').scrollTop=0;
  }
  function searchPage(index=0) {
    const query=$('#rt-query').value.trim().toLowerCase();
    const rows=[];
    let count=0;
    for(let i=view.m.entries.length-1;i>=0;i--) {
      const entry=view.m.entries[i];
      const pos=query?entry.text.toLowerCase().indexOf(query):0;
      if(pos<0 && !speaker(entry).toLowerCase().includes(query)) continue;
      if(Math.floor(count++/20)!==index) continue;
      const start=Math.max(0,pos-32);
      const preview=(start?'…':'')+entry.text.slice(start,start+140);
      rows.push(`<button type="button" class="row-select" data-action="rt-jump" data-id="${e(entry.id)}">
        <strong>${e(speaker(entry))} · 第 ${i+1} 条</strong><small>${e(preview)}</small></button>`);
    }
    $('#rt-hits').innerHTML=`<div class="rt-pages">${index?button('rt-hits','上一页',index-1):''}
      <small>共 ${count} 条</small>${count>(index+1)*20?button('rt-hits','下一页',index+1):''}</div><div class="rt-records">${rows.join('')}</div>`;
  }
  function jump(id) {
    const i=view.m.entries.findIndex(entry=>entry.id===id);
    if(i<0) return;
    $('#dialog').close();
    const start=Math.max(0,i-5);
    page(start,Math.min(start+pageSize,view.m.entries.length),false);
    const record=view.records.get(id);
    if(!record.toggle.hidden && !view.expanded.has(id)) toggle(id);
    view.stream.scrollTop+=record.node.getBoundingClientRect().top-view.stream.getBoundingClientRect().top;
    record.node.tabIndex=-1;
    record.node.focus({preventScroll:true});
  }
  function click(action,id) {
    if(!view || meetingId!==view.id || tab!=='meetings') return;
    switch(action) {
      case 'rt-rename': return editTitle();
      case 'rt-cancel-rename': return cancelTitle();
      case 'rt-reply':
        latest();
        $('#room-text')?.focus();
        break;
      case 'rt-delivery':
        latest();
        view.delivery.scrollIntoView({block:'nearest'});
        view.delivery.querySelector('button')?.focus({preventScroll:true});
        break;
      case 'rt-members':
        view.sidebar.querySelector('[data-action=member-picker]')?.click();
        break;
      case 'rt-coordination':
        view.composer.querySelector('[data-action=room-resume-coordination]')?.focus();
        break;
      case 'rt-step': {
        const step=[...view.sidebar.querySelectorAll('[data-run]')].find(el=>el.dataset.run===id);
        if(!step) return showSteps();
        step.tabIndex=-1;
        step.focus({preventScroll:true});
        step.scrollIntoView({block:'center'});
        break;
      }
      case 'rt-toggle':toggle(id);break;
      case 'rt-older':page(Math.max(0,view.start-pageSize),view.start,true);break;
      case 'rt-newer':page(view.end,Math.min(view.end+pageSize,view.m.entries.length),false);break;
      case 'rt-latest':latest();break;
      case 'rt-steps':showSteps();break;
      case 'rt-steps-page':showSteps(Number(id));break;
      case 'rt-search':
        modal('查找任务记录','<input type="search" id="rt-query" aria-label="搜索发言人或内容" placeholder="搜索发言人或内容"><div id="rt-hits"></div>');
        $('#rt-query').addEventListener('input',()=>searchPage());
        $('#rt-query').focus();
        searchPage();
        break;
      case 'rt-hits':searchPage(Number(id));break;
      case 'rt-jump':jump(id);break;
    }
  }
  return {render,reset,click,latest,offline,rename};
})();

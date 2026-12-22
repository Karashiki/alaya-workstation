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

const roomThread=(()=>{
  const {pageSize,update}=chatWindow;
  const labels={user:'你',coordinator:'PM',system:'系统'};
  const verdicts={pass:'审阅通过',blocked:'环境受阻，待复测',revise:'要求返修'};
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
        <div class="rt-input"></div>
      </section><aside class="room-sidebar"></aside></div>`;
    const stream=$('.room-transcript');
    view={id:m.id,project:m.projectId,stream,expanded:new Set(),records:new Map(),
      end:0,start:0,follow:true,top:$('.rt-top'),nav:$('.room-nav'),sidebar:$('.room-sidebar'),
      header:$('.room-session > header'),tools:$('.rt-navigation'),entries:$('.rt-entries'),
      delivery:$('.rt-end'),composer:$('.rt-input')};
    chatWindow.observe(view,measure,atBottom);
  }
  function atBottom() {
    const {stream,end,m}=view;
    return end===m.entries.length && stream.scrollHeight-stream.clientHeight-stream.scrollTop<32;
  }
  function header(m) {
    const usage=['review','completed'].includes(m.status)?button('room-usage','生成用量报告',m.id,'small usage-trigger','aria-haspopup="dialog"'):'';
    const progress=m.status!=='completed' && !returnedToOwner(m) && !byId('projects',projectId)?.blockedReason
      ?button('room-progress','查看进度',m.id,'small','title="查询当前执行记录，不调用模型，也不会发送草稿"'):'';
    return `<h2>${e(m.title)}</h2><div class="actions room-tools">${progress}${usage}${taskTree.archiveButton(m)}${badge(executionMembers(m)?.length===0 && m.status!=='completed'?'paused':m.status)}</div>`;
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
    if(view.end!==m.entries.length || !['review','completed'].includes(m.status)) return '';
    return `<section class="room-delivery"><div class="line"><h3>${m.status==='completed'?'已验收交付':'待验收交付'}</h3>
      <div class="actions">${roomLists.files(m,null,'final')}${m.status==='review'?button('room-accept','确认验收',m.id,'primary small',`data-revision="${e(m.revision)}"`):''}</div></div></section>`;
  }
  function messageText(entry) {
    // File buttons open the saved version. Strip local CLI links from assistant prose.
    if(entry.role==='user' || !entry.text.includes('](')) return entry.text;
    return entry.text.replace(/\[([^\]\n]+)\]\(<?(?:[A-Za-z]:[\\\/]|\/)[^\n]*?>?\)/g,'$1');
  }
  function message(m,entry,retry) {
    const name=speaker(entry);
    const status=entry.superseded?'已替换':verdicts[entry.verdict];
    const pending=entry.pending?`<div class="actions room-pending"><small role="status">已收到 · ${m.adjustmentId?'正在判断影响':'等待本轮结束或协调处理'}</small>
      ${retry?button('room-reassess','重新处理',m.id,'small',`data-revision="${e(m.revision)}" title="重新处理任务中待处理的追加要求"`):''}</div>`:'';
    const old=view.records.get(entry.id);
    const images=(entry.artifactIds||[]).slice(0,4).map(id=>byId('artifacts',id))
      .filter(a=>a?.projectId===projectId && a.kind==='image' && !a.deleted);
    const previews=images.length>1?'<div class="task-images">'+images.map(a=>
      '<button type="button" data-action="file" data-id="'+e(a.id)+'"><img loading="lazy" src="'+e(fileUrl(a.id))+'" alt="'+e(fileName(a))+'"></button>').join('')+'</div>':'';
    const files=previews+roomLists.files(m,entry,'received')+roomLists.files(m,entry,'sent');
    const title=name+(status?' · '+status:'');
    if(old && old.text===entry.text && old.title===title && old.files===files && old.pending===pending &&
       old.role===entry.role && old.createdAt===entry.createdAt) return old;
    const node=document.createElement('article');
    const content=messageText(entry), open=view.expanded.has(entry.id);
    const key='rt-message-'+entry.id;
    node.className='room-entry'+(entry.role==='user'?' from-user':'')+(open?' rt-open':'');
    node.dataset.entry=entry.id;
    node.innerHTML=`<header><strong>${e(title)}</strong><time>${e(timeOf(entry.createdAt))}</time></header>
      <div class="rt-bubble">
        <p class="copy rt-text" id="${e(key)}"></p>
        <div class="rt-actions">${button('rt-toggle',open?'收起':'展开全文',entry.id,'small rt-toggle',`hidden aria-expanded="${open}" aria-controls="${e(key)}"`)}${roomLists.textButton(entry,content)}${files}</div>
      </div>${pending}`;
    const body=node.querySelector('.rt-text');
    // Keep megabyte-scale pasted logs out of layout until expanded.
    body.textContent=open?content:content.slice(0,1600);
    return {node,body,toggle:node.querySelector('.rt-toggle'),text:entry.text,content,files,pending,title,role:entry.role,createdAt:entry.createdAt};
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
  function render(m,heading) {
    const fresh=view?.id!==m.id || view?.project!==m.projectId;
    if(fresh) mount(m);
    const {stream}=view;
    const pin=fresh || atBottom();
    const changed=view.m!==m || view.artifacts!==data.artifacts;
    const point=!pin && changed && chatWindow.anchor(view);
    view.m=m;
    view.artifacts=data.artifacts;
    update(view.top,heading);
    update(view.nav,meetingList(),'.rows');
    update(view.header,header(m));
    update(view.sidebar,roomProgress(m),'.room-side-body');
    update(view.composer,m.status==='completed'?'':roomComposer(m,true));
    const input=$('#room-text');
    if(input) {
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
  return {render,reset,click,latest};
})();

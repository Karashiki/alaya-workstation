'use strict';

const roomLists=(()=>{
  const dialog=$('#dialog');
  const pageSize=30;
  const titles={sent:'文件清单',received:'收到的文件',final:'交付清单',
    worker:'文件清单',products:'工位产物',task:'交付文件'};
  const texts=new WeakMap();
  let active;

  // Most messages only need an attachment count. Resolve snapshots on demand
  // and share the index until the next state refresh replaces the array.
  function artifact(id) {
    const a=byId('artifacts',id);
    return a?.projectId===projectId ? a : null;
  }
  function idsFor(m,entry,kind) {
    if(kind==='final') return m.resultArtifactIds;
    if(kind==='received') return entry?.inputIds;
    if(kind==='sent') return entry?.artifactIds;
  }
  function trigger(kind,id,ids) {
    if(!ids?.length) return '';
    if((kind==='sent' || kind==='worker') && ids.length===1) {
      const a=artifact(ids[0]);
      if(!a) return '';
      const thumb=a.kind==='image'?`<img src="${e(fileUrl(a.id))}" alt="" loading="lazy">`:'';
      const message=kind==='worker'?` data-message="${e(id)}"`:'';
      return `<button class="room-file rl-single" type="button" data-action="file" data-id="${e(a.id)}"${message} title="${e(artifactPath(a))}">${thumb}<span>${e(fileName(a))}</span></button>`;
    }
    return button('rl-files',titles[kind]+'（'+ids.length+'）',id,
      'small rl-trigger',`data-kind="${kind}" aria-haspopup="dialog"`);
  }
  function files(m,entry,kind) {
    if(m.projectId!==projectId) return '';
    return trigger(kind,kind==='final'?m.id:entry?.id,idsFor(m,entry,kind));
  }

  const own=item=>item?.projectId===projectId && item.workerId===workerId;
  const visibleRun=r=>own(r) && !r.adjustment && !['import','restore'].includes(r.kind);
  function message(id) {
    const m=byId('messages',id);
    return own(m) && m.delivery!=='withdrawn' ? m : null;
  }
  // Match conversations.bubble. In particular an explicit [] suppresses older
  // run inputs, and a quoted message does not lend its files to the reply.
  function messageIds(m) {
    if(m.artifactIds) return m.artifactIds;
    if(m.role!=='user' || m.delivery) return [];
    const r=byId('runs',m.runId);
    return visibleRun(r) && r.source!=='pm' && r.kind!=='room-coordinate' ? r.artifactIds || [] : [];
  }
  function workerFiles(id,ids) {
    const m=ids?.length && message(id);
    return m ? trigger('worker',id,messageIds(m)) : '';
  }
  function workerProducts(id,files) {
    return id===workerId ? trigger('products',id,files) : '';
  }
  function taskFiles(id) {
    return trigger('task',id,taskIds(id));
  }
  function participates(id) {
    const task=byId('tasks',id);
    return task?.projectId===projectId && (task.ownerId===workerId ||
      task.items?.some(item=>item.workerId===workerId) ||
      list('runs').some(r=>r.taskId===id && visibleRun(r)) ||
      list('messages').some(m=>m.taskId===id && own(m)));
  }
  function taskIds(id) {
    if(!participates(id)) throw new Error('该任务不在当前工位。');
    const results=new Set();
    for(const m of projectRows('meetings')) {
      if(m.parentId===id || m.taskId===id) for(const key of m.resultArtifactIds || []) results.add(key);
    }
    return projectRows('artifacts').filter(a=>!a.deleted && (a.taskId===id || results.has(a.id))).map(a=>a.id);
  }

  function textButton(entry,content,worker=false) {
    if(!content?.includes('\n')) return '';
    let items=0;
    const lines=content.split('\n');
    if(lines.length<3) return '';
    for(const line of lines) {
      const s=line.trimStart();
      if(/^(?:[-*+]\s|[•●▪▫◦☐☑✓✔✅❌]|\[[ xX✓]\]|[（(][\d一二三四五六七八九十]+[）)]|[\d一二三四五六七八九十]+[、）)．]|\d+\.(?!\d))/.test(s)
        || /^[^|\n]*\|[^|\n]+\|/.test(s)) items++;
      if(items>=3) {
        if(!worker) texts.set(entry,content);
        return button('rl-text','查看清单',entry.id,'small rl-trigger',
          'aria-haspopup="dialog"'+(worker?' data-kind="worker"':''));
      }
    }
    return '';
  }
  function workerText(id,content) {
    const m=message(id);
    if(!m) return '';
    if(!texts.has(m)) texts.set(m,textButton(m,content,true));
    return texts.get(m);
  }

  const normalize=value=>value.replaceAll('\\','/').toLowerCase();
  function fileRow(a) {
    const path=artifactPath(a);
    const slash=path.lastIndexOf('/');
    const folder=slash<0?'':`<small>${e(path.slice(0,slash+1))}</small>`;
    const name=e(fileName(a));
    return `<div class="rl-row" role="listitem">
      <button type="button" class="rl-preview" data-action="rl-preview" data-id="${e(a.id)}" title="${e(path)}">
        <span><strong>${name}</strong>${folder}${a.deleted?'<small>删除前快照</small>':''}</span><span>预览</span>
      </button>
      ${fileReference(a)}<a class="rl-download link-button small" href="${e(fileUrl(a.id))}?download=1" download aria-label="下载 ${name}">下载</a>
    </div>`;
  }
  function renderPage(page) {
    const {root,matches}=active;
    const pages=Math.max(1,Math.ceil(matches.length/pageSize));
    active.page=Math.max(1,Math.min(page,pages));
    const start=(active.page-1)*pageSize;
    active.visible=matches.slice(start,start+pageSize);
    const rows=root.querySelector('.rl-rows');
    rows.innerHTML=active.visible.map(item=>fileRow(item.file)).join('') || '<p class="rl-empty">没有匹配的文件</p>';
    rows.scrollTop=0;
    root.querySelector('.rl-count').textContent=matches.length+' 个文件'+(pages>1?' · 第 '+active.page+' / '+pages+' 页':'');
    root.querySelector('.rl-pages').hidden=pages===1;
    root.querySelector('[data-action=rl-prev]').disabled=active.page===1;
    root.querySelector('[data-action=rl-next]').disabled=active.page===pages;
  }
  function detailFrom(el) {
    const pane=el?.closest('#cv-detail');
    if(!pane) return null;
    const id=pane.dataset.id;
    return {id,pane,panel:pane.closest('.cv-panel'),el,title:$('#dialog-title').textContent,
      top:pane.scrollTop,outer:dialog.scrollTop,task:byId('tasks',id)};
  }
  const detailButton=()=>button('rl-detail','返回任务详情','','small rl-detail');
  function show(title,content,workerTrigger) {
    const detail=detailFrom(workerTrigger);
    modal(title,`<div class="rl-pane">${detail?detailButton():''}${content}</div>`);
    dialog.scrollTop=0;
    const root=$('#dialog .rl-pane');
    active={projectId,...(workerTrigger?{workerId}:{meetingId}),title,root,detail};
    return root;
  }
  function openList(title,ids,workerTrigger) {
    const all=[];
    for(const id of ids) {
      const file=artifact(id);
      if(file) all.push({file,path:normalize(artifactPath(file))});
    }
    if(!all.length) throw new Error('这份清单中的文件已不可用。');
    const root=show(title,`<div class="rl-files">
      <input id="rl-search" type="search" placeholder="搜索文件名或路径" aria-label="搜索文件名或路径" autocomplete="off">
      <div class="rl-tools"><span class="rl-count" role="status"></span>
        <div class="rl-pages">${button('rl-prev','上一页')}${button('rl-next','下一页')}</div>
      </div>
      <div class="rl-rows" tabindex="0" role="list" aria-label="${e(title)}"></div>
    </div>`,workerTrigger);
    const search=root.querySelector('#rl-search');
    active.matches=all;
    search.addEventListener('input',()=>{
      const query=normalize(search.value.trim());
      active.matches=query?all.filter(item=>item.path.includes(query)):all;
      renderPage(1);
    });
    renderPage(1);
    if(!matchMedia('(pointer: coarse)').matches) search.focus({preventScroll:true});
  }

  // The usual file preview shares the app dialog. Keep only one page of rows
  // detached while it is open, including the search field and focus target.
  function preview(id,el) {
    const a=artifact(id);
    if(!a || !active.visible.some(item=>item.file.id===id)) throw new Error('文件已不可用。');
    const rows=active.root.querySelector('.rl-rows');
    active.position={el,top:rows.scrollTop,outer:dialog.scrollTop};
    openFile(a);
    $('#dialog-body').insertAdjacentHTML('afterbegin',button('rl-back','返回清单','','small rl-back'));
    active.back=$('#dialog .rl-back');
    dialog.scrollTop=0;
    active.back.focus({preventScroll:true});
  }
  const current=()=>active && active.projectId===projectId &&
    (active.workerId ? active.workerId===workerId : active.meetingId===meetingId);
  function back() {
    const {title,root,position}=active;
    modal(title,'');
    $('#dialog-body').append(root);
    root.querySelector('.rl-rows').scrollTop=position.top;
    dialog.scrollTop=position.outer;
    position.el.focus({preventScroll:true});
    active.back=null;
  }
  function returnDetail() {
    const {detail}=active;
    active=null;
    if(!participates(detail.id)) return dialog.close();
    modal(detail.title,'');
    $('#dialog-body').append(detail.panel);
    // A state refresh while reading the list may have changed task controls.
    if(detail.task!==byId('tasks',detail.id)) conversations.sync();
    detail.pane.scrollTop=detail.top;
    dialog.scrollTop=detail.outer;
    const {action,id,kind}=detail.el.dataset;
    const target=detail.el.isConnected ? detail.el : [...detail.pane.querySelectorAll('button')].find(b=>
      b.dataset.action===action && b.dataset.id===id && b.dataset.kind===kind);
    target?.focus({preventScroll:true});
  }
  // A single attachment still has the usual file action. Only intercept it
  // inside a task panel, where its preview has a parent to return to.
  dialog.addEventListener('click',ev=>{
    const el=ev.target.closest('#cv-detail .rl-single[data-message]');
    if(!el) return;
    ev.stopPropagation();
    const m=message(el.dataset.message), file=artifact(el.dataset.id);
    if(!file || !m || !messageIds(m).includes(file.id)) return;
    const detail=detailFrom(el);
    openFile(file);
    $('#dialog-body').insertAdjacentHTML('afterbegin',detailButton());
    active={projectId,workerId,detail,root:$('#dialog .rl-detail')};
    dialog.scrollTop=0;
    active.root.focus({preventScroll:true});
  });
  // Run before the shared dialog's close handler clears the body. Never reopen
  // a list if the user has continued to a restore or handoff dialog.
  dialog.addEventListener('close',()=>{
    if(dialog.open) return;
    if(current() && active.back?.isConnected) back();
    else if(current() && active.detail && active.root.isConnected) returnDetail();
    else active=null;
  },true);
  function openWorker(action,id,el) {
    if(byId('workers',workerId)?.projectId!==projectId) throw new Error('工位已切换，请重新打开。');
    const kind=el.dataset.kind;
    if(kind==='worker') {
      const m=message(id);
      if(!m) throw new Error('这条消息已不可用。');
      if(action==='rl-text') return show('消息清单','<div class="rl-text" tabindex="0">'+e(m.content)+'</div>',el);
      return openList(titles.worker,messageIds(m),el);
    }
    if(kind==='task') return openList(titles.task,taskIds(id),el);
    if(kind==='products' && id===workerId) {
      const files=sortRecent(list('artifacts').filter(a=>own(a) && !a.deleted));
      return openList(titles.products,files.map(a=>a.id),el);
    }
    throw new Error('工位已切换，请重新打开。');
  }
  function click(action,id,el) {
    if(action==='rl-files' || action==='rl-text') {
      if(['worker','task','products'].includes(el.dataset.kind)) return openWorker(action,id,el);
      const m=selected('meetings',meetingId);
      const entry=m?.entries?.find(item=>item.id===id);
      if(!m || (!entry && id!==m.id)) throw new Error('会议内容已更新，请重新打开。');
      if(action==='rl-text' && entry) {
        show('发言清单','<div class="rl-text" tabindex="0">'+e(texts.get(entry) ?? entry.text)+'</div>');
      } else {
        const kind=el.dataset.kind;
        const ids=idsFor(m,entry,kind);
        if(ids?.length && (kind!=='final'||id===m.id)) openList(titles[kind],ids);
      }
      return;
    }
    if(!current()) return;
    if(action==='rl-detail' && active.detail) return returnDetail();
    if(action==='rl-back') return back();
    if(action==='rl-preview') return preview(id,el);
    if(action==='rl-next') return renderPage(active.page+1);
    if(action==='rl-prev') return renderPage(active.page-1);
  }
  return {files,textButton,workerFiles,workerText,workerProducts,taskFiles,click};
})();

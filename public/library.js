'use strict';

// The live tree is read on demand. Snapshot IDs and paths always refer to separate sources.
const library = (() => {
  const pageSize=36;
  const order=new Intl.Collator('zh-CN',{numeric:true});
  const stamp=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
  const captions={
    final:'项目采用的图片与工作区素材',
    draft:'出图任务与原稿',
    preview:'预览图、截图与验收记录',
    other:'尚未确定用途的图片'
  };
  let state, request;
  const base=()=>'/api/projects/'+encodeURIComponent(projectId);
  const workspaceUrl=path=>base()+'/workspace/file?path='+encodeURIComponent(path);
  const source=item=>item.path ? workspaceUrl(item.path) : fileUrl(item.id);
  const nameOf=item=>item.path || item.name;
  const leaf=path=>path.split('/').pop();
  const parent=path=>path.slice(0,Math.max(0,path.lastIndexOf('/')));
  const crumb=(action,label,id='',current=false)=>button('lib-'+action,label,id,'lib-crumb',current?'aria-current="location"':'');
  const tools=(path,extra='')=>`<div class="lib-tools"><nav class="lib-trail" aria-label="当前位置">${path.join('<span aria-hidden="true">/</span>')}</nav><div class="actions">${extra}</div></div>`;
  const refreshButton=()=>button('lib-refresh','刷新','','small quiet',request?'disabled':'');
  function size(bytes) {
    if(bytes<1024) return bytes+' B';
    const unit=Math.min(3,Math.floor(Math.log(bytes)/Math.log(1024)));
    return Number((bytes/(1024**unit)).toFixed(1))+' '+['B','KB','MB','GB'][unit];
  }
  function reset() {
    request?.abort();
    request=state=null;
  }
  async function read() {
    request?.abort();
    const pending=request=new AbortController();
    const art=tab==='art';
    const path=state.path;
    state.error='';
    try {
      const url=base()+'/workspace'+(art?'/images?hash=1':'?path='+encodeURIComponent(path));
      const response=await fetch(url,{cache:'no-store',signal:pending.signal});
      if(!response.ok) throw new Error();
      const result=await response.json();
      if(pending!==request) return;
      if(art) state.images=result.images;
      else state.entries=result.entries;
    } catch {
      if(pending!==request) return;
      if(art) {
        state.images=[];
        state.error='暂时无法读取工程图片，当前仅展示历史图片。';
      } else {
        state.entries=[];
        state.error=path?'此文件夹已移动或不可访问，请返回上级目录。':'暂时无法读取 Shared/Workspace，请检查项目目录。';
      }
    }
    if(pending!==request) return;
    request=null;
    draw();
  }
  function view() {
    if(!state || state.project!==projectId || state.tab!==tab) {
      reset();
      state={project:projectId,tab,path:'',history:false,filter:'all',album:'',group:null,query:'',page:0,
        tags:new Set(),untagged:false,selected:new Map(),batch:false,more:false};
    }
    const artifacts=projectRows('artifacts');
    const runs=projectRows('runs');
    // Ignore unrelated state polling. Re-read after shared work finishes, including rollbacks.
    const revision=[artifacts.at(-1)?.id,artifacts.length,...runs.filter(r=>r.shared && activeRun(r)).map(r=>r.id)].join('/');
    if(state.revision!==revision) {
      state.revision=revision;
      if(tab==='art' || !state.history) read();
    }
    if(tab==='delivery') return state.history ? snapshots(artifacts) : folder();
    if(state.images && (state.indexedImages!==state.images || state.indexedData!==data)) {
      const notes=projectRows('imageNotes');
      const byHash=new Map(notes.map(n=>[n.hash,n]));
      state.origins=new Map(artifacts.filter(a=>a.kind==='image' && !a.deleted && a.hash).map(a=>[a.hash,a]));
      state.albums=projectAlbums(state.images,artifacts,runs,notes).map(album=>({
        ...album,items:album.items.map(item=>({...item,note:byHash.get(item.hash),purpose:album.id}))
      }));
      state.all=state.albums.flatMap(a=>a.items);
      state.vocabulary=[...new Set(notes.flatMap(n=>n.tags || []))].sort(order.compare);
      state.indexedData=data;
      state.indexedImages=state.images;
    }
    return gallery();
  }

  function row(entry) {
    const {directory,name}=entry;
    const path=state.path ? state.path+'/'+name : name;
    const icon=directory?'<path d="M2 6V4h7l3 3h10v13H2z"/><path d="M2 10h20"/>':'<path d="M5 2h9l5 5v15H5z M14 2v6h5 M9 12h6m-6 4h4"/>';
    const type=directory?'folder':'file';
    const open=`<button class="lib-name" data-action="lib-${type}" data-id="${e(path)}"><svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${e(name)}</span></button>`;
    const info=directory?'<td class="lib-date"></td><td></td><td aria-hidden="true">›</td>':
      `<td class="lib-date">${e(stamp.format(new Date(entry.modifiedAt)))}</td><td>${size(entry.size)}</td><td>${fileReference({path})}<a href="${e(workspaceUrl(path))}&amp;download=1" download aria-label="下载 ${e(name)}">下载</a></td>`;
    return `<tr class="lib-${type}"><td>${open}</td>${info}</tr>`;
  }
  function folder() {
    const {path,entries,error}=state;
    const parts=path ? path.split('/') : [];
    const trail=[crumb('folder','Workspace','',!path),...parts.map((p,i)=>crumb('folder',p,parts.slice(0,i+1).join('/'),i===parts.length-1))];
    const dirs=entries?.filter(x=>x.directory).length;
    const stats=entries && !error?`<small>${dirs} 个文件夹 · ${entries.length-dirs} 个文件</small>`:'';
    const bar=tools(trail,stats+(path?button('lib-up','上一级',parent(path),'small quiet'):'')+refreshButton());
    const content=error?empty('无法打开目录',error):!entries?empty('正在读取目录…'):!entries.length?
      empty('此文件夹为空',path?'':'员工保存到 Shared/Workspace 的文件会显示在这里。个人工位和导入记录可在历史快照中查看。'):
      `<table class="lib-table" aria-label="工作区文件"><thead><tr><th>名称</th><th class="lib-date">修改时间</th><th>大小</th><th>操作</th></tr></thead><tbody>${entries.map(row).join('')}</tbody></table>`;
    const zip=data.capabilities?.sharedWorkspace===true?button('workspace-download','下载工程 ZIP',projectId,'small primary','title="打包 Shared/Workspace 中的当前工程"'):'';
    return panel('工作区',bar+content,`<div class="actions">${button('lib-history','历史快照')}${zip}</div>`);
  }
  async function previewFile(path,item=state.entries.find(f=>!f.directory && f.name===leaf(path))) {
    if(!item) return;
    const url=e(workspaceUrl(path));
    const text=['text','html'].includes(item.kind);
    let preview='<p class="empty">此文件可下载后在本机查看。</p>';
    if(text) preview='<pre class="lib-text">正在读取文件…</pre>';
    if(item.kind==='image') preview=`<img class="preview lib-image" src="${url}" alt="${e(item.name)}">`;
    if(['audio','video'].includes(item.kind)) preview=`<${item.kind} class="preview" src="${url}" controls></${item.kind}>`;
    modal(item.name,`${preview}<p class="metadata">Workspace/${e(path)}${item.size==null?'':' · '+size(item.size)}</p>
      <div class="actions section">${fileReference({path})}<a class="link-button small" href="${url}&amp;download=1" download>下载文件</a></div>`);
    if(!text) return;
    const box=$('#dialog .lib-text');
    if(!item.size) {box.textContent='文件为空';return;}
    try {
      const limit=256*1024;
      const response=await fetch(workspaceUrl(path),{headers:{Range:'bytes=0-'+(limit-1)},cache:'no-store'});
      if(!response.ok) throw new Error();
      box.textContent=await response.text()+(item.size>limit?'\n\n… 仅预览前 256 KB，请下载查看完整文件。':'');
    } catch { box.textContent='无法预览，请刷新目录后重试。'; }
  }

  function search() {
    const label=tab==='art'?'搜索文件名、标签或描述':'按文件名或路径搜索';
    return `<input type="search" id="lib-search" placeholder="${label}" aria-label="${label}" value="${e(state.query)}">`;
  }
  function results() {
    const {items,render,cls}=state;
    const q=state.query.trim().toLowerCase();
    const shown=state.shown=items.filter(item=>{
      const tags=item.note?.tags || [];
      if(state.untagged && tags.length) return false;
      for(const tag of state.tags) if(!tags.includes(tag)) return false;
      return !q || [nameOf(item),item.note?.description,...tags].some(s=>s?.toLowerCase().includes(q));
    });
    const count=Math.ceil(shown.length/pageSize);
    state.page=Math.max(0,Math.min(state.page,count-1));
    const start=state.page*pageSize;
    const pager=count>1?`<div class="lib-pages">${button('lib-page','上一页',state.page-1,'small',start?'':'disabled')}
      <span>${state.page+1} / ${count}</span>${button('lib-page','下一页',state.page+1,'small',state.page+1<count?'':'disabled')}</div>`:'';
    state.visible=shown.slice(start,start+pageSize);
    const cards=!shown.length ? empty(q || state.tags.size || state.untagged?'没有匹配的文件':'暂无记录') :
      `<div class="${cls}">${state.visible.map((item,i)=>render(item,i+start)).join('')}</div>${pager}`;
    return tab==='art'?selectionBar()+cards:cards;
  }
  function paged(items,render,cls) {
    Object.assign(state,{items,render,cls});
    return '<div id="lib-results">'+results()+'</div>';
  }
  function snapshots(artifacts) {
    const filters=[['all','全部'],['adopted','已采纳'],['image','图片'],['text','文本'],['html','网页']];
    const actions=`<div class="actions">${button('lib-current','返回工作区')}${button('file-import','导入文件')}<a class="link-button small" href="${base()}/export.zip" download>下载交付快照 ZIP</a></div>`;
    const bar=`<div class="lib-tools"><div class="filterbar">${filters.map(([key,title])=>button('lib-filter',title,key,'small quiet',`aria-pressed="${key===state.filter}"`)).join('')}</div>${search()}</div>`;
    const items=sortRecent(artifacts.filter(a=>state.filter==='all' || (state.filter==='adopted'&&a.adopted) || a.kind===state.filter));
    return panel('历史快照',bar+paged(items,fileCard,'card-grid'),actions);
  }

  function cover(action,id,title,caption,items) {
    // Prefer representative images over tiny separators and single-pixel textures.
    const larger=items.filter(item=>item.size>=1024);
    const pool=larger.length>=3 ? larger : items;
    const selection=pool.length<4 ? pool : [pool[0],pool[Math.floor(pool.length/3)],pool[Math.floor(2*pool.length/3)]];
    const tiles=selection.map(item=>`<img src="${e(source(item))}" loading="lazy" alt="">`).join('');
    return `<button class="lib-album" data-action="lib-${action}" data-id="${e(id)}">
      <span class="lib-mosaic tiles-${selection.length}">${tiles || '<span>暂无图片</span>'}</span>
      <span class="lib-caption"><strong>${e(title)}</strong><span>${items.length.toLocaleString('zh-CN')} 张</span></span>
      <small>${e(caption)}</small></button>`;
  }
  function thumbnail(item,index) {
    const name=leaf(nameOf(item));
    const picked=state.selected.has(item.hash);
    const check=state.batch?`<span class="lib-tick" aria-hidden="true">${picked?'✓':''}</span>`:'';
    const tags=item.note?.tags || [];
    return `<article class="file-card lib-photo">
      <button data-action="lib-photo" data-id="${index}" title="${e(nameOf(item))}" ${state.batch?'aria-pressed="'+picked+'"':''}>${check}
        <img loading="lazy" decoding="async" alt="" src="${e(source(item))}"><span>${e(name)}</span>
      </button>${tags.length?`<div class="lib-labels" title="${e(tags.join(' · '))}">${labels(tags.slice(0,3))}${tags.length>3?'<small>+'+(tags.length-3)+'</small>':''}</div>`:''}
      ${item.path || state.batch?'':workflowLink(item)}</article>`;
  }
  const labels=tags=>tags.map(t=>'<span>'+e(t)+'</span>').join('');
  function selectionBar() {
    const count=state.selected.size;
    const selected=state.visible.length && state.visible.every(i=>state.selected.has(i.hash));
    const controls=state.batch?
      button('lib-select-page',selected?'取消本页':'全选本页','','small',state.visible.length?'':'disabled')+
      button('lib-edit-many','编辑所选 · '+count,'','small primary',count?'':'disabled')+button('lib-batch','取消选择'):
      button('lib-batch','批量选择','','small',state.shown.length?'':'disabled');
    return `<div class="lib-selection">${filters(state.items)}<small>${state.shown.length.toLocaleString('zh-CN')} 张${state.tags.size>1?' · 同时包含所选标签':''}</small><div class="actions">${controls}</div></div>`;
  }
  function filters(items) {
    const counts=new Map();
    for(const item of items) for(const tag of item.note?.tags || []) counts.set(tag,(counts.get(tag)||0)+1);
    const sorted=[...counts.keys()].sort((a,b)=>counts.get(b)-counts.get(a) || order.compare(a,b));
    const visible=state.more?sorted:sorted.slice(0,10);
    const chips=[...new Set([...state.tags,...visible])].map(tag=>
      button('lib-tag',tag,tag,'small quiet',`aria-pressed="${state.tags.has(tag)}"`)).join('');
    return `<div class="filterbar lib-filters">
      ${button('lib-clear','全部','','small quiet',`aria-pressed="${!state.tags.size && !state.untagged}"`)}
      ${button('lib-untagged','未打标签','','small quiet',`aria-pressed="${state.untagged}"`)}
      ${chips}${sorted.length>10?button('lib-more',state.more?'收起':'更多标签','','small'):''}</div>`;
  }
  function gallery() {
    const {albums,album,group,error}=state;
    if(!albums) return panel('项目图库',empty('正在整理项目图片…'));
    const selected=album==='all'?{title:'全部图片',items:state.all}:albums.find(a=>a.id===album);
    const folders=album==='final' && !state.flat;
    const inGroup=folders && group!==null;
    const directory=item=>item.path?parent(item.path):'//history';
    const groupName=value=>value==='//history'?'历史快照':value || 'Workspace 根目录';
    const items=inGroup ? selected.items.filter(item=>directory(item)===group).sort((a,b)=>order.compare(nameOf(a),nameOf(b))) : selected?.items;
    const actions=`<div class="actions">${!selected?button('lib-album','全部图片','all'):''}${button('lib-manage','管理标签')}${refreshButton()}</div>`;
    let body=error?`<p class="project-alert" role="alert">${e(error)}</p>`:'';
    if(!selected) {
      body+='<div class="lib-albums">'+albums.map(a=>cover('album',a.id,a.title,captions[a.id],a.items)).join('')+'</div>';
      body+=state.vocabulary.length?filters(state.all):'<p class="lib-help">打开图片可编辑用途、标签和描述，也可以在相册中批量选择。</p>';
      return panel('项目图库',body,actions);
    }
    const trail=[crumb('album','全部相册'),crumb('album',selected.title,album,!inGroup)];
    const mode=album==='final'?button('lib-mode',folders?'按标签浏览':'按目录浏览'):'';
    if(folders && group===null) {
      const groups=new Map();
      for(const item of selected.items) {
        const path=directory(item);
        if(!groups.has(path)) groups.set(path,[]);
        groups.get(path).push(item);
      }
      const covers=[...groups.keys()].sort(order.compare).map(path=>
        cover('group',path,path && path!=='//history'?leaf(path):groupName(path),path==='//history'?'项目交付记录':'Workspace'+(path?'/'+path:''),groups.get(path)));
      body+=tools(trail,`<small>${items.length} 张</small>${mode}`);
      body+=covers.length?'<div class="lib-albums">'+covers.join('')+'</div>':empty('暂无正式素材','可以在其他相册中选中已确定使用的图片，编辑用途为正式素材。');
    } else {
      if(inGroup) trail.push(crumb('group',groupName(group),group,true));
      body+=tools(trail,mode+(items.length?search():''));
      body+=items.length ? paged(items,thumbnail,'lib-photos') : empty('这里还没有图片',inGroup?'该目录中已没有正式素材，请返回上一级。':captions[album]);
    }
    return panel('项目图库',body,actions);
  }
  function photo(index,items=state.shown) {
    const item=items[index];
    if(!item) return;
    state.slide={items,index};
    const path=nameOf(item),url=source(item);
    const note=item.note;
    const origin=item.path?state.origins.get(item.hash):item;
    const maker=byId('workers',note?.workerId || origin?.workerId);
    const title=state.albums.find(a=>a.id===item.purpose).title;
    const via=note?.manual?.purpose?'手动确认':note?.purpose?'员工标注':origin?.adopted?'已采纳':'自动推断';
    const meta=[item.path?'Workspace/'+path:artifactPath(item),maker?employeeLabel(maker):'',timeOf(item.modifiedAt || item.createdAt)].filter(Boolean).join(' · ');
    const prev=button('lib-slide','上一张','-1','small',index?'':'disabled');
    const next=button('lib-slide','下一张','1','small',index+1<items.length?'':'disabled');
    const steps=items.length>1?`<div class="actions">${prev}<small>${index+1} / ${items.length}</small>${next}</div>`:'';
    modal(leaf(path),`<div class="lib-viewer"><img class="preview" src="${e(url)}" alt="${e(leaf(path))}">
      <div class="lib-info"><strong>${title}</strong><small>${via}</small><div class="lib-labels">${labels(note?.tags || [])}</div></div>
      ${note?.description?`<p class="copy">${e(note.description)}</p>`:''}
      <p class="metadata">${e(meta)}</p>
      <div class="line">${steps}<div class="actions">${origin?workflowLink(origin):''}${button('lib-edit','编辑信息')}
      ${fileReference(item)}<a class="link-button small" href="${e(url+(item.path?'&':'?')+'download=1')}" download>下载原图</a></div></div></div>`);
  }
  function slide(step) {
    const {index,items}=state.slide;
    photo(index+step,items);
  }
  function edited() {
    if(!state || tab!=='art') return;
    state.selected.clear();
    state.batch=state.more=state.untagged=false;
    state.tags.clear();
  }
  function toggle(items,remove) {
    const picked=new Map(state.selected);
    for(const item of items) {
      if(remove) picked.delete(item.hash);
      else picked.set(item.hash,item);
    }
    if(picked.size>200) return say('一次最多编辑 200 张不同图片。',true);
    state.selected=picked;
    $('#lib-results').innerHTML=results();
  }
  function click(action,id) {
    if(!state) return;
    switch(action) {
      case 'lib-file': return previewFile(id);
      case 'lib-photo': {
        const item=state.shown[Number(id)];
        return state.batch ? toggle([item],state.selected.has(item.hash)) : photo(Number(id));
      }
      case 'lib-edit': return imageTags.edit([state.slide.items[state.slide.index]],state.vocabulary);
      case 'lib-manage': return imageTags.manage(state.all,state.vocabulary);
      case 'lib-edit-many': return imageTags.edit([...state.selected.values()],state.vocabulary);
      case 'lib-batch':
        state.selected.clear();
        state.batch=!state.batch;
        $('#lib-results').innerHTML=results();
        return;
      case 'lib-select-page':return toggle(state.visible,state.visible.every(i=>state.selected.has(i.hash)));
      case 'lib-more':state.more=!state.more;draw();return;
      case 'lib-tag':
      case 'lib-clear':
      case 'lib-untagged':
        if(!state.album) state.album='all';
        state.selected.clear();
        state.untagged=action==='lib-untagged' && !state.untagged;
        if(action!=='lib-tag') state.tags.clear();
        else if(!state.tags.delete(id)) state.tags.add(id);
        state.page=0;
        draw();return;
      case 'lib-slide': return slide(Number(id));
      case 'lib-refresh': state.selected.clear();read();draw();return;
      case 'lib-current':
      case 'lib-up':
      case 'lib-folder':
        state.history=false;
        if(action!=='lib-current') state.path=id;
        state.entries=null;
        read();
        break;
      case 'lib-history': state.history=true;state.filter='all';break;
      case 'lib-filter': state.filter=id;break;
      case 'lib-album': edited();state.album=id;state.group=null;state.flat=false;break;
      case 'lib-mode': edited();state.flat=!state.flat;state.group=null;break;
      case 'lib-group': edited();state.group=id;break;
      case 'lib-page':
        state.page=Number(id);
        $('#lib-results').innerHTML=results();
        $('.lib-tools').scrollIntoView({block:'start'});
        return;
      default:return;
    }
    state.page=0;
    if(action!=='lib-filter') state.query='';
    draw();
  }
  document.addEventListener('input',ev=>{
    if(ev.target.id!=='lib-search') return;
    state.query=ev.target.value;
    state.selected.clear();
    state.page=0;
    $('#lib-results').innerHTML=results();
  });
  $('#dialog').addEventListener('keydown',ev=>{
    if(!state?.slide || !$('.lib-viewer') || !['ArrowLeft','ArrowRight'].includes(ev.key)) return;
    ev.preventDefault();
    slide(ev.key==='ArrowLeft'?-1:1);
  });
  $('#dialog').addEventListener('close',()=>{ if(state) state.slide=null; });
  function previewImage(path) {
    return previewFile(path,{name:leaf(path),kind:'image'});
  }
  return {view,click,reset,edited,workspaceUrl,previewImage};
})();

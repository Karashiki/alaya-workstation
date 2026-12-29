'use strict';

// Each composer has a unique ID (worker, meeting, or project for a new
// meeting). Retain File objects across polling redraws, never in web storage.
const attachments = (() => {
  const drafts=new Map();
  const get=id=>drafts.get(id) || [];
  const limit=32;
  const maxSize=12*1024*1024;
  const isText=file=>file.kind?['text','html'].includes(file.kind):
    /\.(md|txt|csv|tsv|json|js|ts|css|yml|yaml|xml|py|cs|toml|ini|log|html?)$/i.test(file.name);
  const sizeLabel=n=>n<1024?n+' B':n<1024*1024?Math.ceil(n/1024)+' KiB':(n/1024/1024).toFixed(1)+' MiB';

  function picker(id,locked='') {
    const count=get(id).length;
    return `<input type="file" multiple hidden ${locked}>
      <button class="small quiet attachment-add" type="button" data-action="attachment-add" ${locked}
        title="选择、拖入或粘贴文件，每条消息最多 32 个，每个最大 12 MiB">
        <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <path d="M20 11 11 20a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7L8 17.4a2 2 0 0 1-2.8-2.8L14 5.8"/>
        </svg>添加附件${count?'（'+count+'）':''}</button>`;
  }
  function tray(id) {
    const items=get(id);
    if(!items.length) return '';
    return `<div class="draft-files" aria-label="待发送的附件">${items.map(({file,url,requestId})=>{
      const ext=file.name.match(/\.([a-z0-9]{1,5})$/i)?.[1].toUpperCase() || '文件';
      return `<div class="draft-file" title="${e(file.name)}">
        ${url?`<img src="${e(url)}" alt="">`:`<span class="file-ext">${e(ext)}</span>`}
        <div><strong>${e(file.name)}</strong><small>${sizeLabel(file.size)}</small></div>
        ${button('attachment-remove','×',requestId,'quiet',`aria-label="移除附件 ${e(file.name)}"`)}
      </div>`;
    }).join('')}</div>`;
  }
  function remove(id,items) {
    for(const item of items) if(item.url) URL.revokeObjectURL(item.url);
    const rest=get(id).filter(item=>!items.includes(item));
    if(rest.length) drafts.set(id,rest);
    else drafts.delete(id);
  }
  function move(from,to) {
    if(!drafts.has(from)) return;
    drafts.set(to,get(from));
    drafts.delete(from);
  }
  function clear() {
    for(const [id,items] of drafts) remove(id,items);
  }
  function add(form,files) {
    if(roomOutbox.has(form.dataset.id)) return say('请等当前消息发送完成后再添加附件。');
    const {id}=form.dataset;
    const current=get(id), next=[...current];
    const worker=byId('workers',id);
    const linked=refs.get(id)?.length || 0;
    let issue='';
    for(const file of files) {
      if(next.length+linked>=limit) { issue='每条消息最多可附 32 个文件，含引用文件。'; break; }
      if(file.size>maxSize) { issue=`「${file.name}」超过 12 MiB，未添加。`; continue; }
      if(worker && !canEditProject(worker) && (file.size>64000 || !isText(file))) {
        issue=workerDriver(worker)+' 工位仅支持每份 64 KB 以内的文本附件。图片或文档可交给 Codex 或在会议室上传。';
        continue;
      }
      const url=/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name)?URL.createObjectURL(file):null;
      next.push({file,url,requestId:crypto.randomUUID()});
    }
    if(next.length>current.length) {
      drafts.set(id,next);
      draw();
      $('form[data-id="'+id+'"] textarea')?.focus({preventScroll:true});
    }
    if(issue) say(issue,true);
  }
  function click(action,requestId,form) {
    if(action==='attachment-add') return form.querySelector('input[type=file]').click();
    const {id}=form.dataset;
    if(busyActions.has('form:'+form.dataset.form+':'+id)) return say('正在发送，请稍候。');
    remove(id,get(id).filter(item=>item.requestId===requestId));
    draw();
    $('form[data-id="'+id+'"] textarea')?.focus({preventScroll:true});
  }
  // Upload individually so the JSON request limit applies to one file. Keep
  // each receipt on the draft if a later upload or the message itself fails.
  async function upload(form,items,workerId,onProgress) {
    const project=projectId;
    const ids=[];
    for(const [index,item] of items.entries()) {
      if(!item.artifactId) {
        const {file,requestId}=item;
        const status=form.querySelector('[role=status]');
        if(onProgress) onProgress(`上传附件 ${index+1}/${items.length}…`);
        else if(status) status.textContent=`正在上传 ${index+1}/${items.length}…`;
        try {
          const record=await requestAction('project.attach',{projectId:project,workerId,requestId,
            name:file.name,contentBase64:await fileBase64(file)});
          item.artifactId=record.id;
        } catch(error) { throw new Error(`「${file.name}」上传失败。${error.message}`); }
      }
      ids.push(item.artifactId);
    }
    return ids;
  }

  document.addEventListener('change',ev=>{
    if(!ev.target.matches('.cv-composer input[type=file], .room-composer input[type=file]')) return;
    add(ev.target.form,ev.target.files);
    ev.target.value='';
  });
  document.addEventListener('paste',ev=>{
    if(!isComposer(ev.target) || ev.target.disabled || !ev.clipboardData) return;
    if(!ev.clipboardData.files.length) {
      if(ev.target.id==='room-text') pasteReference(ev);
      return;
    }
    ev.preventDefault();
    add(ev.target.form,ev.clipboardData.files);
  });
  const zone='.chat-column, .room-session, .room-start, .topic-center';
  const reset=()=>$('.file-drag')?.classList.remove('file-drag');
  function drag(ev) {
    const transfer=ev.dataTransfer;
    if(!transfer?.types.includes('Files')) return;
    // Avoid browser navigation on a near miss, but leave native file inputs alone.
    if(ev.target.matches?.('input[type=file]')) return;
    ev.preventDefault();
    const form=ev.target.closest?.(zone)?.querySelector('form.cv-composer, form.room-composer');
    const enabled=form && !form.querySelector('textarea').disabled && !$('#dialog').open;
    if(ev.type==='drop') {
      reset();
      if(!enabled) return;
      if([...transfer.items].some(item=>item.webkitGetAsEntry?.()?.isDirectory)) return say('请选择文件，暂不支持拖入文件夹。',true);
      add(form,transfer.files);
    } else {
      transfer.dropEffect=enabled?'copy':'none';
      if(!enabled) reset();
      else form.classList.add('file-drag');
    }
  }
  for(const type of ['dragenter','dragover','drop']) document.addEventListener(type,drag);
  document.addEventListener('dragleave',ev=>{
    if(!ev.target.closest?.(zone)?.contains(ev.relatedTarget)) reset();
  });
  document.addEventListener('dragend',reset);
  return {get,picker,tray,remove,move,clear,click,upload,isText};
})();

'use strict';

const taskTree=(()=>{
  const project=()=>byId('projects',projectId);
  const model=()=>project()?.taskTree||{revision:0,nodes:[]};
  const keyOf=t=>t.treeKey||t.id;
  const canEdit=()=>data.capabilities?.taskTree&&!syncUI.readOnly();
  const stored=key=>model().nodes.find(n=>n.key===key);
  const archived=t=>!!(stored(keyOf(t))?.archived||t.archivedAt||byId('tasks',t.taskId)?.archivedAt);
  const pref=key=>'alaya.tree.'+projectId+'.'+key;
  const folded=key=>(localStorage.getItem(pref(key))??(key==='archive'?'1':'0'))==='1';
  const fold=(key,closed)=>localStorage.setItem(pref(key),closed?'1':'0');
  const folders=()=>model().nodes.filter(n=>n.name);
  const attrs=key=>' data-key="'+e(key)+'"';
  function archiveButton(t) {
    if(!canEdit()) return '';
    const done=archived(t);
    return button(done?'tree-restore':'tree-archive',done?'移出归档':'归档',keyOf(t),'small',
      'title="'+(done?'恢复到原分组':'仅整理任务，不会验收或停止执行')+'"');
  }
  function order(items){
    const rank=new Map(model().nodes.map((n,i)=>[n.key,i]));
    return items.sort((a,b)=>(rank.get(a.key)??Infinity)-(rank.get(b.key)??Infinity));
  }
  function render(tasks) {
    const editable=canEdit(), saved=new Map(model().nodes.map(n=>[n.key,n]));
    const active=[],archive=[];
    for(const t of tasks){
      const key=keyOf(t),slot=saved.get(key);
      (archived(t)?archive:active).push({key,parent:slot?.parent||'',task:t});
    }
    const children=Object.groupBy(order(active.concat(folders())),x=>x.parent);
    const menu=(key,title)=>editable?button('tree-menu','⋯',key,'tree-more','aria-label="整理'+e(title)+'" title="移动或整理"'):'';
    const grab=editable?' draggable="true"':'';
    function entry(node,inArchive=false) {
      const {task:t,key,parent}=node, current=t.id===meetingId;
      const title=t.title||'未命名任务';
      return '<div class="tree-row tree-task'+(current?' selected':'')+'"'+attrs(key)+(inArchive?' data-archived="true"':' data-parent="'+e(parent)+'"')+grab+'>'+
        '<button type="button" class="row-select'+(current?' current':'')+'" data-action="meeting-open" data-id="'+e(t.id)+'"'+(current?' aria-current="true"':'')+'><strong>'+e(title)+'</strong><small>'+e(t.origin||'')+e(statusText[t.status]||t.status)+'</small></button>'+
        (inArchive?(editable?button('tree-restore','恢复',key,'small quiet'):''):menu(key,title))+'</div>';
    }
    function branch(key,name,list,depth=0) {
      const top=key==='root'||key==='archive',closed=folded(key);
      const size=top?(key==='root'?active.length:archive.length):list.length;
      const tools=key==='archive'?'':(editable?button('tree-new','＋',top?'':key,'tree-more','aria-label="在'+e(name)+'中新建分组" title="新建子分组"'):'')+(top?'':menu(key,name));
      const row='<div class="tree-row tree-folder'+(top?' tree-top':'')+'"'+attrs(key)+(top?'':grab)+'>'+
        '<button type="button" data-action="tree-toggle" data-id="'+e(key)+'" aria-expanded="'+(!closed)+'"><span aria-hidden="true">'+(closed?'▸':'▾')+'</span><b>'+e(name)+'</b><small>'+size+'</small></button>'+tools+'</div>';
      if(closed||depth>8) return row;
      const body=list.map(n=>n.task?entry(n,key==='archive'):branch(n.key,n.name,children[n.key]||[],depth+1)).join('');
      return row+'<div class="tree-children'+(top?' top-level':'')+'">'+(body||'<small class="tree-empty"'+attrs(key)+'>'+(key==='archive'?'暂无归档':top?'暂无任务':'可拖入任务')+'</small>')+'</div>';
    }
    const nav=branch('root','全部任务',children['']||[])+branch('archive','已归档',archive);
    return panel('任务列表','<div class="rows task-tree">'+nav+'</div>',editable?button('tree-new','新建分组','','small'):'');
  }
  function reveal(key) {
    fold('root',false);
    for(let i=0;key&&i<9;i++) {fold(key,false);key=stored(key)?.parent}
  }
  async function edit(op,fields,revision=model().revision) {
    if(!canEdit()) throw new Error('当前项目只读或需要重启工作站');
    const p=projectId;
    const result=await post('task.tree',{projectId:p,op,revision,...fields});
    if(p!==projectId)return;
    if(op==='archive') fold('archive',false);
    else if(op!=='remove') reveal(op==='create'?result.key:fields.key);
    draw();
  }
  function move(key,parent,anchor,after,revision){
    const orderKeys=order(taskEntries().map(t=>({key:keyOf(t)}))).map(n=>n.key);
    return edit('move',{key,parent,anchor,after,orderKeys},revision);
  }
  function folderPath(n) {
    const parts=[n.name];
    for(let i=0;n.parent&&i<8;i++){n=stored(n.parent);if(!n)break;parts.unshift(n.name)}
    return parts.join(' / ');
  }
  function click(action,key) {
    if(action==='tree-toggle'){fold(key,!folded(key));draw();return}
    const node=stored(key), group=node?.name;
    const attrs='data-id="'+e(key)+'" data-project="'+e(projectId)+'" data-revision="'+model().revision+'"';
    if(action==='tree-new'||action==='tree-rename'){
      const rename=action==='tree-rename';
      modal(rename?'重命名分组':'新建分组',form(action,field('分组名称','<input name="name" required maxlength="60" value="'+e(rename?group:'')+'" autocomplete="off">')+
        (!rename&&key?'<small>上级分组 · '+e(folderPath(node))+'</small>':''),rename?'保存':'创建',attrs));
      $('#dialog input[name=name]').select();return;
    }
    if(action==='tree-menu'){
      const task=taskEntries().find(t=>keyOf(t)===key);
      const excluded=new Set([key]);
      for(let i=0;i<8;i++)for(const f of folders())if(excluded.has(f.parent))excluded.add(f.key);
      const dest='<select name="parent"><option value="">全部任务（根目录）</option>'+folders().filter(f=>!excluded.has(f.key)).map(f=>
        '<option value="'+e(f.key)+'" '+(node?.parent===f.key?'selected':'')+'>'+e(folderPath(f))+'</option>').join('')+'</select>';
      const tools=group?button('tree-rename','重命名',key)+button('tree-remove','删除空分组',key,'small destructive'):archiveButton(task);
      modal(group?'整理分组 · '+group:'整理任务',form('tree-move',field('移动到',dest)+'<div class="actions">'+tools+'</div>','移动',attrs));
      return;
    }
    if(['tree-archive','tree-restore','tree-remove'].includes(action)){
      return edit(action.slice(5),{key}).then(()=>$('#dialog').close());
    }
  }
  async function submit(el,fd) {
    const {id,form,project,revision}=el.dataset;
    if(project!==projectId) throw new Error('项目已切换');
    if(form==='tree-move') await move(id,fd.get('parent'),null,false,Number(revision));
    else await edit(form==='tree-new'?'create':'rename',{key:id,parent:id,name:fd.get('name')},Number(revision));
    $('#dialog').close();
  }
  let drag, highlight;
  function clear(){if(highlight) delete highlight.dataset.drop;highlight=null}
  document.addEventListener('dragstart',ev=>{
    const row=ev.target.closest('.tree-row[draggable=true]');
    if(!row||!canEdit())return;
    drag={key:row.dataset.key,projectId,revision:model().revision};
    ev.dataTransfer.effectAllowed='move';
    ev.dataTransfer.setData('text/plain',drag.key);
  });
  function target(ev){
    if(!drag||drag.projectId!==projectId)return;
    const row=ev.target.closest('.tree-row,.tree-empty');
    if(!row||row.dataset.key===drag.key)return;
    const {key,parent}=row.dataset;
    if(key==='archive'||key==='root'||row.classList.contains('tree-folder')||row.classList.contains('tree-empty')){
      if(key==='archive'&&stored(drag.key)?.name)return;
      return {row,parent:key==='root'?'':key,mode:'into'};
    }
    if(parent===undefined)return;
    const box=row.getBoundingClientRect();
    return {row,parent,anchor:key,mode:ev.clientY>box.top+box.height/2?'after':'before'};
  }
  document.addEventListener('dragover',ev=>{
    const hit=target(ev);clear();if(!hit)return;
    ev.preventDefault();ev.dataTransfer.dropEffect='move';
    highlight=hit.row;highlight.dataset.drop=hit.mode;
  });
  document.addEventListener('dragend',()=>{drag=null;clear()});
  document.addEventListener('drop',ev=>{
    const hit=target(ev),source=drag;drag=null;clear();if(!hit)return;
    ev.preventDefault();
    const result=hit.parent==='archive'?edit('archive',{key:source.key},source.revision):
      move(source.key,hit.parent,hit.anchor,hit.mode==='after',source.revision);
    result.catch(err=>say(err.message,true));
  });
  return {render,archiveButton,click,submit};
})();

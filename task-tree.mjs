import {randomUUID} from 'node:crypto';

// Task positions are presentation metadata. Moving a task never rewrites its
// execution history, its owner, or the membership of the destination folder.
export function editTaskTree(project,data,store,invalid) {
  const {op,key,parent='',anchor,after}=data;
  const tree=project.taskTree || {revision:0,nodes:[]};
  if(data.revision!==tree.revision) throw invalid('任务列表已更新，请刷新后重试',409);
  const own=r=>r?.projectId===project.id;
  const entries=new Map();
  for(const room of store.rows('meetings').filter(own))
    entries.set(room.treeKey||room.id,room.taskId);
  for(const t of store.rows('tasks').filter(own))
    if(t.workflow==='direct'&&!t.meetingId&&!t.convertedRoomId) entries.set('desk-'+t.id,t.id);
  const imported=new Set(store.rows('meetings').filter(own).map(m=>m.originWorkerId));
  for(const msg of store.rows('messages').filter(own))
    if(!msg.taskId&&msg.workerId&&!imported.has(msg.workerId)) entries.set('chat-'+msg.workerId,null);

  const nodes=tree.nodes.filter(n=>n.name||entries.has(n.key)).map(n=>({...n}));
  const folders=new Map(nodes.filter(n=>n.name).map(n=>[n.key,n]));
  const needFolder=id=>{
    if(!folders.has(id)) throw invalid('任务分组不存在',409);
    return folders.get(id);
  };
  const locate=id=>{
    const old=nodes.find(n=>n.key===id);
    if(old) return old;
    if(!entries.has(id)) throw invalid('任务不在当前项目中',409);
    const fresh={key:id,parent:''};
    nodes.push(fresh);
    return fresh;
  };
  function name() {
    const value=typeof data.name==='string' && data.name.trim();
    if(!value||value.length>60) throw invalid('请输入 1 至 60 个字符的分组名称');
    return value;
  }
  function archived(node) {
    const id=entries.get(node.key);
    return node.archived || (id && store.get('tasks',id)?.archivedAt);
  }
  function archive(node,value) {
    const id=entries.get(node.key);
    if(id && own(store.get('tasks',id))) {
      store.patch('tasks',id,{archivedAt:value?new Date().toISOString():null});
      delete node.archived;
    } else node.archived=value;
  }
  let changed=key,restored=false;
  if(op==='create') {
    if(parent!=='') needFolder(parent);
    changed='group-'+randomUUID();
    const folder={key:changed,name:name(),parent};
    folders.set(changed,folder);
    nodes.push(folder);
  } else if(op==='rename') {
    needFolder(key).name=name();
  } else if(op==='remove') {
    const folder=needFolder(key);
    const children=nodes.filter(n=>n.parent===key);
    if(children.some(n=>n.name || !archived(n))) throw invalid('请先移出组内未归档的任务和子分组',409);
    // Hidden archive entries retain the nearest surviving restore destination.
    for(const child of children) child.parent=folder.parent;
    folders.delete(key);
    nodes.splice(nodes.indexOf(folder),1);
  } else if(op==='archive'||op==='restore') {
    if(!entries.has(key)) throw invalid('请选择当前项目的任务');
    const node=locate(key);
    restored=op==='restore' && !!archived(node);
    archive(node,op==='archive');
  } else if(op==='move') {
    // Materialize the visible default order before placing a row relative
    // to a task that has never been moved.
    const known=new Set(nodes.map(n=>n.key));
    if(Array.isArray(data.orderKeys)) for(const id of data.orderKeys) {
      if(entries.has(id)&&!known.has(id)) {
        nodes.push({key:id,parent:''});
        known.add(id);
      }
    }
    const node=locate(key);
    if(parent!=='') needFolder(parent);
    const target=anchor?locate(anchor):null;
    if(target && (target===node||target.parent!==parent)) throw invalid('请重新选择放置位置',409);
    if(!node.name && archived(node)) { archive(node,false);restored=true; }
    node.parent=parent;
    nodes.splice(nodes.indexOf(node),1);
    nodes.splice(target?nodes.indexOf(target)+(after?1:0):nodes.length,0,node);
  } else throw invalid('未知的任务列表操作');
  for(const folder of folders.values()) {
    let depth=1;
    for(let p=folder.parent;p;p=needFolder(p).parent) {
      if(p===folder.key) throw invalid('不能把分组移入自身或它的子分组');
      if(++depth>8) throw invalid('任务分组最多嵌套 8 层');
    }
  }
  const revision=tree.revision+1;
  store.patch('projects',project.id,{taskTree:{revision,nodes}});
  return {key:changed,revision,...(restored?{restored:true}:{})};
}

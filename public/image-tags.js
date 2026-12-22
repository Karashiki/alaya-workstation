'use strict';

const imageTags=(()=>{
  const purposes={final:'正式素材',draft:'创作稿',preview:'预览与测试',other:'待整理'};
  const separators=/[,，、;；]/;
  const key=s=>s.trim().toLowerCase();
  const tagsOf=item=>item.note?.tags || [];
  const selections=new WeakMap();

  function distinct(values) {
    const result=new Map();
    for(const value of values) {
      const id=key(value);
      if(id && !result.has(id)) result.set(id,value.trim());
    }
    return result;
  }
  function open(type,title,body,label) {
    modal(title,form(type,body,label,`data-id="${e(projectId)}"`));
    return $('#dialog form');
  }
  function summary(item) {
    const url=item.path?'/api/projects/'+encodeURIComponent(projectId)+'/workspace/file?path='+encodeURIComponent(item.path):fileUrl(item.id);
    const path=item.path?'Workspace/'+item.path:item.name;
    return `<div class="it-selected"><img src="${e(url)}" alt=""><span>${e(path)}</span></div>`;
  }
  function edit(items,vocabulary=[]) {
    if(!items.length || items.length>200) throw new Error('一次可编辑 1 至 200 张图片。');
    const batch=items.length>1, first=items[0];
    const note=batch?{}:first.note || {};
    const current=batch?'保留每张图的用途':'保留当前用途 · '+purposes[first.purpose]+(note.manual?.purpose?'（已确认）':'');
    const purpose=field('用途',`<select name="purpose"><option value="">${e(current)}</option>
      ${Object.entries(purposes).map(([id,title])=>`<option value="${id}">${title}</option>`).join('')}</select>
      <small>${batch?'所选图片将统一使用你指定的用途。':'选择当前用途可手动确认分类。'}</small>`);
    const options=distinct([...vocabulary,...items.flatMap(tagsOf)]);
    const chips=[...options.values()].map(tag=>button('it-tag',tag,tag,'small quiet')).join('');
    const modes=batch?`<select name="tagMode" aria-label="批量标签操作">
      <option value="add">添加标签</option><option value="remove">移除指定标签</option>
      <option value="set">替换全部标签</option><option value="clear">清空全部标签</option></select>`:'';
    const tags=`<div class="it-labels">
      <div class="line"><label for="it-tags">标签</label>${modes}</div>
      <input id="it-tags" name="tags" value="${e((note.tags || []).join('，'))}" placeholder="输入新标签，或点选已有标签" aria-describedby="it-hint">
      <small id="it-hint">用逗号分隔，最多 16 个标签，每个不超过 24 字。同一项目内，内容完全相同的图片共用标注。</small>
      ${chips?`<div class="it-chips">${chips}</div>`:''}</div>`;
    const description=field('描述',`<textarea name="description" rows="3" maxlength="500" placeholder="${batch?'留空保留各自描述，填写后将统一替换':'可选，最多 500 字'}">${e(note.description)}</textarea>`);
    const clear=batch?'<label class="choice it-clear"><input type="checkbox" name="clearDescription">清空所选图片的描述</label>':'';
    const el=open('it-edit',batch?'批量编辑 · '+items.length+' 张图片':'编辑图片信息',
      (batch?'':summary(first))+purpose+tags+description+clear,batch?'应用到 '+items.length+' 张':'保存');
    selections.set(el,{items,options});
    const fields=el.elements;
    function update() {
      const clearing=fields.tagMode?.value==='clear';
      fields.tags.disabled=clearing;
      fields.description.disabled=!!fields.clearDescription?.checked;
      const chosen=distinct(fields.tags.value.split(separators));
      for(const chip of el.querySelectorAll('[data-action=it-tag]')) {
        chip.disabled=clearing;
        chip.setAttribute('aria-pressed',String(!clearing && chosen.has(key(chip.dataset.id))));
      }
    }
    el.addEventListener('input',update);
    update();
  }
  function click(action,id,el) {
    if(action!=='it-tag') return;
    const input=el.form.elements.tags;
    const chosen=distinct(input.value.split(separators));
    if(!chosen.delete(key(id))) chosen.set(key(id),id);
    input.value=[...chosen.values()].join('，');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  }
  function manage(items,vocabulary=[]) {
    const names=distinct([...vocabulary,...items.flatMap(tagsOf)]);
    if(!names.size) return modal('管理标签',empty('暂无标签','给图片添加标签后，可在这里重命名或合并。'));
    const counts=new Map();
    for(const item of items) for(const id of distinct(tagsOf(item)).keys()) counts.set(id,(counts.get(id)||0)+1);
    const list=[...names.values()].sort((a,b)=>(counts.get(key(b))||0)-(counts.get(key(a))||0));
    const from=field('项目已用标签',`<select name="from">${list.map(tag=>`<option value="${e(tag)}">${e(tag)}${counts.has(key(tag))?' · '+counts.get(key(tag))+' 张':''}</option>`).join('')}</select>`);
    const to=field('改为',`<input name="to" list="it-names" maxlength="24" required placeholder="输入新名称，或选择已有标签合并">
      <datalist id="it-names">${list.map(tag=>`<option value="${e(tag)}"></option>`).join('')}</datalist>`);
    const el=open('it-manage','管理标签',from+to+'<p class="it-impact" role="status"></p>','重命名');
    function update() {
      const source=el.elements.from.value;
      const target=names.get(key(el.elements.to.value));
      const merge=target && key(target)!==key(source);
      el.querySelector('.it-impact').textContent=merge?
        `将把本项目所有「${source}」合并到「${target}」，重复标签会自动去重。`:'将同步更新本项目中使用该标签的所有图片。';
      el.querySelector('[type=submit]').textContent=merge?'合并标签':'重命名';
    }
    el.addEventListener('input',update);
    update();
  }
  async function submit(type,el,fd) {
    if(el.dataset.id!==projectId) throw new Error('当前项目已切换，请重新打开编辑窗口。');
    if(type==='it-manage') {
      const from=fd.get('from'), to=fd.get('to').trim();
      if(!to || separators.test(to) || to.length>24) throw new Error('请输入一个不超过 24 字的标签，避免使用分隔符。');
      if(from===to) throw new Error('请填写不同的名称。');
      await post('image.renameTag',{projectId,from,to},'已更新项目标签');
    } else {
      const {items,options}=selections.get(el);
      const batch=items.length>1;
      const changes={};
      if(fd.get('purpose')) changes.purpose=fd.get('purpose');
      const mode=fd.get('tagMode') || 'set';
      const chosen=distinct((fd.get('tags') || '').split(separators));
      const tags=[...chosen].map(([id,tag])=>options.get(id) || tag);
      if(tags.length>16 || tags.some(tag=>tag.length>24)) throw new Error('最多设置 16 个标签，每个不超过 24 字。');
      if(batch && mode==='set' && !tags.length) throw new Error('请填写替换标签，或选择「清空全部标签」。');
      const original=tagsOf(items[0]);
      const changed=batch?tags.length>0 || mode==='clear':tags.length!==original.length || original.some(tag=>!chosen.has(key(tag)));
      if(changed) Object.assign(changes,{tags,tagMode:mode==='clear'?'set':mode});
      const description=(fd.get('description') || '').trim();
      if(batch?description || fd.has('clearDescription'):description!==(items[0].note?.description || '').trim()) changes.description=description;
      if(!Object.keys(changes).length) throw new Error('请确认用途，或修改标签、描述后再保存。');
      const targets=items.map(item=>item.path?{path:item.path,hash:item.hash}:{artifactId:item.id});
      await post('image.annotate',{projectId,targets,...changes},'已保存图片信息');
    }
    if(!el.isConnected || projectId!==el.dataset.id) return;
    $('#dialog').close();
    library.edited();
    draw();
  }
  return {edit,manage,click,submit};
})();

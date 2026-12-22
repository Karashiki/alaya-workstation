const purposes=new Set(['final','draft','preview','other']);
const validHash=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const isImage=(a,projectId)=>a.projectId===projectId && a.kind==='image' &&
  !a.deleted && a.change!=='deleted' && validHash(a.hash);

export function createImageNotes({store,row,invalid}) {
  function tagName(value) {
    if (typeof value!=='string' || !value.trim() || /[\x00-\x1f\x7f,，;；、]/.test(value) ||
        [...value.trim()].length>24) throw invalid('每个图片标签需为 1 至 24 个字符，不能包含分隔符或换行');
    return value.trim();
  }
  function normalizeImageTags(tags,labels) {
    if (!Array.isArray(tags)) throw invalid('图片标签必须是数组');
    const unique=new Map();
    for (const value of tags) {
      const name=tagName(value), key=name.toLowerCase();
      if (!unique.has(key)) unique.set(key,labels?.get(key) ?? name);
      if (unique.size>16) throw invalid('每张图片最多使用 16 个标签');
    }
    return [...unique.values()];
  }
  function fields(data,labels) {
    const result={};
    if (Object.hasOwn(data,'purpose')) {
      if (!purposes.has(data.purpose)) throw invalid('图片用途无效');
      result.purpose=data.purpose;
    }
    if (Object.hasOwn(data,'tags')) result.tags=normalizeImageTags(data.tags,labels);
    if (Object.hasOwn(data,'description')) {
      if (typeof data.description!=='string' || [...data.description.trim()].length>500) {
        throw invalid('图片描述需为 500 字以内的文字');
      }
      result.description=data.description.trim();
    }
    if (!Object.keys(result).length) throw invalid('请填写要修改的图片信息');
    return result;
  }

  // Paths and snapshots are references to the same project-local content.
  function index(projectId) {
    const notes=new Map(), labels=new Map();
    function remember(note) {
      notes.set(note.hash,note);
      for (const tag of note.tags || []) {
        if (!labels.has(tag.toLowerCase())) labels.set(tag.toLowerCase(),tag);
      }
    }
    for (const note of store.rows('imageNotes')) if (note.projectId===projectId) remember(note);
    function write(hash,changes) {
      const previous=notes.get(hash), updatedAt=new Date().toISOString();
      remember(previous ? store.patch('imageNotes',previous.id,{...changes,updatedAt})
        : store.add('imageNotes',{projectId,hash,...changes,updatedAt}));
    }
    return {notes,labels,write};
  }
  const vocabulary=projectId=>[...index(projectId).labels.values()];

  function targetHash(projectId,target) {
    if (!target || typeof target!=='object' || Array.isArray(target)) throw invalid('图片目标无效');
    const keys=Object.keys(target);
    if (keys.length===1 && typeof target.artifactId==='string') {
      const a=row('artifacts',target.artifactId);
      if (!isImage(a,projectId)) throw invalid('请选择当前项目中未删除的图片');
      return a.hash;
    }
    if (keys.length===2 && typeof target.path==='string' && target.path && validHash(target.hash)) {
      let hash;
      try { hash=store.checkedImageHash(projectId,target.path,target.hash); }
      catch (error) { throw invalid(error.message,409); }
      if (hash===target.hash) return hash;
      throw invalid('工程图片已变更，请刷新后重试',409);
    }
    throw invalid('图片目标无效');
  }

  function annotate(data) {
    const {projectId,targets,tagMode='set'}=data;
    if (!Array.isArray(targets) || !targets.length || targets.length>200) {
      throw invalid('请一次选择 1 至 200 张图片');
    }
    if (!['set','add','remove'].includes(tagMode) ||
        (Object.hasOwn(data,'tagMode') && !Object.hasOwn(data,'tags'))) throw invalid('标签修改方式无效');
    const {notes,labels,write}=index(projectId);
    const edits=fields(data,labels);
    const hashes=new Set(targets.map(target=>targetHash(projectId,target)));
    for (const hash of hashes) {
      const note=notes.get(hash), manual={...note?.manual}, changes={...edits};
      for (const field of Object.keys(edits)) manual[field]=true;
      if (tagMode==='add') changes.tags=normalizeImageTags([...(note?.tags || []),...edits.tags]);
      if (tagMode==='remove') {
        const removed=new Set(edits.tags.map(tag=>tag.toLowerCase()));
        changes.tags=(note?.tags || []).filter(tag=>!removed.has(tag.toLowerCase()));
      }
      write(hash,{...changes,manual});
    }
    return {count:hashes.size};
  }

  function renameTag({projectId,from,to}) {
    const source=tagName(from).toLowerCase(), name=tagName(to);
    const {notes,labels,write}=index(projectId);
    const replacement=source===name.toLowerCase() ? name : labels.get(name.toLowerCase()) ?? name;
    let count=0;
    for (const note of notes.values()) {
      if (!note.tags?.some(tag=>tag.toLowerCase()===source && tag!==replacement)) continue;
      const tags=normalizeImageTags(note.tags.map(tag=>tag.toLowerCase()===source ? replacement : tag));
      write(note.hash,{tags,manual:{...note.manual,tags:true}});
      count++;
    }
    return {count};
  }

  function action(data) {
    if (data.action!=='image.annotate' && data.action!=='image.renameTag') return;
    row('projects',data.projectId);
    return store.tx(()=>data.action==='image.annotate' ? annotate(data) : renameTag(data));
  }

  function record(run,artifacts,notes) {
    if (!Array.isArray(notes) || !notes.length) return;
    const images=artifacts.filter(a=>isImage(a,run.projectId) && a.runId===run.id &&
      a.workerId===run.workerId && (a.change==='created' || a.change==='modified'));
    if (!images.length) return;
    const paths=new Map(images.map(a=>[a.name,a]));
    const state=index(run.projectId);
    for (const note of notes) {
      if (!note || typeof note!=='object' || Array.isArray(note)) continue;
      const image=Object.hasOwn(note,'path') ? paths.get(note.path) : images.length===1 ? images[0] : null;
      if (!image) continue;
      let edits;
      // Malformed model output must not invalidate an otherwise successful delivery.
      try { edits=fields(note,state.labels); }
      catch { continue; }
      const manual=state.notes.get(image.hash)?.manual;
      for (const field of Object.keys(edits)) if (manual?.[field]) delete edits[field];
      if (Object.keys(edits).length) state.write(image.hash,{...edits,
        workerId:run.workerId,runId:run.id,artifactId:image.id});
    }
  }
  return {action,record,vocabulary};
}

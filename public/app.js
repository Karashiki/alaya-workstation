'use strict';

const $ = selector => document.querySelector(selector);
const list = key => data[key] || [];
const indexes=new WeakMap();
function byId(key,id) {
  const rows=list(key);
  if(!indexes.has(rows)) indexes.set(rows,new Map(rows.map(row=>[row.id,row])));
  return indexes.get(rows).get(id);
}
const e = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const tabs = {home:['项目对话','PROJECT'],meetings:['协作任务','TASKS'],workers:['团队','TEAM'],tasks:['历史记录','HISTORY'],art:['美术工坊','ART STUDIO'],delivery:['交付台','DELIVERIES'],tools:['项目工具','PROJECT TOOLS']};
const statusText = {stopping:'正在停止',replaced:'已替换',paused:'已暂停',assisting:'等待协作',planning:'协调分工',working:'员工执行中',clarify:'等你回复',queued:'排队中',running:'进行中',waiting:'待确认',completed:'已完成',failed:'失败',cancelled:'已取消',interrupted:'已中断',drafting:'正在拆单',draft:'待派发',review:'待验收',pending:'待审批',approved:'已批准',rejected:'已拒绝',reviewing:'联审中',ready:'待定稿',dispatched:'已派发',idle:'空闲',waiting_approval:'待审批',done:'已完成'};
const activeRun = r => r && ['queued','running','waiting','waiting_approval'].includes(r.status);
const failedRun = r => r && !r.superseded && ['interrupted','cancelled','failed'].includes(r.status);
const runStatus = r => r.superseded ? (['running','waiting'].includes(r.status)?'stopping':'replaced') : r.status;
const fileName = a => a.name.split('/').pop() || a.name;
const providerFor = engine => engine && list('providers').find(p=>p.cli?.engine===engine || p.api?.engine===engine);
const channelFor = engine => providerFor(engine)?.api?.engine===engine?'api':'cli';
const driverFor = engine => providerFor(engine)?.[channelFor(engine)];
const engineName = engine => driverFor(engine)?.label || engine || '未设置';
const workerDriver = w => w.deepseek?.providerName ? w.deepseek.providerName+' API' : engineName(w.engine);
const canEditProject = w => ['codex','gemini'].includes(w?.engine) || !!(w?.cliWorkspace && driverFor(w.engine)?.workspace);
const driverReady = w => w?.deepseek?.configured ?? !!data.availability?.[w?.engine];
const timestampFormat=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const timeOf = value => {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? timestampFormat.format(date) : '';
};
const badge = status => `<span class="badge ${['running','completed','approved','dispatched'].includes(status)?'active':['stopping','failed','pending','waiting','review','ready'].includes(status)?'attention':''}">${e(statusText[status] || status || '待处理')}</span>`;
const button = (action,label,id='',cls='small',extra='') => `<button type="button" class="${cls}" data-action="${action}" data-id="${e(id)}" ${extra}>${e(label)}</button>`;
const empty = (title,desc='',cta='') => `<div class="empty"><h3>${e(title)}</h3>${desc?`<p>${e(desc)}</p>`:''}${cta}</div>`;
const largeEmpty = (title,desc,cta='') => `<div class="large-empty"><h2>${e(title)}</h2><p>${e(desc)}</p>${cta}</div>`;
const field = (title,control) => `<label class="field">${e(title)}${control}</label>`;
const input = (name,placeholder='',value='') => `<input name="${name}" value="${e(value)}" placeholder="${e(placeholder)}" required>`;
const textarea = (name,placeholder='',value='',rows=3) => `<textarea name="${name}" rows="${rows}" placeholder="${e(placeholder)}" required>${e(value)}</textarea>`;
const section = (title,body) => `<section class="section"><h3>${e(title)}</h3>${body}</section>`;
const panel = (title,body,extra='') => `<section class="paper"><div class="stack-head"><h2>${e(title)}</h2>${extra}</div>${body}</section>`;
const fileUrl = id => `/api/artifacts/${encodeURIComponent(id)}`;
const dataSets = ['projects','workers','tasks','runs','messages','artifacts','approvals','meetings','events'];
let data = Object.fromEntries(dataSets.map(key => [key,[]]));
// Carry over this tab's selections and unsent drafts from the previous name.
// Only retire a legacy value after its copy has been written.
for(const key of Object.keys(sessionStorage)) {
  if(!key.startsWith('sworld.')) continue;
  const target='alaya.'+key.slice('sworld.'.length);
  try {
    if(sessionStorage.getItem(target)===null) sessionStorage.setItem(target,sessionStorage.getItem(key));
    sessionStorage.removeItem(key);
  } catch { /* The original stays available if browser storage is full. */ }
}
let projectId = sessionStorage.getItem('alaya.project') || '';
let tab = Object.hasOwn(tabs,sessionStorage.getItem('alaya.tab')) ? sessionStorage.getItem('alaya.tab') : 'home';
if(tab==='tasks') tab='meetings';
let workerId = '', taskId = '', meetingId = '';
let linkedTaskId = new URL(location.href).searchParams.get('task');
let linkedMeetingId = new URL(location.href).searchParams.get('meeting');
const newRoom='new';
let ticket = 0, noticeTimer, isOnline = false, loaded=false;
let composing = false;
const drafts = new Map();
const refs = new Map();
const refPrefix='alaya.draftRefs.';
for(const key of Object.keys(sessionStorage)) {
  if(!key.startsWith(refPrefix)) continue;
  try {
    const ids=JSON.parse(sessionStorage.getItem(key));
    if(Array.isArray(ids) && ids.length<=32 && ids.every(id=>typeof id==='string')) refs.set(key.slice(refPrefix.length),ids);
  } catch { sessionStorage.removeItem(key); }
}
function saveRefs(id,ids) {
  if(ids.length) {
    sessionStorage.setItem(refPrefix+id,JSON.stringify(ids));
    refs.set(id,ids);
  } else {
    sessionStorage.removeItem(refPrefix+id);
    refs.delete(id);
  }
}
const roomOutbox = new Map();
const busyActions = new Set();
const projectRows = key => list(key).filter(item => item.projectId === projectId);
const sharedWorkspaceEnabled = (p=byId('projects',projectId)) => p?.settings?.sharedWorkspace===true;
// The current setting applies to new assignments. Past runs and snapshots keep their own destination.
const artifactPath = a => a.shared ? 'Shared/Workspace/'+a.name : a.name;
const workers = () => projectRows('workers').filter(w=>!w.dismissedAt);
const workerName = id => byId('workers',id)?.name || '未指派';
const employeeNo = w => w?.employeeNo ? `<span class="employee-no" title="工号">#${e(w.employeeNo)}</span>` : '';
const employeeLabel = w => w?.employeeNo ? w.name+'（'+w.employeeNo+'）' : w?.name || '未指派';
const selected = (key,id) => projectRows(key).find(item => item.id === id);
const sortRecent = rows => [...rows].sort((a,b)=>String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
const runFor = id => byId('runs',id);
const forTask = (key,id) => projectRows(key).filter(r=>r.taskId===id);
const getWorkerOptions = (chosen='',source=workers()) => source.map(w=>`<option value="${e(w.id)}" ${w.id===chosen?'selected':''}>${e(employeeLabel(w))} · ${e(workerDriver(w))}</option>`).join('');
function say(message,error=false) {
  clearTimeout(noticeTimer);
  $('#notice').textContent = message;
  $('#notice').classList.toggle('error',error);
  noticeTimer = setTimeout(()=>{ $('#notice').textContent=''; },error?7000:3200);
}
function modal(title,body) {
  $('#dialog-title').textContent = title;
  $('#dialog-body').innerHTML = body;
  if (!$('#dialog').open) $('#dialog').showModal();
}
function form(type,body,label,extra='') {
  return `<form class="form" data-form="${type}" ${extra}>${body}<p class="form-error" role="alert"></p><div class="form-foot">${button('modal-close','取消','','quiet')}<button class="primary" type="submit">${e(label)}</button></div></form>`;
}
// Collect only task-list items in this project, even on other tabs. Avoid
// walking chat history or counting a converted desk task a second time.
function pendingTaskKeys() {
  const keys=new Set();
  for(const m of projectRows('meetings')) {
    const needsReply=m.status==='clarify' && (m.mode!=='collaboration' || roomMonitor(m).action==='rt-reply');
    if(m.status==='review' || needsReply) keys.add(m.treeKey||m.id);
  }
  for(const t of projectRows('tasks')) {
    if(t.status==='review' && t.workflow==='direct' && !t.meetingId && !t.convertedRoomId) keys.add('desk-'+t.id);
  }
  return keys;
}
const pendingTaskDot='<span class="review-dot" role="img" aria-label="有待回复或待验收任务" title="有待回复或待验收任务"></span>';
function nav() {
  if(!projectId) { $('#nav').innerHTML=''; return; }
  const pending=pendingTaskKeys().size>0;
  $('#nav').innerHTML=Object.entries(tabs).filter(([key])=>key!=='tasks').map(([key,[name]])=>`<button data-action="tab" data-id="${key}" class="${key===tab?'current':''}" ${key===tab?'aria-current="page"':''}>${e(name)}${key==='meetings' && pending?pendingTaskDot:''}</button>`).join('');
}
function assignDefaults() {
  if(tab==='home' && !data.capabilities?.topics) tab='meetings';
  if(!list('projects').length) {
    projectId=workerId=taskId=meetingId='';
    linkedMeetingId=linkedTaskId=null;
    drafts.clear();
    refs.clear();
    roomOutbox.clear();
    attachments.clear();
    for(const key of Object.keys(sessionStorage)) if(key.startsWith('alaya.')) sessionStorage.removeItem(key);
  }
  if (linkedMeetingId===newRoom) {
    linkedMeetingId=null;
    linkedTaskId=null;
    meetingId=newRoom;
    tab='meetings';
    sessionStorage.setItem('alaya.tab',tab);
  } else if (linkedMeetingId) {
    const linked=byId('meetings',linkedMeetingId)||oldItem(linkedMeetingId);
    linkedMeetingId=null; linkedTaskId=null;
    if(linked) { projectId=linked.projectId; meetingId=linked.id; tab='meetings'; sessionStorage.setItem('alaya.tab',tab); sessionStorage.setItem('alaya.meeting.'+projectId,meetingId); }
    else say('没有找到链接中的任务。',true);
  } else if (linkedTaskId) {
    const linked=byId('tasks',linkedTaskId);
    linkedTaskId=null;
    if(linked) { projectId=linked.projectId; taskId=linked.id; tab='tasks'; sessionStorage.setItem('alaya.tab',tab); }
    else say('没有找到链接中的工单。',true);
  }
  if(tab==='tasks') {
    const t=selected('tasks',taskId), target=taskTarget(t);
    if(!t) tab='meetings';
    if(target){tab='meetings';meetingId=target;sessionStorage.setItem('alaya.meeting.'+projectId,target);sessionStorage.setItem('alaya.tab',tab)}
  }
  if (!byId('projects',projectId)) projectId=list('projects')[0]?.id || '';
  if(!sessionStorage.getItem('alaya.tab') && projectId && !byId('projects',projectId)?.mainTopicId) tab='meetings';
  if(tab==='meetings' && selected('meetings',meetingId)?.mode==='topic') {
    sessionStorage.setItem('alaya.topic.'+projectId,meetingId);
    tab='home';sessionStorage.setItem('alaya.tab',tab);
    meetingId='';
    sessionStorage.removeItem('alaya.meeting.'+projectId);
  }
  if (!selected('workers',workerId)) workerId=selected('workers',sessionStorage.getItem('alaya.worker.'+projectId))?.id || workers()[0]?.id || '';
  if (tab!=='tasks' && !selected('tasks',taskId)) taskId=selected('tasks',sessionStorage.getItem('alaya.task.'+projectId))?.id || sortRecent(projectRows('tasks'))[0]?.id || '';
  if(oldItem(meetingId)?.projectId===projectId) meetingId=oldItem(meetingId).id;
  if (meetingId!==newRoom && !selected('meetings',meetingId) && oldItem(meetingId)?.projectId!==projectId) {
    const saved=sessionStorage.getItem('alaya.meeting.'+projectId);
    const remembered=selected('meetings',saved)||oldItem(saved);
    meetingId=saved===newRoom ? newRoom : remembered?.projectId===projectId ? remembered.id : taskEntries()[0]?.id || newRoom;
  }
  if (projectId) sessionStorage.setItem('alaya.project',projectId);
  const url=new URL(location.href);
  const routes={task:projectId && tab==='tasks'?taskId:'',meeting:projectId && tab==='meetings'?meetingId:''};
  for(const [key,route] of Object.entries(routes)) {
    if(route) url.searchParams.set(key,route);
    else url.searchParams.delete(key);
  }
  if(url.href!==location.href) history.replaceState(null,'',url);
}
const isComposer = el => el?.id==='chat-text' || el?.id==='room-text';
function draw() {
  assignDefaults();
  if(projectId && tab==='meetings' && typeof taskTree==='undefined'){
    $('#workspace').innerHTML='<p class="project-alert">未加载任务树。请在当前工作结束后重启工作站并刷新页面。</p>';
    return;
  }
  if(composing && isComposer(document.activeElement)) {
    if(document.activeElement.id!=='chat-text' || !byId('workers',workerId)?.dismissedAt) return;
    rememberDraft(document.activeElement);
    composing=false;
  }
  const active = document.activeElement;
  const focused = active?.id;
  const selection = isComposer(active) ? [active.selectionStart,active.selectionEnd] : null;
  const room=tab==='meetings' && selected('meetings',meetingId);
  const threaded=room?.mode==='collaboration';
  const desk=projectId && tab==='workers' && selected('workers',workerId);
  const oldStream = threaded || desk?null:$('.messages');
  const streamId = oldStream?.dataset.worker;
  const oldTop = oldStream?.scrollTop || 0;
  const follow = !oldStream || oldStream.scrollHeight-oldStream.clientHeight-oldTop<65;
  const openDetails = [...document.querySelectorAll('main details[open][data-key]')].map(el=>el.dataset.key);
  const previousProject = $('#project').innerHTML;
  const options = list('projects').map(p=>`<option value="${e(p.id)}">${e(p.name)}</option>`).join('') || '<option value="">暂无项目</option>';
  if (previousProject!==options) $('#project').innerHTML=options;
  $('#project').value=projectId;
  $('#project').disabled=!projectId;
  const projectFolder=$('#project-folder');
  projectFolder.hidden=!projectId;
  projectTools.sync(tab==='tools'?projectId:'');
  $('#project-settings').hidden=!projectId;
  projectFolder.title=byId('projects',projectId)?.workspace || '打开项目文件夹';
  syncUI.header();
  nav();
  const [label,english] = projectId ? tabs[tab] : ['工作项目','PROJECTS'];
  const newMeeting=button('meeting-new','＋ 新建任务','','primary');
  const topActions = projectId ? ({workers:button('worker-new','＋ 添加员工')+newMeeting,tasks:newMeeting,meetings:meetingId!==newRoom?newMeeting:'',art:'',delivery:'',tools:''})[tab] : '';
  if(!projectId || !['art','delivery'].includes(tab)) library.reset();
  const reason=byId('projects',projectId)?.blockedReason;
  const pending=projectId && peopleUI.pending();
  const alert=reason?'<div class="project-alert" role="alert">'+e(reason)+'。单人任务可用其他已就绪的员工。 '+button('project-settings','项目设置')+'</div>':'';
  const heading=`<header class="topline"><div><div class="eyebrow">${e(english)}</div><h1>${e(label)}</h1></div><div class="actions">${pending?button('project-rules','待审规范 · '+pending):''}${syncUI.readOnly()?'':topActions}</div></header>${alert}`;
  if(!threaded) roomThread.reset();
  if(!desk) conversations.reset();
  if(projectId && tab==='home') topicUI.render();
  else if(threaded) roomThread.render(room,heading);
  else if(desk) conversations.render(desk,heading);
  else {
    const body = !projectId ? topicUI.welcome() : ({workers:workersView,tasks:taskHistoryView,meetings:meetingsView,art:library.view,delivery:library.view,tools:projectTools.view})[tab]();
    $('#workspace').innerHTML=(projectId?heading:'')+body;
  }
  $('#workspace').setAttribute('aria-busy','false');
  const stream = $('.messages');
  document.querySelectorAll('main details[data-key]').forEach(el=>{if(openDetails.includes(el.dataset.key)) el.open=true;});
  if (stream && !threaded && !desk) stream.scrollTop=follow || stream.dataset.worker!==streamId ? stream.scrollHeight : oldTop;
  const nextComposer=selection && document.getElementById(focused);
  if (nextComposer && nextComposer!==active && !nextComposer.disabled) {
    nextComposer.focus({preventScroll:true});
    nextComposer.setSelectionRange(...selection);
  }
  conversations.sync();
}
let stateTag='',collectionsTag='', forcedRefreshes=0;
async function refresh(force=false) {
  // A background poll must not supersede the state load that lets a newly
  // opened meeting resolve its first message and attachment IDs.
  if(!force && forcedRefreshes) return;
  if(force) forcedRefreshes++;
  const seq = ++ticket;
  try {
    const headers={'X-Alaya-View':'desktop'};
    if(collectionsTag) headers['X-Alaya-Collections']=collectionsTag;
    if(stateTag && !force && isOnline) headers['If-None-Match']=stateTag;
    const res = await fetch('/api/state',{cache:'no-store',headers});
    if(res.status===304) return;
    if(!res.ok) throw new Error(`HTTP ${res.status}`);
    const next = await res.json();
    if(seq!==ticket) return;
    if(!Array.isArray(next.projects)) throw new Error('项目数据不可用');
    for(const key of next.reused || []) {
      if(!collectionsTag || !['artifacts','messages','meetings','imageNotes'].includes(key) || !Array.isArray(data[key])) {
        collectionsTag=stateTag='';
        throw new Error('正在重新同步项目数据');
      }
      next[key]=data[key];
    }
    if(next.reuseCatalog) {
      if(!data.modelCatalog || !data.providers) {
        collectionsTag=stateTag='';
        throw new Error('正在重新获取模型列表');
      }
      next.modelCatalog=data.modelCatalog;
      next.providers=data.providers;
      delete next.reuseCatalog;
    }
    delete next.reused;
    collectionsTag=res.headers.get('X-Alaya-Collections') || '';
    stateTag=res.headers.get('ETag') || '';
    data=next;
    isOnline=true;
    draw();
    loaded=true;
    $('#connection').textContent='本地已连接';
    $('#indicator').classList.add('online');
  } catch(err) {
    if(seq!==ticket) return;
    isOnline=false;
    roomThread.offline();
    $('#connection').textContent='连接中断';
    $('#indicator').classList.remove('online');
    if(!loaded) $('#workspace').innerHTML=largeEmpty('暂时无法连接工作站',err.message,button('refresh','重新连接'));
  } finally {
    if(force) forcedRefreshes--;
  }
}
async function requestAction(action,fields={}) {
  const response=await fetch('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...fields})});
  const result=await response.json().catch(()=>({}));
  if(!response.ok) {
    const error=new Error(result.error || `操作失败 (${response.status})`);
    if(result.code) error.code=result.code;
    throw error;
  }
  return result;
}
async function post(action,fields={},message='') {
  const result=await requestAction(action,{...fields,requestId:crypto.randomUUID()});
  if(message) say(message);
  await refresh(true);
  return result;
}
async function pickProjectFolder(el) {
  const form=el.form, input=form.elements.baseDir, submit=form.querySelector('[type=submit]');
  if(submit.disabled) return;
  const error=form.querySelector('.form-error');
  error.textContent='';
  el.disabled=submit.disabled=input.disabled=true;
  el.textContent='选择中…';
  try {
    const result=await requestAction('folder.pick');
    if(result.path) input.value=result.path;
  } catch(err) {
    error.textContent=err.message;
  } finally {
    el.disabled=submit.disabled=input.disabled=false;
    el.textContent='选择文件夹';
  }
}
async function openFolder(workerId) {
  const target=workerId ? selected('workers',workerId) : byId('projects',projectId);
  try {
    await requestAction('folder.open',{projectId,workerId});
  } catch(err) {
    if(!target?.workspace || $('#dialog').open) throw err;
    modal('无法打开文件夹',`<div class="form"><p class="form-error" role="alert">${e(err.message)}</p>
      ${field('文件夹路径',`<input readonly value="${e(target.workspace)}">`)}
      <div class="form-foot">${button('modal-close','关闭')}</div></div>`);
    $('#dialog input').select();
  }
}
const failureLabels={
  permission:'工具权限受限',auth:'登录或认证失败',network:'连接异常',quota:'额度或频率受限',
  stalled:'执行停滞',loop:'重复执行',timeout:'执行超时',model:'模型不可用',empty:'缺少最终答复',protocol:'回复格式异常',
  'codex-runtime':'Codex 运行环境不可用',
  unavailable:'驱动不可用',execution:'执行失败',unconfirmed:'结果待核查',recovery:'文件恢复异常'
};
function runFeedback(run,visibleText='') {
  if(!data.capabilities?.runtimePolicy || !failedRun(run) || !run.failureKind || run.retriedBy) return '';
  const label=failureLabels[run.failureKind] || '执行异常';
  const reason=run.error && !visibleText.includes(run.error)?`<p>${e(run.error)}</p>`:'';
  const advice=run.suggestion && !visibleText.includes(run.suggestion)?`<p>${e(run.suggestion)}</p>`:'';
  return `<div class="run-feedback"><strong>${e(label)}</strong>${reason}${advice}</div>`;
}
function runActivity(run) {
  if(!data.capabilities?.runtimePolicy || !run || !['running','waiting'].includes(runStatus(run)) ||
    !run.monitorState && !run.timeoutMinutes) return '';
  const states={working:'运行正常',long:'长耗时操作',approval:'等待审批',loop:'疑似循环',idle:'疑似停滞',stopping:'正在停止'};
  const state=run.monitorState || 'working';
  const idle=run.idleSince || state==='loop' || state==='stopping';
  const stamp=timeOf(run.lastProgressAt || run.lastActivityAt || run.startedAt);
  const limit=run.timeoutMinutes?'上限 '+run.timeoutMinutes+' 分钟':'不设总时限';
  const duration=run.elapsedMinutes>0?'已执行 '+run.elapsedMinutes+' 分钟':'执行不足 1 分钟';
  return `<small class="run-activity${idle?' idle':''}"><strong>${e(states[state] || states.working)}</strong> · ${e(run.monitorDetail || '正在处理任务')}
    <br>${e(duration)} · ${run.smartMonitor?'智能监控':'固定时限'} · ${e(limit)}
    <br>最近进展 ${e(stamp)}${run.changedFiles?' · 检测到 '+e(run.changedFiles)+' 个文件变化':''}</small>`;
}
function progressLinks(run) {
  const links=[],seen=new Set();
  for(let r=run;r && !seen.has(r.id);r=byId('runs',r.retryOf)) {
    seen.add(r.id);
    if(r.progressCount) links.push(`<a class="link-button small" download href="/api/projects/${e(r.projectId)}/progress/${e(r.id)}.zip">下载阶段成果 · ${e(timeOf(r.createdAt))} · ${e(r.progressCount)} 个文件</a>`);
    if(!r.retryOf) break;
  }
  return links.length?'<div class="actions">'+links.join('')+'</div>':'';
}
function runTimingDetails(run) {
  const t=run.timings;
  const files=progressLinks(run);
  if(!t || !Number.isFinite(t.totalMs)) return files;
  const duration=ms=>ms<1000?ms+' 毫秒':(ms/1000).toFixed(2)+' 秒';
  const line=(label,ms)=>Number.isFinite(ms)?label+' '+duration(ms):'';
  const parts=values=>values.filter(Boolean).join(' · ');
  const rows=[parts([line('排队',t.queueMs),line('准备附件',t.inputsMs),line('开工快照',t.beforeMs)])];
  if(run.previousSessionMB) rows.push('历史约 '+run.previousSessionMB+' MB，已切换新会话接续工作');
  if(run.referenceStats) rows.push('参考图随附 '+run.referenceStats.attached+' 张，按路径复用或按需查看 '+run.referenceStats.skipped+' 张');
  if(t.snapshot?.files) rows.push('检查 '+t.snapshot.files+' 个文件，新增快照对象 '+t.snapshot.written+' 个');
  for(const [i,c] of (t.turns || []).entries()) {
    rows.push(parts([t.turns.length>1?'第 '+(i+1)+' 轮':'',c.warm?'复用连接':'新建连接',line('CLI 就绪',c.readyMs)]));
    const session={new:'新建会话',resume:'续接原会话',fork:'从原会话创建分支',rebuild:'原会话不可用，已重建'};
    rows.push(parts([session[c.sessionMode],line('等待旧连接释放',c.releaseWaitMs),
      c.writerConflicts?'写入占用 '+c.writerConflicts+' 次':'',c.compacted?'检测到上下文压缩':'']));
    rows.push(parts([line('初始化',c.initMs),line('启动自检',c.checkMs),line('配置与会话',c.threadMs)]));
    rows.push(parts([line('首个 Token',c.firstTokenMs),line('首次工具调用',c.firstToolMs),line('首段文字',c.firstTextMs)]));
    rows.push(parts([line('模型回合',c.turnMs),c.toolCount?line('工具累计（'+c.toolCount+' 次）',c.toolMs):'',c.promptChars?'发送 '+c.promptChars+' 字符':'']));
  }
  rows.push(parts([line('交付快照',t.collectMs),line('回滚',t.rollbackMs)]));
  return files+'<details class="run-timings" data-key="time-'+e(run.id)+'"><summary>分段耗时 · 执行 '+duration(t.totalMs)+'</summary>'+
    rows.filter(Boolean).map(text=>'<small>'+e(text)+'</small>').join('')+
    (t.turns?.length?'<small>首次响应从提交回合起算。模型回合包含工具等待，并行工具耗时可能重叠。</small>':'')+'</details>';
}
function runDetails(run) {
  const events=list('events').filter(x=>x.runId===run.id);
  const status=runStatus(run);
  const path=run.shared?'Shared/Workspace':'';
  return `<details data-key="run-${e(run.id)}"><summary>${e(statusText[status]||status)} · 执行记录 (${events.length})${path?' · '+path:''}</summary>${runTimingDetails(run)}<pre>${e(events.map(v=>`${timeOf(v.createdAt)} ${v.text || ''}`).join('\n') || '暂无执行记录。')}${run.error?'\n'+e(run.error):''}</pre>${failedRun(run) && !run.retriedBy && !byId('workers',run.workerId)?.dismissedAt?button('run-retry','重试此步骤',run.id):''}</details>`;
}
function liveBubble(r) {
  return r?.partialText && ['running','waiting'].includes(r.status) ? `<article class="message"><div class="message-head"><strong>${e(workerName(r.workerId))}</strong>${badge(runStatus(r))}</div><p class="copy">${e(r.partialText)}</p></article>` : '';
}
function approvalCard(a) {
  let title='操作审批',accept='批准本次操作';
  if(a.kind==='support') { title='协作申请'; accept='同意协作'; }
  if(a.kind==='art') { title='美术申请'; accept='批准并发往美术工坊'; }
  if(a.kind==='computer-use') {
    title='电脑操作授权';
    const run=byId('runs',a.runId);
    accept=run?.taskId&&!run.topicRun?'允许本任务操作电脑':'允许本轮操作电脑';
  }
  return `<div class="approval"><div class="line"><strong>${title}</strong>${badge(a.status)}</div><p class="copy">${e(a.description)}</p>${a.status==='pending'?`<div class="actions">${button('approve',accept,a.id,'small primary')}${button('reject','拒绝',a.id)}</div>`:''}</div>`;
}
function modelChoices(engine) {
  return data.modelCatalog?.[engine] || [];
}
function choiceOptions(choices,value) {
  return choices.map(item=>`<option value="${e(item.id)}" ${item.id===value?'selected':''}>${e(item.label)}</option>`).join('');
}
const probeHint='仅查询可用模型，不保存设置。';
function apiFields(engine,settings) {
  const driver=driverFor(engine);
  const defaults=engine==='deepseek'?data.deepseekDefaults:driver;
  const {baseUrl='',timeoutSeconds=600,maxTokens,hasKey,providerName}=settings || defaults;
  const hint=hasKey?'已保存员工密钥，留空保持不变':driver.keyOptional || engine==='custom-api'?'本地服务未启用验证时可留空':
    data.availability[engine] && baseUrl===defaults.baseUrl?'留空使用工作站密钥':'请输入 API Key';
  return `<fieldset class="api-fields">
    <legend>${e(engineName(engine))} 连接</legend>
    ${engine==='custom-api'?field('供应商名称（选填）',`<input name="providerName" value="${e(providerName)}" maxlength="60" placeholder="例如，团队模型服务">`)+
      '<small>适用于兼容 OpenAI Chat Completions 的服务。基础地址可包含版本路径，例如 /v1。</small>':''}
    ${field('API 基础地址',`<input type="url" name="baseUrl" value="${e(baseUrl)}" placeholder="${e(defaults.baseUrl || 'https://example.com/v1')}" spellcheck="false" required>`)}
    ${field('API Key',`<input type="password" name="apiKey" placeholder="${e(hint)}" data-initial-hint="${e(hint)}" maxlength="2048" autocomplete="new-password" spellcheck="false">`)}
    ${hasKey?'<label class="choice"><input type="checkbox" name="clearKey">清除该员工保存的密钥</label>':''}
    <div class="model-row">
      ${field('请求超时（秒）',`<input name="timeoutSeconds" type="number" min="1" max="3600" value="${e(timeoutSeconds)}" required>`)}
      ${field('最大输出 Token 数',`<input name="maxTokens" type="number" min="1" max="393216" value="${e(maxTokens)}" placeholder="使用模型默认值">`)}
    </div>
    <div class="probe">${button('deepseek-test','测试连接',engine)}<output role="status" aria-live="polite">${probeHint}</output></div>
    <small>API 员工仅处理文字，正式任务的交付由工作站代存。</small>
  </fieldset>`;
}
const timeBudgets=[
  {id:'auto',label:'智能监控'},
  {id:'fixed',label:'固定时限'},
  {id:'standard',label:'固定 30 分钟'},
  {id:'long',label:'固定 60 分钟'}
];
function monitorFields(settings) {
  const mode=settings.timeBudget==='smart-limit'?'auto':settings.timeBudget || 'auto';
  const unlimited=settings.timeBudget!=='smart-limit';
  const custom=mode==='fixed' || mode==='auto' && !unlimited;
  return `<div class="monitor-fields">
    ${field('执行监控策略',`<select name="timeBudget">${choiceOptions(timeBudgets,mode)}</select>`)}
    <label class="choice" data-unlimited ${mode==='auto'?'':'hidden'}><input type="checkbox" name="unlimitedTime" ${unlimited?'checked':''}>不设最长执行时间</label>
    <label class="field" data-limit ${custom?'':'hidden'}>最长执行时间（分钟）
      <input name="limitMinutes" type="number" min="1" step="1" required value="${e(settings.limitMinutes ?? 180)}" ${custom?'':'disabled'}>
    </label>
    <small data-smart-hint ${mode==='auto'?'':'hidden'}>5 分钟无进展开始检查，连续 30 分钟无进展停止。识别出的长操作延长至 60 分钟。反复执行且结果不变会提前干预。</small>
    <small>等待人工审批时暂停计时。固定时限关闭停滞和循环判断。单次请求、构建等仍有各自的时限。</small>
  </div>`;
}
function updateMonitorFields(form) {
  const {timeBudget,unlimitedTime,limitMinutes}=form.elements;
  const smart=timeBudget.value==='auto';
  const custom=timeBudget.value==='fixed' || smart && !unlimitedTime.checked;
  form.querySelector('[data-unlimited]').hidden=!smart;
  form.querySelector('[data-smart-hint]').hidden=!smart;
  form.querySelector('[data-limit]').hidden=limitMinutes.disabled=!custom;
}
const toolProfiles=[
  {id:'standard',label:'资料与文档'},
  {id:'development',label:'开发'},
  {id:'testing',label:'测试'}
];
function executionModes() {
  const independent=data.capabilities.geminiTerminalSandbox===true;
  return [
    {id:'auto',label:'智能',hint:independent?'按需提供目录清单。仅在任务需要时提供已授权的终端命令。':'按需提供目录清单。仅在任务需要时提供已授权的沙箱命令。'},
    {id:'strict',label:independent?'固定命令':'严格隔离',hint:independent?'按需提供目录清单。始终保留该员工已获授权的终端命令。':'按需提供目录清单。始终保留已授权的终端命令，所有命令均在沙箱中运行。'},
    {id:'files',label:'纯资料',hint:'按需提供目录清单，可在授权范围内读写文件。禁用终端，保留已保存的工具权限与命令。'}
  ];
}
function executionMode(engine,value) {
  if(engine!=='gemini' || data.capabilities?.geminiExecutionModes!==true) return;
  const choices=executionModes();
  return choices.find(mode=>mode.id===value) || choices[0];
}
function supportsTerminalSandbox(engine) {
  if(engine==='codex') return data.capabilities?.codexTerminalSandbox===true;
  return engine==='gemini' && data.capabilities?.geminiTerminalSandbox===true;
}
function supportsComputerUse(engine) {
  return engine==='codex' && data.capabilities?.codexComputerUse===true;
}
function sandboxHint(engine,enabled) {
  if(engine==='codex') return enabled?'在沙箱中执行，限制工作区外的写入和网络访问。':'关闭后，Codex 可读写项目外的文件并访问网络，命令可能无需审批即可执行。请仅用于可信任务。';
  return enabled?'在沙箱中运行终端命令，限制文件和网络访问。':'已关闭终端隔离，命令可能读写项目外的文件。请仅运行可信脚本。';
}
function sandboxField(engine,enabled) {
  return `<div class="sandbox-setting">
    <label><span>终端沙箱</span>
      <span class="sandbox-state" aria-hidden="true">${enabled?'开启':'关闭'}</span>
      <input type="checkbox" role="switch" name="terminalSandbox" data-engine="${e(engine)}" aria-describedby="sandbox-hint sandbox-scope" ${enabled?'checked':''}>
    </label>
    <small id="sandbox-hint" aria-live="polite">${sandboxHint(engine,enabled)}</small>
    <small id="sandbox-scope">${engine==='codex'?'仅影响该员工的新任务。会议协调、变更判断和消息分流仍使用只读沙箱。':'仅影响该员工的新任务，命令权限不变。纯资料模式始终禁用终端。'}</small>
  </div>`;
}
function commandHint(profile) {
  const development=profile==='development';
  return `<summary>查看支持的命令</summary>
    <p>测试可用 npm test、npm run test、node --test、dotnet test 或 pytest。${development?'构建可用 npm run build 或 dotnet build。':''}</p>
    <p>Unity 命令示例</p>
    <pre>Unity -batchmode -projectPath . -runTests -testPlatform EditMode -logFile tests.log${development?'\nUnity -batchmode -quit -projectPath . -executeMethod Build.Run -logFile build.log':''}</pre>`;
}
function runtimeFields(engine,settings={}) {
  if(!data.capabilities?.runtimePolicy || !['codex','gemini'].includes(engine)) return '';
  const gemini=engine==='gemini', profile=settings.toolProfile || 'standard';
  const mode=executionMode(engine,settings.executionMode), filesOnly=mode?.id==='files';
  const commands=!filesOnly && profile!=='standard';
  return `<fieldset class="runtime-fields"><legend>执行设置</legend>
    <div class="model-row">
      ${gemini?field('工具权限',`<select name="toolProfile" ${filesOnly?'disabled':''}>${choiceOptions(toolProfiles,profile)}</select>`):''}
    </div>
    ${mode?field('执行策略',`<select name="executionMode" aria-describedby="execution-hint">${choiceOptions(executionModes(),mode.id)}</select>`)+
      `<small id="execution-hint" aria-live="polite">${e(mode.hint)}</small>`:''}
    ${supportsTerminalSandbox(engine)?sandboxField(engine,settings.terminalSandbox!==false):''}
    ${supportsComputerUse(engine)?`<div>
      <label class="choice"><input type="checkbox" name="computerUseAutoApprove" aria-describedby="computer-use-hint"${settings.computerUseAutoApprove===true?' checked':''}>自动批准电脑操作</label>
      <small id="computer-use-hint">默认由该员工在每项任务中首次操作前申请授权。勾选后，该员工可在本机直接查看应用窗口、操作键鼠，截图可能发送给模型。终端沙箱无法限制桌面操作。</small>
    </div>`:''}
    ${gemini?`<div class="runtime-commands" ${commands?'':'hidden'}>
      <label class="field">允许的命令（选填）
        <textarea name="allowedCommands" aria-describedby="command-hints" rows="3" spellcheck="false" placeholder="每行一条完整命令，最多 12 条" ${commands?'':'disabled'}>${e((settings.allowedCommands || []).join('\n'))}</textarea>
      </label>
      <small id="command-hints">仅授权可信项目脚本。每行一条完整命令，最多 12 条，按整行匹配，不支持通配符或组合命令。</small>
      <details>${commandHint(profile)}</details>
    </div><small>仅对该员工的工作站会话生效。项目文档、资源和交付目录只读。需要交互审批的操作可能被阻止。</small>`:''}
  </fieldset>`;
}
function runtimeFacts(w) {
  if(!data.capabilities?.runtimePolicy) return '';
  const budget=timeBudgets.find(t=>t.id===w.timeBudget) || timeBudgets[0];
  const profile=toolProfiles.find(t=>t.id===w.toolProfile) || toolProfiles[0];
  const mode=executionMode(w.engine,w.executionMode);
  const count=w.allowedCommands?.length;
  const limit=['fixed','smart-limit'].includes(w.timeBudget)?' · '+w.limitMinutes+' 分钟':budget.id==='auto'?' · 不设总时限':'';
  return `<dt>执行监控</dt><dd>${e(budget.label+limit)}</dd>${w.engine==='gemini'?
    `<dt>工具权限</dt><dd>${e(profile.label)}${count?' · 已指定 '+e(count)+' 条命令':''}</dd>`:''}
    ${mode?`<dt>执行策略</dt><dd>${e(mode.label)}${mode.id==='files'?' · 终端已禁用':''}</dd>`:''}
    ${supportsTerminalSandbox(w.engine)?`<dt>终端沙箱</dt><dd>${w.terminalSandbox===false?'<strong class="sandbox-off">关闭</strong>':'开启'}</dd>`:''}
    ${supportsComputerUse(w.engine)?`<dt>电脑操作</dt><dd>${w.computerUseAutoApprove===true?'自动批准':'按任务申请'}</dd>`:''}`;
}
function cliFields(engine,worker) {
  const ready=data.availability[engine];
  if(engine==='codex' || engine==='gemini') {
    const hint=engine==='gemini'?(ready?'已检测到 agy。请确保当前用户已通过 agy login 登录。':'未检测到 agy。请安装 Antigravity CLI 或设置 AGY_BIN。'):
      (ready?'使用本机 Codex CLI 的登录和配置。':'未检测到 Codex CLI。请安装或设置 CODEX_BIN。');
    return `<small>${hint}</small>`+runtimeFields(engine,worker);
  }
  const driver=driverFor(engine);
  return `<fieldset class="runtime-fields"><legend>${e(driver.label)}</legend>
    <small class="${ready?'':'driver-missing'}">${ready?'已检测到':'未检测到'} <code>${e(driver.driver)}</code>。${ready?'':'请先安装并重启工作站。'}${engine==='deepseek-cli'?'请在工作站环境中配置 DEEPSEEK_API_KEY。':'使用本机 CLI 的登录和配置。'}</small>
    ${driver.workspace?`<label class="choice"><input type="checkbox" name="cliWorkspace"${worker.cliWorkspace?' checked':''}>允许在正式任务中操作工程</label>
    <small>启用后，CLI 在任务目录内启动，可能按自身权限自动执行命令、修改文件。关闭时在临时目录内启动，工作站代存文字交付。</small>`:
      '<small>每次在临时目录中启动，工作站代存文字交付。</small>'}
    <small>临时目录无法隔离本机文件或网络。仅向可信的 CLI 派发任务。</small>
  </fieldset>`;
}
function engineOptions(provider,engine) {
  const choices=['cli','api'].filter(k=>provider[k]).map(k=>({id:provider[k].engine,label:k.toUpperCase()}));
  return choiceOptions(choices,engine);
}
function modelFields(engine,worker={}) {
  const provider=providerFor(engine);
  if(!provider) throw new Error('暂时无法读取供应商列表，请刷新工作站。');
  return `<div class="model-fields">
    <div class="model-row">
      ${field('供应商',`<select name="provider">${choiceOptions(list('providers'),provider.id)}</select>`)}
      ${field('接入方式',`<select name="engine">${engineOptions(provider,engine)}</select>`)}
    </div>
    ${worker.id && channelFor(engine)==='api'?`<p class="provider-warning" role="status" hidden>保存后将清除这名员工原有的 ${e(workerDriver(worker))} 连接设置和密钥。</p>`:''}
    <div class="driver-fields">${driverFields(engine,worker)}</div>
  </div>`;
}
const manualModel='@manual';
function driverFields(engine,worker={}) {
  const {model='',reasoningEffort=''}=worker;
  const models=modelChoices(engine);
  const editable=!['codex','gemini','deepseek'].includes(engine);
  const current=models.find(item=>item.id===model);
  const presets=models.some(item=>item.id);
  const manual=editable && (!current || !presets);
  const chosen=manual?manualModel:(current || models[0])?.id;
  const choices=editable?[...(presets?models:[]),{id:manualModel,label:'手动填写模型 ID'}]:models;
  const hint=engine==='custom-cli'?'provider/model，例如 qwen/qwen3-coder-flash':
    engine.startsWith('openrouter-')?'供应商/模型，例如 openai/gpt-6.2-sol':'请输入完整模型 ID';
  const effort=models.some(item=>item.efforts?.some(option=>option.id));
  return `<div class="model-row model-picker"${manual && !presets?' hidden':''}>
    ${field('模型',`<select name="model">${choiceOptions(choices,chosen)}</select>`)}
    ${effort?field('推理强度',`<select name="reasoningEffort">${choiceOptions((current || models[0])?.efforts || [],reasoningEffort)}</select>`):''}
  </div>
  ${editable?`<label class="field model-id"${manual?'':' hidden'}>模型 ID
    <input name="modelId" value="${e(manual?model:'')}" placeholder="${e(hint)}" required maxlength="200" spellcheck="false" autocomplete="off"${manual?'':' disabled'}>
    ${channelFor(engine)==='api'?'<small>可直接填写，也可先测试连接，再从模型菜单选择。</small>':''}
  </label>`:''}
  ${channelFor(engine)==='api'?apiFields(engine,worker.deepseek):cliFields(engine,worker)}
  ${data.capabilities?.runtimePolicy && data.capabilities.smartMonitor?monitorFields(worker):''}`;
}
function workerSettings(form,{discover=false}={}) {
  const fields=form.elements;
  const model=fields.model.value===manualModel?fields.modelId.value.trim():fields.model.value;
  if(!discover && fields.model.value===manualModel && !model) throw new Error('请填写完整的模型 ID。');
  if(/claude|anthropic/i.test(model)) throw new Error('此模型不在工作站支持范围内，请更换模型。');
  const options={engine:fields.engine.value,model,reasoningEffort:fields.reasoningEffort?.value || ''};
  if(fields.cliWorkspace) options.cliWorkspace=fields.cliWorkspace.checked;
  if(supportsComputerUse(options.engine) && fields.computerUseAutoApprove) options.computerUseAutoApprove=fields.computerUseAutoApprove.checked;
  if(data.capabilities?.runtimePolicy && fields.timeBudget) {
    options.timeBudget=fields.timeBudget.value;
    if(options.timeBudget==='auto' && !fields.unlimitedTime.checked) options.timeBudget='smart-limit';
    if(!fields.limitMinutes.disabled) {
      options.limitMinutes=fields.limitMinutes.valueAsNumber;
      if(!Number.isSafeInteger(options.limitMinutes) || options.limitMinutes<1) throw new Error('最长执行时间必须是正整数分钟');
    }
    if(data.capabilities.geminiExecutionModes===true && fields.executionMode) options.executionMode=fields.executionMode.value;
    if(supportsTerminalSandbox(fields.terminalSandbox?.dataset.engine)) options.terminalSandbox=fields.terminalSandbox.checked;
    // Omit dormant settings so saving files-only mode preserves prior grants.
    if(fields.toolProfile && !fields.toolProfile.disabled) {
      options.toolProfile=fields.toolProfile.value;
      options.allowedCommands=options.toolProfile==='standard'?[]:
        fields.allowedCommands.value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
      if(options.allowedCommands.length>12) throw new Error('最多允许指定 12 条命令。');
    }
  }
  if(fields.baseUrl) options.deepseek={
    ...(fields.providerName?{providerName:fields.providerName.value.trim()}:{}),
    baseUrl:fields.baseUrl.value.trim(),apiKey:fields.apiKey.value.trim(),clearKey:!!fields.clearKey?.checked,
    timeoutSeconds:fields.timeoutSeconds.valueAsNumber,maxTokens:fields.maxTokens.valueAsNumber || null
  };
  return options;
}
function setDiscoveredModels(form,ids) {
  const {model,modelId}=form.elements;
  if(!modelId || !Array.isArray(ids)) return 0;
  const old=model.querySelector('optgroup');
  const selected=model.value;
  old?.remove();
  const known=new Set([...model.options].map(o=>o.value));
  const group=document.createElement('optgroup');
  group.label='当前连接提供的模型';
  for(const id of ids) {
    if(typeof id!=='string' || !id || known.has(id) || /claude|anthropic/i.test(id)) continue;
    group.append(new Option(id,id));
    known.add(id);
  }
  if(group.children.length) model.add(group);
  model.closest('.model-picker').hidden=model.options.length===1;
  if(known.has(selected)) model.value=selected;
  else {
    modelId.value=selected;
    model.value=manualModel;
    modelId.disabled=modelId.closest('label').hidden=false;
  }
  return group.children.length;
}
async function probeConnection(el) {
  const form=el.form, output=el.nextElementSibling;
  for(const field of form.querySelectorAll('.api-fields input')) if(!field.reportValidity()) return;
  el.disabled=true;
  output.className='pending';
  output.textContent='正在查询模型列表…';
  try {
    const settings=workerSettings(form,{discover:true});
    const result=await requestAction('deepseek.test',{workerId:form.dataset.id,...settings});
    if(!el.isConnected || output.className!=='pending') return;
    const added=setDiscoveredModels(form,result.models);
    output.className='success';
    const selected=form.elements.model.value===manualModel?settings.model:result.model;
    output.textContent=(result.matched===false && selected?'已连接，目录未列出当前型号，请另选或核实 ID。':
      selected?'已连接，目录包含 '+selected:'连接成功。')+(added?' 模型菜单已添加 '+added+' 项。':'');
  } catch(error) {
    if(output.className!=='pending') return;
    output.className='error';
    output.textContent=error instanceof TypeError?'无法连接本地工作站，请检查服务状态。':error.message;
  } finally { el.disabled=false; }
}
function rosterMember(member,job) {
  const state=member.dismissedAt?'已离职':statusText[job?.status] || '空闲';
  return `<button class="worker ${member.id===workerId?'current':''}" data-action="worker" data-id="${e(member.id)}" aria-pressed="${member.id===workerId}"><span class="avatar ${channelFor(member.engine)==='api'?'api':''}">${e([...member.name][0])}</span><span><strong>${e(member.name)}</strong>${byId('projects',projectId)?.pmId===member.id?'<span class="pm-label">PM</span>':''}${employeeNo(member)}<small>${e(workerDriver(member))} · ${e(state)}</small></span></button>`;
}
function workersView(ctx) {
  const w=ctx?.worker;
  const current=workers(), former=projectRows('workers').filter(member=>member.dismissedAt);
  const jobs=new Map();
  for(const run of sortRecent(projectRows('runs').filter(activeRun))) {
    const job=jobs.get(run.workerId);
    if(!job || (!['running','waiting'].includes(job.status) && ['running','waiting'].includes(run.status))) jobs.set(run.workerId,run);
  }
  const roster=current.map(member=>rosterMember(member,jobs.get(member.id))).join('') || empty('暂无在岗员工');
  const archive=former.length?`<details class="former-workers" data-key="former-${e(projectId)}" ${w?.dismissedAt?'open':''}><summary>离职员工（${former.length}）</summary>${former.map(member=>rosterMember(member)).join('')}</details>`:'';
  const members=`<div class="column-head"><h2>项目员工</h2><span class="tally" aria-label="在岗人数">${current.length}</span></div><div class="scroll roster">${roster}${archive}</div>`;
  if(!w) {
    const chat=largeEmpty(former.length?'当前没有在岗员工':'创建第一个员工','为员工选择岗位、供应商和模型，然后就能从这里交办工作。',button('worker-new','添加员工','','primary'));
    return `<div class="grid"><aside class="column roster-column">${members}</aside><section class="column chat-column">${chat}</section></div>`;
  }
  const {files}=ctx;
  const api=channelFor(w.engine)==='api';
  const engineStatus=api?(driverReady(w)?'已配置连接':'待配置连接'):(driverReady(w)?'已检测到 ':'未检测到 ')+engineName(w.engine);
  const model=modelChoices(w.engine).find(option=>option.id===(w.model || ''));
  const effort=model?.efforts?.length>1 && model.efforts.find(option=>option.id===(w.reasoningEffort || ''));
  const settings=(w.dismissedAt?'':button('worker-configure','设置模型',w.id)+button('worker-profile','岗位说明书',w.id))+button('worker-memory','工作记忆',w.id);
  const workInfo=`<div class="worker-profile"><dl class="fact-list">
    <dt>工号</dt><dd>${e(w.employeeNo || '未分配')}</dd>
    <dt>供应商</dt><dd>${e(w.deepseek?.providerName || providerFor(w.engine)?.label || engineName(w.engine))}</dd>
    <dt>接入方式</dt><dd>${api?'API':'CLI'}</dd>
    <dt>驱动状态</dt><dd class="${driverReady(w)?'detected':'missing'}">${e(engineStatus)}</dd>
    <dt>模型档位</dt><dd>${e(model?.label || w.model || '默认')}</dd>
    ${effort || w.reasoningEffort?`<dt>推理强度</dt><dd>${e(effort?.label || w.reasoningEffort)}</dd>`:''}
    ${driverFor(w.engine)?.workspace && !['codex','gemini'].includes(w.engine)?`<dt>工程操作</dt><dd>${w.cliWorkspace?'正式任务可操作工程':'仅文字交付'}</dd>`:''}
    ${runtimeFacts(w)}
    <dt>员工目录</dt><dd><code>${e(w.workspace || '等待目录信息')}</code></dd>
    ${!w.dismissedAt && sharedWorkspaceEnabled()?`<dt>${canEditProject(w)?'正式任务目录':'文字交付代存目录'}</dt><dd><code>Shared/Workspace</code></dd>`:''}</dl>
    <div class="actions">${button('worker-folder','打开员工文件夹',w.id)}${settings}</div></div>`;
  const dismissal=!w.dismissedAt?section('人员管理',button('worker-dismiss','裁员',w.id,'small quiet destructive',w.dismissBlockedReason?'disabled aria-describedby="dismiss-reason"':'')+(w.dismissBlockedReason?`<p id="dismiss-reason" class="manage-note">${e(w.dismissBlockedReason)}</p>`:'')):'';
  const products=files.length?roomLists.workerProducts(w.id,files):'<small>文件交付后会出现在这里</small>';
  const info=workInfo+dismissal+section('个人产物',products);
  return {members,inspector:`<div class="column-head"><h2>员工档案</h2></div><div class="scroll">${info}</div>`};
}
function fileReference({path,id}) {
  const title=path?'复制本机文件路径':'复制此版本的本地链接';
  return button('file-reference','引用',path || id,'small',`title="${title}" ${path?'data-workspace':''}`);
}
async function copyFileReference(id,el) {
  const live=el.hasAttribute('data-workspace');
  let value;
  if(live) {
    const root=byId('projects',projectId)?.workspace;
    if(!root) throw new Error('无法获取项目目录');
    value=[root,'Shared','Workspace',...id.split('/')].join(root.includes('\\')?'\\':'/');
  } else {
    value=new URL(fileUrl(id),location.origin).href;
  }
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    window.prompt('无法自动复制，请手动复制以下引用',value);
    return;
  }
  el.textContent='已复制';
  clearTimeout(el.copyTimer);
  el.copyTimer=setTimeout(()=>{el.textContent='引用';},1600);
  say(live?'已复制文件路径':'已复制快照链接');
}
async function clickAction(action,id,el) {
  if(action==='work-undo'||action==='work-correct'||action==='work-refresh') return workUI.open(action,id,el);
  if(action.startsWith('topic-')) return topicUI.click(action,id,el);
  if(action.startsWith('tools-')) return projectTools.click(action,id);
  if(action==='reference-image') return library.previewImage(id);
  if(action==='reference-remove') {
    const owner=el.form.dataset.id;
    if(!roomOutbox.has(owner)) {
      saveRefs(owner,(refs.get(owner)||[]).filter(key=>key!==id));
      draw();
      $('#room-text')?.focus({preventScroll:true});
    }
    return;
  }
  if(action==='file-reference') return copyFileReference(id,el);
  if(action.startsWith('tree-')) return taskTree.click(action,id,el);
  if(action.startsWith('member-')) return memberAction(action,id,el);
  if(action.startsWith('update-')) return updatesUI.click(action,id);
  if(action.startsWith('sync-')) return syncUI.click(action,id,el);
  if(action.startsWith('rt-')) return roomThread.click(action,id,el);
  if(action.startsWith('rl-')) return roomLists.click(action,id,el);
  if(action.startsWith('it-')) return imageTags.click(action,id,el);
  if(action.startsWith('lib-')) return library.click(action,id);
  if(action.startsWith('attachment-')) return attachments.click(action,id,el.form);
  if(action.startsWith('cv-')) return conversations.click(action,id,el);
  if(await peopleUI.click(action,id,el)) return;
  if(actionDialog(action,id,el)) return;
  switch(action) {
    case 'tab': tab=id; sessionStorage.setItem('alaya.tab',tab); draw(); break;
    case 'worker': workerId=id;sessionStorage.setItem('alaya.worker.'+projectId,id);draw();break;
    case 'start-writing':$('#chat-text')?.focus();break;
    case 'worker-open': tab='workers';workerId=id;sessionStorage.setItem('alaya.tab',tab);sessionStorage.setItem('alaya.worker.'+projectId,id);draw();break;
    case 'task-open': tab='tasks'; taskId=id;sessionStorage.setItem('alaya.task.'+projectId,id);sessionStorage.setItem('alaya.tab',tab);draw();break;
    case 'meeting-new':
    case 'meeting-open':
      tab='meetings';meetingId=action==='meeting-new'?newRoom:id;
      sessionStorage.setItem('alaya.tab',tab);sessionStorage.setItem('alaya.meeting.'+projectId,meetingId);
      draw();if(action==='meeting-new') $('#room-text')?.focus();break;
    case 'room-progress': {
      await post('meeting.say',{meetingId:id,text:'进度如何？'});
      if(tab==='meetings' && meetingId===id) roomThread.latest();
      break;
    }
    case 'room-reassess':await post('meeting.reassess',{meetingId:id,revision:Number(el.dataset.revision)},'已重新提交待处理的要求');break;
    case 'room-resume-coordination':await post('meeting.resumeCoordination',{meetingId:id,revision:Number(el.dataset.revision)},'已恢复协调，沿用此前成果');break;
    case 'delivery-history':showDeliveries(id);break;
    case 'room-accept':await post('meeting.accept',{meetingId:id,revision:Number(el.dataset.revision)},'任务交付已验收');break;
    case 'room-usage':await showMeetingUsage(id);break;
    case 'workspace-download':await downloadWorkspace(id,el);break;
    case 'modal-close':$('#dialog').close();break;
    case 'folder-pick':await pickProjectFolder(el);break;
    case 'project-folder':await openFolder();break;
    case 'worker-folder':await openFolder(id);break;
    case 'deepseek-test':await probeConnection(el);break;
    case 'refresh':await refresh(true);break;
    case 'run-cancel':await post('run.cancel',{runId:id},'已申请停止运行');break;
    case 'run-retry':await post('run.retry',{runId:id},'已重新提交此步骤');break;
    case 'task-complete':await post('task.complete',{taskId:id},'工单已验收');break;
    case 'comic-accept':await post('task.complete',{taskId:id,imageId:el.dataset.image},'这版漫画已验收');break;
    case 'approve':
    case 'reject':await post('approval.resolve',{approvalId:id,approved:action==='approve'},action==='approve'?'已批准':'已拒绝');break;
  }
}
document.addEventListener('click',async ev=>{
  const el=ev.target.closest('button[data-action]');
  if(!el || el.disabled) return;
  const {action,id=''}=el.dataset, key=`click:${action}:${id}`;
  if(busyActions.has(key)) return;
  busyActions.add(key);
  try{await clickAction(action,id,el);}catch(err){say(err.message,true);}finally{busyActions.delete(key);}
});
document.addEventListener('submit',async ev=>{
  const el=ev.target.closest('form[data-form]');
  if(!el) return;
  ev.preventDefault();
  const key=`form:${el.dataset.form}:${el.dataset.id||projectId}`;
  if(busyActions.has(key)) return;
  busyActions.add(key);
  const submit=el.querySelector('[type="submit"]');
  if(submit) submit.disabled=true;
  const error=el.querySelector('.form-error');
  if(error) error.textContent='';
  try{await submitForm(el);}catch(err){
    if(el.isConnected && el.querySelector('.form-error')) el.querySelector('.form-error').textContent=err.message;
    else say(err.message,true);
  }finally{
    busyActions.delete(key);
    if(submit) submit.disabled=false;
    const current=$('form.cv-composer');
    if(current && current.dataset.form===el.dataset.form && current.dataset.id===el.dataset.id) current.querySelector('button[type="submit"]').disabled=current.querySelector('textarea').disabled;
  }
});
function rememberDraft(el) {
  if(el.id==='chat-text') drafts.set(workerId,el.value);
  if(el.id==='room-text') {
    if(el.value) sessionStorage.setItem(el.dataset.draft,el.value);
    else sessionStorage.removeItem(el.dataset.draft);
  }
}
document.addEventListener('input',ev=>rememberDraft(ev.target));
document.addEventListener('compositionstart',ev=>{if(isComposer(ev.target))composing=true;});
document.addEventListener('compositionend',ev=>{
  if(isComposer(ev.target)){composing=false;rememberDraft(ev.target);requestAnimationFrame(()=>{if(!composing)draw();});}
});
document.addEventListener('keydown',ev=>{
  if(isComposer(ev.target) && ev.key==='Enter' && (ev.ctrlKey||ev.metaKey) && !ev.isComposing) {
    ev.preventDefault();
    const el=ev.target.closest('form');
    if(!el.querySelector('button[type="submit"]').disabled) el.requestSubmit();
  }
});
$('#project').addEventListener('change',ev=>{
  projectId=ev.target.value; workerId='';taskId='';meetingId='';draw();
});
$('#dialog').addEventListener('close',()=>{
  if(!$('#dialog').open) $('#dialog-body').replaceChildren();
});
$('#dialog').addEventListener('input',ev=>{
  const modelFields=ev.target.closest('.model-fields');
  if(!modelFields) return;
  ev.target.form.querySelector('.form-error').textContent='';
  const output=modelFields.querySelector('.probe output');
  if(output) {
    output.className='';
    output.textContent=probeHint;
    const {name,form}=ev.target;
    const {apiKey,baseUrl}=form.elements;
    if(['baseUrl','apiKey','clearKey'].includes(name)) {
      // Never reuse a discovered catalog or a freshly pasted key on a different host.
      if(name==='baseUrl') {
        apiKey.value='';
        apiKey.placeholder=baseUrl.value===baseUrl.defaultValue?apiKey.dataset.initialHint:'更换地址后按需重新填写密钥';
      }
      if(form.querySelector('.model-picker optgroup')) setDiscoveredModels(form,[]);
    }
  }
});
$('#dialog').addEventListener('change',ev=>{
  const field=ev.target, form=field.form;
  if(!['worker','worker-configure','project'].includes(form?.dataset.form)) return;
  if(field.name==='provider' || field.name==='engine') {
    const engine=form.elements.engine;
    const w=byId('workers',form.dataset.id);
    if(field.name==='provider') {
      const provider=byId('providers',field.value);
      const preferred=providerFor(w?.engine)?.id===provider.id?w.engine:provider[channelFor(engine.value)]?.engine;
      engine.innerHTML=engineOptions(provider,preferred);
    }
    const warning=form.querySelector('.provider-warning');
    if(warning) warning.hidden=w?.engine===engine.value;
    form.querySelector('.driver-fields').innerHTML=driverFields(engine.value,w?.engine===engine.value?w:undefined);
    form.querySelector('.form-error').textContent='';
  } else if(field.name==='timeBudget' || field.name==='unlimitedTime') {
    updateMonitorFields(form);
  } else if(field.name==='terminalSandbox') {
    form.querySelector('.sandbox-state').textContent=field.checked?'开启':'关闭';
    form.querySelector('#sandbox-hint').textContent=sandboxHint(field.dataset.engine,field.checked);
  } else if(field.name==='toolProfile' || field.name==='executionMode') {
    const profile=form.elements.toolProfile;
    if(field.name==='executionMode') {
      const mode=executionMode('gemini',field.value);
      if(!mode) return;
      form.querySelector('#execution-hint').textContent=mode.hint;
      profile.disabled=mode.id==='files';
    }
    const commands=form.querySelector('.runtime-commands');
    commands.hidden=profile.disabled || profile.value==='standard';
    form.elements.allowedCommands.disabled=commands.hidden;
    commands.querySelector('details').innerHTML=commandHint(profile.value);
    form.querySelector('.form-error').textContent='';
  } else if(field.name==='clearKey') {
    form.elements.apiKey.value='';
    form.elements.apiKey.disabled=field.checked;
  } else if(field.name==='model') {
    const {modelId,reasoningEffort:effort,engine:{value:engine}}=form.elements;
    if(modelId) modelId.disabled=modelId.closest('label').hidden=field.value!==manualModel;
    const choices=modelChoices(engine).find(model=>model.id===field.value)?.efforts || [];
    if(effort) effort.innerHTML=choiceOptions(choices,effort.value);
  }
});
$('#dialog').addEventListener('click',ev=>{
  if(ev.target!==$('#dialog')) return;
  const r=$('#dialog').getBoundingClientRect();
  if(ev.clientX<r.left || ev.clientX>r.right || ev.clientY<r.top || ev.clientY>r.bottom) $('#dialog').close();
});
async function poll() {
  await refresh();
  window.setTimeout(poll,document.hidden?5000:1400);
}

function actionDialog(action,id,el) {
  switch(action) {
    case 'room-transfer':roomTransferDialog(id);return true;
    case 'comic-revise': {
      const comic=byId('tasks',id)?.comic;
      const needsChanges=comic?.phase==='needs_changes';
      modal(needsChanges?'继续修改画稿':'提出修改',form('comic-revise',
        field('修改要求',textarea('feedback','例如：末格请让男主再低一点头，两人的视线要相交。',needsChanges?(comic.feedback || comic.reviewNote || ''):'',4)),
        '修改并重新审稿',`data-id="${e(id)}" data-image="${e(el.dataset.image)}"`));
      return true;
    }
    case 'worker-configure': {
      const w=byId('workers',id);
      if(!w || w.dismissedAt) throw new Error('仅可为在岗员工设置模型。');
      modal('设置员工模型',form('worker-configure',`<p><strong>${e(employeeLabel(w))}</strong> · 当前使用 ${e(workerDriver(w))}</p>`+modelFields(w.engine,w)+
        '<small>模型设置从下一次派发起生效。切换供应商或接入方式时，未提交的密钥将清空。</small>','保存设置',`data-id="${e(id)}"`));
      return true;
    }
    case 'art-propose':
      modal('提交美术申请',form('propose',field('画面描述',textarea('prompt','描述用途与画面要求。批准后由 Codex 美术工位出图。','',4)),'提交申请',`data-id="${e(id)}"`)); return true;
    case 'file': openFile(byId('artifacts',id)); return true;
    case 'file-import':
      modal('导入本地文件',form('import',field('选择文件','<input type="file" name="file" required><small>每个文件最大 12 MiB。</small>'),'导入项目')); return true;
    case 'file-adopt': {
      const a=byId('artifacts',id);
      if(!a) return true;
      const hint=sharedWorkspaceEnabled()?'<small>交接后的成果会保存到 <code>Shared/Workspace</code>，纯文字员工的交付由工作站代存。</small>':'';
      modal('采纳与交接',form('adopt',`<p class="copy">${e(artifactPath(a))}</p>`+field('交接给',`<select name="workerId"><option value="">仅采纳到项目</option>${getWorkerOptions()}</select>`)+hint,'确认',`data-id="${e(id)}"`)); return true;
    }
    case 'file-restore': {
      const a=byId('artifacts',id);
      const target=a.shared?'共享工程 Shared/Workspace':employeeLabel(byId('workers',a.workerId))+' 的个人工位';
      modal('恢复文件版本',form('restore',`<p>将「${e(a.name)}」写回${e(target)}，替换该位置的当前文件。</p>`,'恢复版本',`data-id="${e(id)}"`)); return true;
    }
    case 'reference': referenceDialog(id); return true;
    default: return false;
  }
}
const referenceLimitMessage='每条消息最多可附 32 个文件，含本地附件。';
function canReferenceFile(a,worker) {
  return a && a.projectId===worker.projectId && !a.deleted &&
    (worker.taskScope || canEditProject(worker) || (['text','html'].includes(a.kind) && a.size<=64000));
}
function referenceScope(id) {
  if(id===projectId || selected('meetings',id)) return {projectId,taskScope:true};
  return selected('workers',id);
}
function draftFile(key) {
  if(key.startsWith('workspace:')) return {id:key,name:key.slice('workspace:'.length),shared:true,projectId,live:true};
  return byId('artifacts',key);
}
function referenceThumb(file) {
  if(!file || !(file.live?/\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(file.name):file.kind==='image')) return '';
  const src=file.live?library.workspaceUrl(file.name):fileUrl(file.id);
  return `<img class="ref-thumb" src="${e(src)}" loading="lazy" decoding="async" alt="">`;
}
function referenceChip(key) {
  const file=draftFile(key), name=file?.name || '引用文件已不可用';
  const thumb=referenceThumb(file);
  const label=thumb?`<button type="button" class="small quiet ref-preview" data-action="${file.live?'reference-image':'file'}" data-id="${e(file.live?name:key)}" title="${e(artifactPath(file))}" aria-label="预览 ${e(name)}">${thumb}<span>${e(fileName(file))}</span></button>`:
    file?.live?`<span title="发送时读取工作区文件">${e(name)}</span>`:button('file',name,key,'small quiet');
  return `<span class="task-ref">${label}${button('reference-remove','×',key,'small quiet',`aria-label="移除引用 ${e(name)}"`)}</span>`;
}
function pasteReference(ev) {
  const text=ev.clipboardData.getData('text/plain').trim();
  if(!text || /[\r\n]/.test(text)) return;
  const root=byId('projects',projectId)?.workspace;
  const prefix=root?.replaceAll('\\','/')+'/Shared/Workspace/';
  const path=text.replaceAll('\\','/');
  let key;
  if(root && path.startsWith(prefix)) {
    const relative=path.slice(prefix.length);
    if(relative.split('/').some(part=>!part || part==='.' || part==='..')) return;
    key='workspace:'+relative;
  } else {
    const base=new URL(fileUrl(''),location.origin).href;
    if(!text.startsWith(base) || !/^[\w-]+$/.test(text.slice(base.length))) return;
    key=text.slice(base.length);
  }
  ev.preventDefault();
  const {id}=ev.target.form.dataset;
  if(roomOutbox.has(id)) return say('请等当前消息发送完成后再引用文件。');
  const scope=referenceScope(id);
  if(!scope || !canReferenceFile(draftFile(key),scope)) return say('该文件不可用或不属于当前项目。',true);
  const current=refs.get(id)||[];
  if(current.includes(key)) return say('已引用该文件');
  if(current.length+attachments.get(id).length>=32) return say(referenceLimitMessage,true);
  saveRefs(id,[...current,key]);
  draw();
}
function referenceDialog(id) {
  const worker=referenceScope(id);
  if(!worker || worker.dismissedAt) throw new Error('该工位已不可用。');
  const pageSize=30;
  const normalize=value=>value.replaceAll('\\','/').toLowerCase();
  const live=(refs.get(id)||[]).filter(key=>key.startsWith('workspace:')).map(draftFile);
  const all=[...live,...sortRecent(list('artifacts').filter(a=>canReferenceFile(a,worker)))]
    .map(file=>({file,path:normalize(artifactPath(file))}));
  const chosen=new Set((refs.get(id)||[]).filter(key=>canReferenceFile(draftFile(key),worker)));
  const local=attachments.get(id).length;
  modal('引用项目文件',form('refs',`
    <input type="search" id="refs-search" placeholder="搜索文件名或路径" aria-label="搜索文件名或路径" autocomplete="off">
    <div class="line"><small id="refs-count" role="status"></small><div class="actions">
      <button type="button" class="small" id="refs-prev">上一页</button>
      <button type="button" class="small" id="refs-next">下一页</button>
    </div></div>
    <div id="refs-list" class="cv-choices" role="group" aria-label="可引用的文件"></div>
    <div class="line"><label class="choice"><input type="checkbox" id="refs-only">只看已选</label>
      <small id="refs-selected" role="status"></small>
    </div>`,'使用所选文件',`data-id="${e(id)}"`));
  const picker=$('#dialog form[data-form=refs]');
  // Keep edits on this dialog until confirmation, including off-page choices.
  picker.referenceIds=chosen;
  const search=$('#refs-search'), only=$('#refs-only'), rows=$('#refs-list');
  const prev=$('#refs-prev'), next=$('#refs-next'), error=picker.querySelector('.form-error');
  let matches=all, page=1;
  function count() {
    $('#refs-selected').textContent='已选 '+chosen.size+' 个'+(local?'，本地附件 '+local+' 个':'')+' · 上限 32 个';
  }
  function show(n) {
    const pages=Math.max(1,Math.ceil(matches.length/pageSize));
    page=Math.max(1,Math.min(n,pages));
    const start=(page-1)*pageSize;
    $('#refs-count').textContent=matches.length+' 个文件'+(pages>1?' · 第 '+page+' / '+pages+' 页':'');
    prev.disabled=page===1;
    next.disabled=page===pages;
    rows.innerHTML=matches.slice(start,start+pageSize).map(({file})=>{
      const path=artifactPath(file), folder=path.slice(0,path.lastIndexOf('/')+1);
      return `<label class="choice" title="${e(path)}">
        <input type="checkbox" name="artifact" value="${e(file.id)}" ${chosen.has(file.id)?'checked':''}>
        ${referenceThumb(file)}<span><strong>${e(fileName(file))}</strong> <small>${file.live?'工作区 · 发送时读取':e(timeOf(file.createdAt))}</small>
          ${folder?'<small class="refs-folder">'+e(folder)+'</small>':''}</span>
      </label>`;
    }).join('') || `<p class="muted">${!all.length?'项目暂无可引用的交付文件。':only.checked && !chosen.size?'尚未选择文件。':'没有匹配的文件。'}</p>`;
    rows.scrollTop=0;
  }
  function filter(n=1) {
    const q=normalize(search.value.trim());
    matches=all.filter(({file,path})=>(!only.checked || chosen.has(file.id)) && (!q || path.includes(q)));
    show(n);
  }
  search.addEventListener('input',()=>filter());
  search.addEventListener('keydown',ev=>{if(ev.key==='Enter' && !ev.isComposing) ev.preventDefault();});
  only.addEventListener('change',()=>filter());
  prev.addEventListener('click',()=>show(page-1));
  next.addEventListener('click',()=>show(page+1));
  rows.addEventListener('change',({target})=>{
    if(target.checked && chosen.size+local>=32) {
      target.checked=false;
      error.textContent=referenceLimitMessage;
      return;
    }
    error.textContent='';
    if(target.checked) chosen.add(target.value);
    else chosen.delete(target.value);
    count();
    if(only.checked) filter(page);
  });
  count();
  show(1);
  if(!matchMedia('(pointer: coarse)').matches) search.focus({preventScroll:true});
}
function fileBase64(file) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');
    reader.onerror=()=>reject(new Error('读取文件失败，请重新选择。'));
    reader.readAsDataURL(file);
  });
}
async function submitForm(el) {
  const fd=new FormData(el);
  const text=key=>String(fd.get(key)||'').trim();
  const id=el.dataset.id, type=el.dataset.form;
  if(type==='work-confirm') return workUI.confirm(el,fd);
  if(type.startsWith('topic-')) return topicUI.submit(el,fd);
  if(type.startsWith('tree-')) return taskTree.submit(el,fd);
  if(type.startsWith('update-')) return updatesUI.submit(el,fd);
  if(type.startsWith('sync-')) return syncUI.submit(el,fd);
  if(type.startsWith('it-')) return imageTags.submit(type,el,fd);
  if(type==='chat'||type.startsWith('cv-')) return conversations.submit(el);
  if(type==='room-rename') return roomThread.rename(el,text('title'));
  if(type==='room-open' || type==='room-say') return sendRoomMessage(el,text('text'));
  if(await peopleUI.submit(el)) return;
  switch(type) {
    case 'member-add': {
      const m=selected('meetings',id);
      if(id!==meetingId || (id!==newRoom && m?.revision!==Number(el.dataset.revision))) throw new Error('任务已更新，请重新选择成员。');
      const ids=executionMembers(m),chosen=fd.getAll('employee');
      if(!chosen.length) throw new Error('请至少选择一名员工。');
      const available=new Set(availableMembers(ids).map(w=>w.id));
      if(chosen.some(k=>!available.has(k))) throw new Error('可添加的员工已变更，请重新选择。');
      const memberIds=[...ids,...chosen];
      if(m) await post('task.members',{meetingId:id,revision:m.revision,memberIds});
      else sessionStorage.setItem(memberKey(),JSON.stringify(memberIds));
      break;
    }
    case 'room-transfer':
      await post('meeting.transfer',{meetingId:el.dataset.meeting,revision:Number(el.dataset.revision),runId:id,workerId:text('workerId')},'已提交转交请求');
      break;
    case 'comic-revise':
      await post('comic.revise',{taskId:id,imageId:el.dataset.image,feedback:text('feedback')},'修改意见已交给美术');
      break;
    case 'worker-configure':await post('worker.configure',{workerId:id,...workerSettings(el)},'员工模型设置已保存');break;
    case 'propose':await post('art.propose',{workerId:id,prompt:text('prompt')},'美术申请已加入会话，等待批准');break;
    case 'import': {
      const file=fd.get('file');
      if(!file || file.size>12*1024*1024) throw new Error('请选择 12 MiB 以内的文件。');
      await post('project.import',{projectId,name:file.name,contentBase64:await fileBase64(file)},'文件已导入'); break;
    }
    case 'adopt':await post('artifact.adopt',{artifactId:id,...(text('workerId')?{workerId:text('workerId')}:{})},'文件已采纳');break;
    case 'restore':await post('artifact.restore',{artifactId:id},'文件已恢复');break;
    case 'refs': {
      const chosen=[...el.referenceIds], worker=referenceScope(id);
      if(!worker || worker.dismissedAt || chosen.some(key=>!canReferenceFile(draftFile(key),worker))) {
        throw new Error('工位或文件已变更，请重新选择引用文件。');
      }
      if(chosen.length+attachments.get(id).length>32) throw new Error(referenceLimitMessage);
      saveRefs(id,chosen);
      break;
    }
    default: return;
  }
  $('#dialog').close(); draw();
}
const comicPhases={
  storyboard:'策划正在编写分镜', drawing:'美术正在绘制', checking:'策划正在审稿',
  ready:'等你验收', needs_changes:'策划要求继续修改', accepted:'已验收'
};
function comicStatus(task) {
  if(task.status==='failed') return '制作中断';
  return comicPhases[task.comic.phase] || '制作中';
}
function comicDetail(task) {
  const comic=task.comic, image=byId('artifacts',comic.imageId);
  const stage={storyboard:0,drawing:1,checking:2,needs_changes:2,ready:3,accepted:3}[comic.phase];
  const steps=['分镜与对白','绘制漫画','看图审稿','成品验收'];
  const progress=steps.map((name,index)=>{
    const done=index<stage || comic.phase==='accepted';
    return `<li class="${done?'done':index===stage?'current':''}" ${index===stage && !done?'aria-current="step"':''}>${e(name)}</li>`;
  }).join('');
  const runs=forTask('runs',task.id);
  const failure=task.status==='failed' && [...runs].reverse().find(r=>failedRun(r)&&!r.retriedBy);
  const imageAttribute=`data-image="${e(comic.imageId)}"`;
  const canAccept=image && task.status==='review' && comic.phase==='ready';
  const needsChanges=image && task.status==='changes' && comic.phase==='needs_changes';
  let actions='';
  if(canAccept) actions=button('comic-accept','验收这版漫画',task.id,'primary',imageAttribute)+button('comic-revise','提出修改',task.id,'',imageAttribute);
  if(needsChanges) actions=button('comic-revise','继续修改画稿',task.id,'primary',imageAttribute);
  const shownTitle=comic.phase==='drawing'?'上一版画稿':canAccept?'待验收画稿':comic.phase==='accepted'?'已验收漫画':'当前画稿';
  const imageView=image ? `<figure class="comic-page">
    <figcaption><strong>${shownTitle}</strong><span class="actions">${fileReference(image)}<a href="${e(fileUrl(image.id))}" target="_blank" rel="noopener">打开原图</a><a href="${e(fileUrl(image.id))}?download=1" download>下载</a></span></figcaption>
    <img src="${e(fileUrl(image.id))}" alt="${e(task.title)} · ${shownTitle}">
  </figure>` : '';
  const owners=`策划 · ${workerName(comic.plannerId)}　美术 · ${workerName(comic.artistId)}`;
  const round=comic.round>0?`第 ${comic.round} 轮`:'';
  const phaseText=task.status==='failed'?'制作中断':comicStatus(task);
  const review=comic.reviewNote && ['ready','accepted','needs_changes'].includes(comic.phase)
    ?section('策划审稿意见',`<p class="copy">${e(comic.reviewNote)}</p>`):'';
  const feedback=comic.feedback && ['drawing','checking'].includes(comic.phase)
    ?section('本次修改要求',`<p class="copy">${e(comic.feedback)}</p>`):'';
  const issue=failure?`<div class="comic-issue"><strong>这一步未完成</strong><p class="copy">${e(failure.error || '可以重新运行这个步骤。')}</p>${button('run-retry','重试此步骤',failure.id)}</div>`:'';
  const storyboard=comic.storyboard?`<details data-key="storyboard-${e(task.id)}"><summary>查看分镜与对白</summary><p class="copy">${e(comic.storyboard)}</p></details>`:'';
  const records=runs.map(r=>`<div class="entry"><strong>${e(workerName(r.workerId))}</strong> · ${e({'comic-plan':'分镜与对白',art:'绘制漫画','comic-review':'看图审稿'}[r.kind] || r.kind)}${runDetails(r)}</div>`).join('');
  return `<div class="panel-body comic-task"><div class="line"><h2>${e(task.title)}</h2><span class="badge ${canAccept||needsChanges||failure?'attention':''}">${e(phaseText)}</span></div>
    <p class="copy">${e(task.brief)}</p><ol class="comic-steps" aria-label="制作进度">${progress}</ol>
    <p class="metadata">${e(owners)}${round?'　'+e(round):''}</p>
    ${issue}${imageView}${feedback}${review}
    ${needsChanges?'<p class="copy">本轮自动返修已结束。你可以补充修改要求，继续交给美术和策划处理。</p>':''}
    ${actions?`<div class="actions comic-decisions">${actions}</div>`:''}
    ${storyboard}<details data-key="comic-runs-${e(task.id)}"><summary>制作记录</summary>${records}</details></div>`;
}
// Preserve existing deliveries without bringing back the ticket editor.
function taskHistoryView() {
  const t=selected('tasks',taskId);
  if(t.workflow==='comic') return panel('漫画工单',comicDetail(t),deliveryButton(t.id));
  const items=(t?.items||[]).map(i=>{
    const run=runFor(i.runId);
    const worker=byId('workers',i.workerId);
    const shared=i.runId?run?.shared:i.kind==='shared' || sharedWorkspaceEnabled();
    const location=shared?' <span class="badge active" title="Shared/Workspace">共享工程</span>':'';
    return `<div class="entry"><div class="line"><span><strong>${e(employeeLabel(worker))}</strong>${location}</span>${badge(run?.status || i.status || 'draft')}</div><p class="copy">${e(i.brief)}</p>${run?runDetails(run):''}${run?list('approvals').filter(a=>a.runId===run.id && a.status==='pending').map(approvalCard).join(''):''}<div class="actions">${button('worker-open','进入工位',i.workerId,'small quiet')}</div></div>`;
  }).join('');
  const accept=t.status==='review' && !syncUI.readOnly()?button('task-complete','确认验收',t.id,'primary'):'';
  const files=forTask('artifacts',t.id).map(a=>button('file',artifactPath(a),a.id)).join('');
  return panel(t.title||'历史记录','<div class="panel-body"><p class="copy">'+e(t.brief)+'</p>'+
    section('分工与执行',items || '<small>暂无执行记录</small>')+section('关联交付',files || '<small>暂无产物</small>')+
    forTask('runs',t.id).filter(r=>!t.items?.some(i=>i.runId===r.id)).map(runDetails).join('')+accept+'</div>',deliveryButton(t.id)+badge(t.status));
}
function legacyMeeting(m) {
  const runs=projectRows('runs').filter(r=>r.meetingId===m.id || m.runIds?.includes(r.id));
  const notes=runs.map(r=>{
    const msgs=list('messages').filter(msg=>msg.runId===r.id && msg.role==='assistant');
    return `<div class="entry"><div class="line"><h3>${e(workerName(r.workerId))}</h3>${badge(r.status)}</div>${msgs.map(msg=>`<p class="copy">${e(msg.content)}</p>`).join('')}${liveBubble(r)}${runDetails(r)}</div>`;
  }).join('');
  return panel('单轮联审记录',`<div class="panel-body"><div class="line"><h2>${e(m.title)}</h2>${badge(m.status)}</div><p class="metadata">参与员工 · ${e((m.workerIds||[]).map(workerName).join('、'))}</p>${section('本轮联审',notes || '<small>等待本轮执行结果</small>')}${m.taskId?button('task-open','查看历史记录',m.taskId):''}</div>`);
}
// A local bubble belongs to one composer. Keep it out of the stored transcript,
// the execution context and the paginated entry count.
function outgoingBubble(msg) {
  const names=[...msg.linked.map(id=>draftFile(id)?.name||'引用文件'),...msg.files.map(item=>item.file.name)];
  return `<article class="room-entry from-user rt-outgoing"><header><strong>你</strong><time>${e(timeOf(msg.createdAt))}</time></header>
    <div class="rt-bubble"><p class="copy rt-text">${e(msg.text)}</p>
      ${names.length?'<small class="rt-file-names">'+names.map(e).join(' · ')+'</small>':''}
      <small role="status" class="rt-sending" aria-busy="${!msg.sent}">${e(msg.status)}</small>
    </div></article>`;
}
function pendingRoomMessage(m) {
  const msg=roomOutbox.get(m.id);
  if(!msg) return;
  // Polling can receive the persisted entry before the POST response.
  if(msg.artifactIds && m.entries.slice(msg.offset).some(entry=>entry.role==='user' && entry.text===msg.text &&
    entry.artifactIds && msg.artifactIds.every(key=>entry.artifactIds.includes(key) ||
      (key.startsWith('workspace:') && entry.artifactIds.some(id=>{
        const file=byId('artifacts',id);
        return file?.shared && 'workspace:'+file.name===key;
      }))))) return;
  return msg;
}
async function sendRoomMessage(el,draft) {
  const {id,form}=el.dataset,opening=form==='room-open';
  const files=attachments.get(id),linked=refs.get(id)||[];
  if(!draft && !files.length && !linked.length) throw new Error('请先写下你的发言或添加附件。');
  if(!data.capabilities?.taskMembers) throw new Error('请先重启工作站');
  const memberIds=opening?draftMembers():null;
  if(opening && !memberIds.length) throw new Error('请先添加执行员工');
  const revision=Number(el.dataset.revision),draftKey=el.querySelector('textarea').dataset.draft;
  const msg={text:draft||'请查看附件。',createdAt:new Date().toISOString(),files,linked,
    offset:opening?0:byId('meetings',id).entries.length,status:'发送中…'};
  roomOutbox.set(id,msg);
  sessionStorage.removeItem(draftKey);
  draw();
  if(!opening) roomThread.latest();
  $('#room-text')?.focus({preventScroll:true});
  const progress=label=>{
    msg.status=label;
    if(tab==='meetings' && (opening?projectId===id && meetingId===newRoom:meetingId===id)) {
      const status=$('.rt-sending');
      if(status) {
        status.textContent=label;
        status.setAttribute('aria-busy',String(!msg.sent));
      }
    }
  };
  let result;
  try {
    msg.artifactIds=[...linked,...await attachments.upload(el,files,undefined,progress)];
    progress('发送中…');
    result=await requestAction(opening?'meeting.open':'meeting.say',{
      ...(opening?{projectId:id,memberIds}:{meetingId:id,revision}),text:msg.text,artifactIds:msg.artifactIds,requestId:crypto.randomUUID()
    });
    if(!result.id) throw new Error('未收到发送回执，请核对任务记录。');
  } catch(error) {
    roomOutbox.delete(id);
    const next=sessionStorage.getItem(draftKey);
    if(draft) sessionStorage.setItem(draftKey,next?draft+'\n\n'+next:draft);
    draw();
    const current=$('form.room-composer');
    const reason=(next && draft?'发送失败，两段文字已保留在输入框，请核对后再发送。':'发送失败，已保留草稿。')+error.message;
    if(current?.dataset.id===id) current.querySelector('.form-error').textContent=reason;
    else say(reason,true);
    return;
  }
  msg.sent=true;
  progress('已发送');
  await refresh(true);
  roomOutbox.delete(id);
  attachments.remove(id,files);
  if(refs.get(id)===linked) saveRefs(id,[]);
  // Keep the acknowledged message visible even if the subsequent state read
  // failed. Never replace newer data that arrived through polling.
  const current=byId('meetings',result.id);
  if(!current || (current.revision<=result.revision && current.entries.length<result.entries.length)) {
    data.meetings=current?data.meetings.map(m=>m.id===result.id?result:m):[...data.meetings,result];
    collectionsTag=stateTag='';
  }
  if(opening && tab==='meetings' && id===projectId && meetingId===newRoom) {
    sessionStorage.removeItem(memberKey());
    meetingId=result.id;
    sessionStorage.setItem('alaya.meeting.'+projectId,meetingId);
    attachments.move(id,meetingId);
    const next=sessionStorage.getItem(draftKey);
    if(next) {
      sessionStorage.setItem(roomDraftKey(meetingId),next);
      sessionStorage.removeItem(draftKey);
    }
  }
  draw();
  if(tab==='meetings' && meetingId===result.id) roomThread.latest();
}
function roomDraftKey(id) { return 'alaya.roomDraft.'+projectId+'.'+id; }
function returnedToOwner(m) {
  if(!m?.parentId) return false;
  const task=byId('tasks',m.parentId);
  return task?.meetingId!==m.id || (m.assistance && task.returnedRevision===m.revision);
}
function roomComposer(m,omitDraft=false) {
  const p=byId('projects',projectId);
  if(syncUI.readOnly()) return '<p class="panel-body">本机当前只读，可在项目同步中查看交接状态。</p>';
  const ids=executionMembers(m);
  if(returnedToOwner(m) && selected('tasks',m.parentId)?.meetingId!==m.id) return '<p class="panel-body">请在原任务的最新协作记录中继续。</p>';
  if(!data.capabilities?.taskTree) return '<p class="panel-body">请在当前工作结束后重启工作站，以启用新版任务分配。</p>';
  if(p?.blockedReason && (!ids||ids.length>1)) return '<p class="panel-body">项目经理恢复可用后可以继续多人协作。</p>';
  if(returnedToOwner(m)) {
    return '<div class="panel-body">本次协助已交回原负责人。可在任务成员中合并并接续。</div>';
  }
  const formName=m?'room-say':'room-open', id=m?.id || projectId;
  const draftKey=roomDraftKey(m?.id || newRoom);
  const label=ids?.length===0?'请先添加成员，可先写草稿':m?'发送消息':'任务要求';
  const hint=m ? '补充要求、调整分工，或告诉大家交付需要怎样修改…' : '例如：请策划设计新手关卡，游戏程序实现原型，测试员工核对通关流程，最后给我验收。';
  const sending=roomOutbox.has(id);
  const disabled=sending || ids?.length===0;
  return `<form class="room-composer ${m?'':'first-post'}" data-form="${formName}" data-id="${e(id)}">
    ${m?.coordinationError?button('room-resume-coordination','只重试协调',m.id,'primary small',`data-revision="${e(m.revision)}"`):''}
    <label for="room-text">${e(label)}</label>
    ${sharedWorkspaceEnabled(p)?'<small>各分工在独立副本中并行工作，完成后合入 <code>Shared/Workspace</code>。依赖新成果的步骤请分轮安排。</small>':''}
    ${sending?'':attachments.tray(id)}
    <div class="actions task-refs">${(sending?[]:refs.get(id)||[]).map(referenceChip).join('')}</div>
    <textarea id="room-text" name="text" rows="${m?3:5}" maxlength="16000" placeholder="${e(hint)}" data-draft="${e(draftKey)}" ${attachments.get(id).length||refs.get(id)?.length?'':'required'}>${omitDraft?'':e(sessionStorage.getItem(draftKey)||'')}</textarea>
    <div class="line"><div class="actions">${attachments.picker(id,sending?'disabled':'')}${button('reference','引用文件',id,'small quiet',sending?'disabled':'')}<small role="status">可拖入文件 · Ctrl + Enter 发送</small></div>
      <button class="primary" type="submit" ${disabled?'disabled':''}>${m?'发送':'开始任务'}</button></div><p class="form-error" role="alert"></p>
  </form>`;
}
function canAdjustRoom(m) {
  return data.capabilities?.meetingTransfer && m && !m.singleRound && !m.rosterChanged && ['working','failed'].includes(m.status) && !m.adjustmentId && !m.needsCheck &&
    !m.stoppingIds?.length && !returnedToOwner(m) && !byId('projects',m.projectId)?.blockedReason;
}
function canTransfer(m,r) {
  return canAdjustRoom(m) && r?.roomRole==='worker' && m.activeRunIds?.includes(r.id) &&
    !r.superseded && !r.retriedBy && !r.unconfirmed && !r.recoveryError && (activeRun(r) || failedRun(r));
}
function roomTransferDialog(id) {
  const m=selected('meetings',meetingId), r=runFor(id);
  if(!canTransfer(m,r)) throw new Error('分工状态已更新，请查看最新进度。');
  const files=(r.artifactIds || []).map(id=>byId('artifacts',id)).filter(Boolean);
  const review=r.kind==='room-review';
  const codexOnly=r.kind==='art' || r.visualReview || (review && files.some(a=>a.kind==='image'));
  const choices=workers().filter(w=>{
    if((m.memberIds && (w.id===byId('projects',projectId).pmId || !m.memberIds.includes(w.id))) || !driverReady(w) || w.id===r.workerId || (m.assistance && w.id===m.requesterId)) return false;
    if(codexOnly && w.engine!=='codex') return false;
    if(!canEditProject(w) && files.some(a=>!['text','html'].includes(a.kind) || a.size>64000)) return false;
    if(review && files.some(a=>a.workerId===w.id)) return false;
    if(review && m.reviewerIds?.includes(r.workerId) && m.reviewerIds.includes(w.id)) return false;
    return true;
  });
  if(!choices.length) throw new Error('当前项目没有可接替这项分工的员工。请先在团队中配置合适的员工，并将其加入本任务。');
  const original=employeeLabel(byId('workers',r.workerId));
  const inputs=files.length?`<details><summary>随分工转交的附件（${files.length}）</summary><p class="copy">${files.map(a=>e(fileName(a))).join('、')}</p></details>`:'';
  const pending=m.entries.some(entry=>entry.pending && entry.artifactIds?.length)
    ?'<small>若待处理的发言已指明这次转交，该发言中的附件也会一并发送。</small>':'';
  const warning=activeRun(r)?'若原步骤仍在执行，工作站会先停止它，并将原工作目录中的文件恢复到本步骤开始前。':'';
  modal('转交任务分工',form('room-transfer',
    `<div class="room-transfer-brief"><strong>${e(original)}</strong><p class="copy">${e(r.displayPrompt)}</p></div>`+
    inputs+pending+field('接替员工',`<select name="workerId" required><option value="" disabled selected>请选择接替员工</option>${getWorkerOptions('',choices)}</select>`)+
    `<p>${warning}接替员工将按原要求重新执行这项分工。其他员工继续工作。</p>`,
    '确认转交',`data-id="${e(r.id)}" data-meeting="${e(m.id)}" data-revision="${e(m.revision)}"`));
}
function taskTarget(t) {
  if(t?.workflow==='direct') return t.convertedRoomId||t.meetingId||'desk-'+t.id;
  return ['meeting','topic'].includes(t?.workflow)?t.roomId:null;
}
function oldItem(id) {
  if(!id) return;
  if(id.startsWith('desk-')) {
    const t=byId('tasks',id.slice(5));
    if(t?.workflow==='direct') return {...t,id:taskTarget(t),taskId:t.id,origin:'原工位 · '};
  }
  if(id.startsWith('chat-')) {
    const w=byId('workers',id.slice(5));
    const room=list('meetings').find(m=>m.originWorkerId===w?.id && w);
    if(w) return room||{id,projectId:w.projectId,title:w.name+' · 历史对话',ownerId:w.id,status:'历史记录',origin:'原工位 · '};
  }
}
function taskEntries() {
  const all=projectRows('meetings').filter(m=>m.mode!=='topic').map(m=>{
    const count=executionMembers(m)?.length;
    const origin=m.parentId?'原协作 · ':!m.memberIds?'原会议 · ':count===1?'单人 · ':count+' 人 · ';
    const signal=m.mode==='collaboration'?roomMonitor(m):null;
    return {...m,origin,signal,createdAt:m.entries?.at(-1)?.createdAt||m.createdAt,
      status:count===0&&m.status!=='completed'?'paused':m.status};
  });
  for(const t of projectRows('tasks')) if(t.workflow==='direct' && !t.meetingId && !t.convertedRoomId)
    all.push({...oldItem('desk-'+t.id),createdAt:t.updatedAt||t.createdAt});
  const seen=new Set(all.map(m=>m.originWorkerId));
  for(const msg of sortRecent(projectRows('messages'))) {
    if(msg.taskId||!msg.workerId||seen.has(msg.workerId)) continue;
    seen.add(msg.workerId);
    const item=oldItem('chat-'+msg.workerId);
    if(item) all.push({...item,createdAt:msg.createdAt});
  }
  return sortRecent(all).sort((a,b)=>Number(a.status==='completed')-Number(b.status==='completed'));
}
function deliveryButton(id) {
  const count=id && byId('tasks',id)?.deliveries?.length;
  return count?button('delivery-history','交付记录 · '+count,id):'';
}
function showDeliveries(id) {
  const task=byId('tasks',id);
  if(task?.projectId!==projectId) return;
  const room=projectRows('meetings').find(m=>m.taskId===id);
  const reports=new Map(room?.entries?.map(item=>[item.id,item.text]));
  const rows=task.deliveries.slice().reverse().map((d,i)=>{
    const report=reports.get(d.reportEntryId)||byId('messages',d.reportEntryId)?.content;
    const files=(d.artifactIds||[]).map(k=>byId('artifacts',k)).filter(a=>a?.projectId===projectId&&a.adopted&&!a.deleted);
    const url='/api/projects/'+encodeURIComponent(projectId)+'/deliveries/'+encodeURIComponent(id)+'/'+encodeURIComponent(d.id)+'.zip';
    const download=files.length!==d.fileCount?'<small>部分文件不可用，无法下载完整快照。</small>':
      files.length?'<a download href="'+url+'">下载本次快照 ZIP</a>':'';
    return '<details class="entry"'+(i?'':' open')+'><summary><strong>第 '+e(d.number)+' 次交付</strong> · '+
      e(new Date(d.acceptedAt).toLocaleString('zh-CN'))+' · '+e(d.fileCount)+' 个文件</summary><p>'+e(d.title)+'</p>'+
      (report?'<p class="copy">'+e(report)+'</p>':'')+
      (d.minutesPath?'<p class="copy">会议纪要 · '+e(d.minutesPath)+'</p>':'')+
      '<div class="actions">'+files.map(a=>button('file',a.name,a.id)).join('')+download+'</div></details>';
  });
  modal('交付记录',rows.join(''));
}
function historyView(old,nav) {
  const matches=m=>old.taskId?old.taskId===m.taskId:!m.taskId&&m.workerId===old.ownerId;
  const messages=projectRows('messages').filter(matches);
  const rows=messages.filter(m=>m.delivery!=='withdrawn'&&!m.withdrawn).map(m=>'<article class="entry"><small>'+e(m.role==='user'?'你':m.role==='system'?'系统':workerName(m.workerId))+' · '+e(timeOf(m.createdAt))+'</small><p class="copy">'+e(m.content)+'</p>'+
    (m.artifactIds||[]).map(k=>button('file',byId('artifacts',k)?.name||'附件',k)).join('')+'</article>').join('');
  const approvals=projectRows('approvals').filter(a=>matches(a)&&a.status==='pending').map(approvalCard).join('');
  const main=panel(old.title,'<div class="panel-body">'+approvals+'<div class="task-history">'+(rows||e(old.brief||''))+'</div></div>',
    '<div class="actions">'+deliveryButton(old.taskId)+taskTree.archiveButton(old)+(syncUI.readOnly()||!data.capabilities?.taskMembers?'':button('member-import','接续为任务',old.id,'small primary'))+'</div>');
  return '<div class="room-layout"><aside class="room-nav">'+nav+'</aside>'+main+'<aside class="room-sidebar">'+
    panel('执行记录','<div class="room-side-body">'+projectRows('runs').filter(matches).reverse().map(r=>runDetails(r)).join('')+'</div>')+'</aside></div>';
}
function executionMembers(m) {
  return m?m.memberIds?.filter(id=>id!==byId('projects',projectId)?.pmId):draftMembers();
}
const memberKey=()=>'alaya.members.'+projectId;
function draftMembers() {
  const ids=JSON.parse(sessionStorage.getItem(memberKey())||'[]');
  return ids.filter(id=>id!==byId('projects',projectId)?.pmId && workers().some(w=>w.id===id));
}
function memberInfo(w) {
  const role=(w.templateName!=='自定义岗位'&&w.templateName)||w.role?.slice(0,18)||workerDriver(w);
  return '<strong>'+e(w.name)+'</strong><small>'+e(role)+(driverReady(w)?'':' · 未接入')+'</small>';
}
function memberActivity(id,runs) {
  const active=runs.filter(r=>r.workerId===id && activeRun(r) && !r.superseded);
  const run=active.find(r=>r.status!=='queued') || active[0];
  if(!run) return '';
  const running=run.status==='running';
  const label=!running?statusText[run.status]:run.adjustment?'判断调整中':run.roomRole==='coordinator'?'协调中':
    run.kind==='room-review'?'审阅中':run.kind==='art'?'绘图中':'工作中';
  return '<span class="member-activity '+(running?'working':'pending')+'" role="status">'+e(label)+'</span>';
}
function availableMembers(ids) {
  const pmId=byId('projects',projectId).pmId;
  return workers().filter(w=>w.id!==pmId && !ids.includes(w.id));
}
function memberPanel(m,runs=[]) {
  const ids=executionMembers(m);
  const pm=byId('workers',byId('projects',projectId).pmId);
  const locked=syncUI.readOnly()||!data.capabilities?.taskTree||(!m && roomOutbox.has(projectId)), done=m?.status==='completed';
  const revision='data-revision="'+(m?.revision||0)+'" data-room="'+e(m?.id||newRoom)+'"';
  const editable=ids && !locked && !done && !m?.parentId;
  const roster=(ids||m?.workerIds||[]).map(k=>byId('workers',k)).filter(w=>w && w.id!==pm?.id);
  let html=roster.map(w=>'<div class="line room-member"><div>'+memberInfo(w)+memberActivity(w.id,runs)+'</div>'+
    (editable?button('member-remove','移除',w.id,'small quiet',revision+' aria-label="移除'+e(w.name)+'"'):'')+'</div>').join('');
  if(!locked && m?.parentId && selected('tasks',m.parentId)?.meetingId===m.id) {
    html='<p class="copy">旧协作任务。接续后会合并原工位对话与交付，并解除原协助派单限制。</p>'+button('member-import','合并并接续','desk-'+m.parentId);
  } else if(done || m?.parentId) {
    if(!locked&&!m.parentId&&(!data.capabilities?.deliveryHistory||!taskTree.archived(m))) html+=button('member-reopen','继续任务',m.id,'small',revision);
  } else if(!ids) {
    html=locked?'':button('member-init','设置任务成员',m.id,'small',revision);
  }
  const add=editable?'<div class="member-footer">'+button('member-picker','添加成员','','small member-open',revision+' aria-haspopup="dialog"'+(availableMembers(ids).length?'':' disabled title="没有可添加的员工"'))+'</div>':'';
  const fixed='<div class="member-pm"><strong>'+e(pm?.name||'待配置')+' · PM</strong>'+memberActivity(pm?.id,runs)+'</div>';
  return panel('任务成员',fixed+(html?'<div class="member-panel">'+html+'</div>':'')+add,ids?'<span class="tally">'+ids.length+' 名执行员工</span>':'');
}
function memberPicker(m,revision) {
  const choices=availableMembers(executionMembers(m)).map(w=>
    '<label><input type="checkbox" name="employee" value="'+e(w.id)+'"><span>'+memberInfo(w)+'</span></label>').join('');
  modal('添加成员',form('member-add','<div class="member-choices">'+choices+'</div><small>可多选。新成员可查看本任务记录和文件。</small>',
    '确认添加','data-id="'+e(m?.id||newRoom)+'" data-revision="'+revision+'"'));
}
async function memberAction(action,id,el) {
  if(action==='member-start'){
    if(id===byId('projects',projectId).pmId) return clickAction('meeting-new','',el);
    sessionStorage.setItem(memberKey(),JSON.stringify([id]));
    return clickAction('meeting-new','',el);
  }
  if(action==='member-import'){
    const item=oldItem(id);
    const room=await post('task.importHistory',item.taskId?{taskId:item.taskId}:{workerId:item.ownerId});
    return clickAction('meeting-open',room.id,el);
  }
  const meetingId=el.dataset.room,revision=Number(el.dataset.revision);
  const m=selected('meetings',meetingId);
  if(action==='member-picker') return memberPicker(m,revision);
  if(action==='member-reopen')return post('task.reopen',{meetingId,revision});
  const ids=m?(m.memberIds||m.workerIds).filter(k=>k!==byId('projects',projectId).pmId && workers().some(w=>w.id===k)):draftMembers();
  if(action==='member-remove' && m?.activeRunIds.some(k=>runFor(k)?.workerId===id && runFor(k)?.roomRole==='worker' && activeRun(runFor(k)))) {
    const attr='data-room="'+e(meetingId)+'" data-revision="'+revision+'"';
    return modal('移除'+workerName(id),'<p class="copy">成员将退出后续分配。当前分工如何处理？</p><div class="actions">'+
      button('member-wait','让当前分工完成',id,'primary',attr)+button('member-stop','停止分工并移除',id,'destructive',attr)+button('modal-close','取消')+'</div>');
  }
  const memberIds=ids.filter(k=>k!==id);
  if(meetingId===newRoom){sessionStorage.setItem(memberKey(),JSON.stringify(memberIds));draw();return}
  await post('task.members',{meetingId,revision,memberIds,stopId:action==='member-stop'?id:undefined});
  if($('#dialog').open) $('#dialog').close();
}
function roomRuns(m) {
  const ids=new Set(m.runIds);
  return projectRows('runs').filter(r=>!r.retriedBy && (r.roomId===m.id || ids.has(r.id))).reverse();
}
function roomProgress(m) {
  const runs=roomRuns(m);
  const upgrade=!data.capabilities?.meetingTransfer && ['working','failed'].includes(m.status)
    ?'<p class="copy" role="status">当前服务仍是旧版。请等运行中的工作结束后重启工作站，再使用「转交」和「重新处理」。</p>':'';
  const current=new Set(m.activeRunIds);
  const jobs=runs.filter((r,i)=>i<6 || current.has(r.id) || activeRun(r)).map(r=>roomStep(m,r)).join('');
  const all=runs.length?button('rt-steps','执行清单 · '+runs.length,m.id,'small','aria-haspopup="dialog"'):'';
  return memberPanel(m,runs)+panel('执行进度','<div class="room-side-body">'+upgrade+(jobs || '<small>暂无新的执行记录</small>')+'</div>',all);
}
function roomStep(m,r,history=false) {
    const label=r.adjustment?'主持人判断（只读）':r.roomRole==='coordinator'?'协调分工':workerName(r.workerId);
    const status=r.adjustment && failedRun(r)?'<span class="badge attention">判断未完成</span>':badge(runStatus(r));
    const transfer=!history && canTransfer(m,r)?button('room-transfer','转交',r.id,'small',`aria-haspopup="dialog" title="转交${e(label)}的这项分工"`):'';
    const retry=failedRun(r) && m.status==='failed' && m.activeRunIds?.includes(r.id) && r.roomRevision===m.revision;
    const issue=runFeedback(r) || (retry?`<p class="copy">${e(r.error || '')}</p>`:'');
    const waiting=!history && ['waiting','waiting_approval'].includes(r.status);
    const object=m.topicHandoff&&r.undoable&&data.capabilities?.workUndo&&(activeRun(r)||r.undone)?workUI.target(r):'';
    return `<div class="room-step" data-run="${e(r.id)}"><div class="line"><strong>${e(label)}${r.shared?' · 共享工程':''}</strong><div class="actions">${status}${transfer}</div></div>
      ${object}
      ${r.status==='queued' && r.queueReason?'<small>'+e(r.queueReason)+'</small>':''}
      ${r.displayPrompt&&(!object||r.workTarget!==r.displayPrompt)?`<p class="room-step-title">${e(r.displayPrompt)}</p>`:''}
      ${waiting?list('approvals').filter(a=>a.runId===r.id && a.status==='pending').map(approvalCard).join(''):''}
      ${runActivity(r)}${runTimingDetails(r)}${issue}${retry && !history?button('run-retry','重试此步骤',r.id):''}</div>`;
}
function meetingList() { return taskTree.render(taskEntries()); }
function meetingsView() {
  const meetings=meetingList(), m=selected('meetings',meetingId);
  if(m) return `<div class="split">${meetings}${legacyMeeting(m)}</div>`;
  const old=oldItem(meetingId);if(old) return historyView(old,meetings);
  const outgoing=roomOutbox.get(projectId);
  const center=outgoing?`<section class="paper room-session"><header class="stack-head"><h2>新建任务</h2></header>
    <div class="room-transcript messages scroll" aria-label="任务记录"><div class="rt-entries">${outgoingBubble(outgoing)}</div></div>
    ${roomComposer(null)}</section>`:panel('新建任务',`<div class="room-start"><p>添加成员，写下第一条要求。</p>${roomComposer(null)}</div>`);
  return `<div class="room-layout"><aside class="room-nav">${meetings}</aside>${center}<aside class="room-sidebar">${memberPanel(null)}</aside></div>`;
}
function workflowLink(a) {
  const room=projectRows('meetings').find(m=>m.mode==='collaboration' && m.taskId===a.taskId);
  if(room) return `<a class="link-button small" href="/?meeting=${encodeURIComponent(room.id)}">查看任务</a>`;
  return byId('tasks',a.taskId)?.workflow==='comic'
    ? `<a class="link-button small" href="/?task=${encodeURIComponent(a.taskId)}">查看漫画工单</a>`
    : '';
}
function fileCard(a) {
  const cover=a.kind==='image'?`<img class="file-cover" src="${e(fileUrl(a.id))}" alt="" loading="lazy">`:`<div class="file-type">${e((a.name.split('.').pop() || a.kind).slice(0,12).toUpperCase())}</div>`;
  const action=a.preview?'<span class="badge">对话预览图</span>':workflowLink(a) || (a.deleted?'<span class="badge">删除前快照</span>':a.adopted?'<span class="badge active">已采纳</span>':button('file-adopt','采纳与交接',a.id,'small quiet'));
  return `<article class="file-card">${cover}<h3 class="filename">${e(fileName(a))}</h3><small>${a.shared?'共享工程 · ':''}${e(employeeLabel(byId('workers',a.workerId)))} · ${e(timeOf(a.createdAt))}</small><div class="actions">${button('file','预览',a.id)}${fileReference(a)}${action}</div></article>`;
}
async function downloadWorkspace(id,el) {
  // Check only on request. Let the browser stream the ZIP without buffering the game in JavaScript.
  const url='/api/projects/'+encodeURIComponent(id)+'/workspace.zip';
  el.disabled=true;
  el.textContent='检查工程…';
  try {
    const response=await fetch(url,{method:'HEAD',cache:'no-store'});
    if(response.status===404) return say('Shared/Workspace 中还没有可下载的工程文件。',true);
    if(response.status===409) return say('共享工作区正在使用，请等任务或下载结束后重试。',true);
    if(!response.ok) return say('无法打包工程，请检查共享工作区和文件访问权限。',true);
    const link=document.createElement('a');
    link.href=url;
    link.download='';
    link.click();
  } catch {
    say('无法连接工作站，请检查连接后重试。',true);
  } finally {
    el.disabled=false;
    el.textContent='下载工程 ZIP';
  }
}
function openFile(a) {
  if(!a) return;
  let preview;
  const url=e(fileUrl(a.id));
  if(a.kind==='image') preview=`<img class="preview" src="${url}" alt="${e(a.name)}">`;
  else if(a.kind==='video' || a.kind==='audio') preview=`<${a.kind} class="preview" controls src="${url}"></${a.kind}>`;
  else if(['html','text'].includes(a.kind)) preview=`<iframe title="${e(a.name)}" class="preview" sandbox src="${url}"></iframe>`;
  else preview='<p class="empty">此文件可下载至本机查看。</p>';
  if(a.preview) return modal(fileName(a),`${preview}<p class="metadata">对话预览图 · 未写入工程</p><div class="section actions">${fileReference(a)}<a class="link-button small" href="${url}?download=1" download>下载原图</a></div>`);
  const action=workflowLink(a) || (a.deleted?'':button('file-adopt',a.adopted?'转交员工':'采纳与交接',a.id));
  modal(fileName(a),`${preview}<p class="metadata">${a.shared?e(artifactPath(a))+' · ':''}${e(employeeLabel(byId('workers',a.workerId)))} · ${e(timeOf(a.createdAt))}${a.adopted?' · 已采纳':''}</p><div class="section actions">${fileReference(a)}<a class="link-button small" href="${url}?download=1" download>下载文件</a>${action}${button('file-restore','恢复这个版本',a.id)}</div>`);
}
document.addEventListener('DOMContentLoaded',()=>{nav();poll();});

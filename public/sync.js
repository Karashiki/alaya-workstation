'use strict';

// Sync status includes projects that have not been imported into the local store yet.
// Poll independently of /api/state so that a heartbeat never repaints a conversation.
const syncUI=(()=>{
  let projects=[], deviceId='', failure='', timer, seq=0, pending='';
  const find=id=>projects.find(p=>p.projectId===id);
  const readOnly=()=>{
    const current=find(projectId);
    return !!(current?.readOnly || current?.incompatible);
  };
  const queueHeld=()=>!!find(projectId)?.holdQueue;
  const mismatch=p=>p.compatibilityError || '工作站版本不兼容，请先更新工作站再交接。';
  const mine=p=>!!deviceId && p.ownerId===deviceId;
  const requested=p=>!!deviceId && p.request?.from===deviceId;
  const names={active:'本机使用中',remote:'其他设备使用中',ready:'待接管',draining:'正在交接',offline:'连接待确认'};
  const modeText=mode=>mode==='stop'?'立即停止并交接':mode==='queue'?'等当前和已排队任务完成后交接':'等当前任务完成后交接';
  function status(p) {
    if(p.incompatible) return '版本不兼容';
    if(p.unsafe) return '交接已冻结';
    if(p.phase==='saving') return !p.version?'正在绑定':mine(p)?'正在保存':'正在接管';
    if(p.phase==='offline') return names.offline;
    if(p.request?.mode==='stop') return p.request.accepted?'正在停止':'已申请停止';
    return p.request?'等待交接':names[p.phase] || '等待同步';
  }
  const control=(action,text,id='',cls='small',disabled=false)=>button('sync-'+action,text,id,cls,disabled?'disabled':'');
  const projectName=id=>find(id)?.name || byId('projects',id)?.name || '当前项目';

  function replace(node,html) {
    if(node && node.syncHTML!==html) {
      node.innerHTML=html;
      node.syncHTML=html;
    }
  }
  function header() {
    const button=$('#project-sync'), current=find(projectId);
    let label=current?status(current):'项目同步';
    if(current?.error && !current.unsafe && !current.incompatible) label='同步异常';
    const short={'本机使用中':'同步 · 本机','其他设备使用中':'同步 · 只读'};
    button.querySelector('span').textContent=short[label] || label;
    button.title=current?`项目同步 · ${label} · 本机 ${current.deviceName}`:'项目同步';
    button.dataset.level=current?.error || current?.unsafe || current?.incompatible?'error':current?.readOnly?'locked':current?'active':'';
    const banner=$('#sync-banner');
    let message='', target=projectId;
    if(current) {
      if(current.incompatible) {
        message='项目只读。'+mismatch(current);
      } else if(current.unsafe) {
        message='交接已冻结。请核对中断任务的执行和回滚结果。';
      } else if(current.phase==='draining') {
        message='正在交接，本机暂时只读。'+(current.activity?.waiting?'请处理运行中的审批，或在项目同步中改为立即停止。':'请保持工作站运行。');
      } else if(current.readOnly) {
        message=current.phase==='ready'?'本机只读。接管后才能继续工作。':
          current.phase==='offline'?'暂时无法确认项目归属，本机只读。':
          current.phase==='saving'?status(current)+'，本机暂时只读。':
          `${current.owner || '其他设备'} 正在使用项目，本机只读。`;
      } else if(current.holdQueue) message='任务队列已暂停。确认本机环境和模型设置后，可在项目同步中恢复执行。';
      if(current.request) message+=` ${current.request.deviceName} 已申请${modeText(current.request.mode)}。`;
      if(!current.unsafe && !current.incompatible && (current.error || failure)) message+=' 同步异常，请查看详情。';
    }
    if(!message && !current && projects.length && (!projectId || projects.some(p=>!byId('projects',p.projectId)))) {
      const other=projects.find(p=>!byId('projects',p.projectId)) || projects[0];
      message=`已接入「${other.name}」 · ${status(other)}`;
      target=other.projectId;
    }
    banner.hidden=!message;
    replace(banner,message?`<span>${e(message.trim())}</span>${control('open','查看同步',target)}`:'');
  }
  const activity=p=>p.activity?`执行中 ${p.activity.running}（含待审批 ${p.activity.waiting}） · 排队 ${p.activity.queued}`:'';
  function overview(p) {
    const owner=p.owner?e(p.owner)+(mine(p)?'（本机）':''):p.phase==='ready'?'等待接管':'待确认';
    const request=p.request;
    const warning=p.incompatible?mismatch(p):p.phase==='offline'?'还未确认远端状态。检查网络和本机 Git 凭据后刷新。':'';
    return `<div class="sync-stats">
        <div class="line"><h3>${e(p.name)}</h3><strong class="${p.incompatible?'danger':''}">${e(status(p))}${p.readOnly || p.incompatible?' · 只读':''}</strong></div>
        <div class="sync-repo">${e(p.repo)}</div>
        <dl><dt>本机名称</dt><dd>${e(p.deviceName)}</dd>
          <dt>使用设备</dt><dd>${owner}</dd>
          ${p.owner && p.activity?`<dt>任务状态</dt><dd>${e(activity(p))}</dd>`:''}
          <dt>云端版本</dt><dd>${e(p.version || '尚未保存')}${p.updatedAt?' · '+e(timeOf(p.updatedAt)):''}</dd>
          ${p.studioVersion?`<dt>保存时版本</dt><dd>v${e(p.studioVersion)}${p.minimumStudioVersion?' · 接管至少需要 v'+e(p.minimumStudioVersion):''}</dd>`:''}
          ${p.dataVersion!=null && p.syncVersion!=null?`<dt>交接格式</dt><dd>项目数据 ${e(p.dataVersion)} · 同步协议 ${e(p.syncVersion)}</dd>`:''}
          ${p.lastSeen?`<dt>最近联系</dt><dd>${e(timeOf(p.lastSeen))}</dd>`:''}
          ${p.backupDir?`<dt>本机备份</dt><dd class="sync-repo">${e(p.backupDir)}</dd>`:''}
        </dl>
      </div>
      ${request?`<p class="sync-note">${e(request.deviceName)} 已申请${modeText(request.mode)}。${request.accepted?'使用设备已响应。':'正在等待使用设备响应。'}${request.expiresAt && !request.accepted?'申请有效至 '+e(timeOf(request.expiresAt))+'。':''}
        ${requested(p) && !mine(p)?(p.autoTake?'交接后本机将自动接管。':'交接后请手动接管。'):''}</p>`:''}
      ${warning?`<p class="sync-note danger" role="alert">${e(warning)}</p>`:''}
      ${p.error && p.error!==warning?`<p class="form-error" role="alert">${e(p.error)}</p>`:''}`;
  }
  function controls(p) {
    const id=p.projectId, req=p.request, busy=p.busy || p.phase==='saving';
    const disabled=busy || !!failure || p.phase==='offline';
    const act=(action,text,cls='')=>control(action,text,id,cls,disabled);
    let hint='', actions='';
    if(p.incompatible) {
      hint='请先在工作站设置中检查更新。升级后重新打开项目同步，刷新远端状态。';
      actions=button('update-open','检查工作站更新',id,'primary');
    } else if(p.unsafe && mine(p)) {
      hint='任务停止或回滚结果无法确认。请先检查执行记录和项目文件，避免把不完整的修改交给其他设备。';
      actions=act('resolve','核对并解除冻结','destructive');
    } else if(p.phase==='saving') {
      hint='请等待同步完成，期间请勿修改项目文件。';
    } else if(req || p.phase==='draining') {
      if(req && (mine(p) || requested(p))) {
        if(req.mode!=='stop' || !req.accepted) actions=act('cancel','撤销交接');
        if(req.mode!=='stop') actions+=act('stop','改为立即停止','destructive');
        else if(mine(p) && req.accepted && p.error && p.activity?.running===0) {
          actions=control('exit','退出交接',id,'destructive',busy || !!failure);
        }
      }
      hint=mine(p) && p.activity?.waiting?'当前任务需要审批。可关闭此窗口处理审批，再等待交接完成。':
        '请保持工作站服务运行。交接完成前不要手动修改项目文件。';
    } else if(p.phase==='active') {
      actions=act('save','保存到云端')+act('release','保存并交接','primary');
      if(p.holdQueue) {
        actions+=act('resume','恢复任务队列');
        hint='任务队列已暂停。请先确认本机模型和工具可用，再恢复任务。';
      } else hint='仅保存会保留本机使用权。换设备时请选择「保存并交接」。';
    } else if(p.phase==='remote') {
      if(p.remoteAllowed===false) hint='使用设备未允许远程交接。请在使用设备上保存并交接，或开启远程交接。';
      else {
        actions=act('request','申请交接','primary');
        hint='使用设备需保持工作站运行，才能处理申请。';
      }
    } else if(p.phase==='ready') {
      actions=act('take','同步并接管','primary');
      hint='接管后，本机将使用最新的云端版本。';
    }
    if(p.canRecover && !p.unsafe && !p.incompatible) actions+=act('recover','异常接管','destructive');
    return `${hint?`<p class="muted">${hint}</p>`:''}
      <div class="actions">${actions}${busy?'<small role="status">正在处理…</small>':''}</div>
      <div class="line sync-tools">
        <div class="actions">${control('refresh','刷新远端',id,'small',busy)}
          ${control('options','同步设置',id,'small',busy)}${control('key','查看配对密钥',id,'small',busy)}</div>
        ${id!==projectId && byId('projects',id)?control('switch','打开本地项目',id):''}
      </div>`;
  }
  function panel() {
    const node=$('#sync-panel');
    if(!node) return;
    const id=node.dataset.id, p=find(id), local=byId('projects',id);
    const notice=$('#sync-panel .sync-ok');
    if(notice && node.dataset.phase && node.dataset.phase!==p?.phase) notice.remove();
    node.dataset.phase=p?.phase || '';
    replace($('#sync-overview'),p?overview(p):local?
      `<div class="sync-stats"><h3>${e(local.name)}</h3><p>仅保存在本机。绑定一个全新的 GitHub 私有仓库，即可在其他设备上接管。</p></div>`:
      '<p>使用 GitHub 私有仓库和配对密钥接入另一台工作站上的项目。</p>');
    replace($('#sync-controls'),p?controls(p):local?control('bind','绑定私有仓库',id,'primary',!!failure):'');
    const rest=projects.filter(item=>item!==p);
    replace($('#sync-list'),`<div class="line"><h3>${p?'其他已接入项目':'已接入项目'} · ${rest.length}</h3>
        ${control('join','接入已有项目',id,p||local?'small':'primary')}</div>
      ${rest.map(item=>`<button class="sync-row" type="button" data-action="sync-open" data-id="${e(item.projectId)}">
        <span>${e(item.name)}<small>${e(item.repo)}</small></span>
        <span>${e(status(item))}<small>${e(item.owner || '暂无使用设备')}</small></span>
      </button>`).join('')}
      ${id!==projectId && projectId && !find(projectId)?control('open','返回当前项目 · '+projectName(projectId),projectId,'small quiet'):''}`);
    replace($('#sync-offline'),failure?e(failure)+' '+control('retry','重试'):'');
  }

  async function poll() {
    clearTimeout(timer);
    const n=++seq;
    try {
      const res=await fetch('/api/sync',{cache:'no-store'});
      if(!res.ok) throw new Error();
      const result=await res.json();
      if(!Array.isArray(result.projects)) throw new Error();
      if(n!==seq) return;
      const previous=readOnly(),held=queueHeld();
      deviceId=result.deviceId;
      projects=result.projects;
      failure='';
      if(loaded && (previous!==readOnly() || held!==queueHeld())) draw();
    } catch {
      if(n!==seq) return;
      failure='无法读取同步状态。请确认本地工作站已启动。';
    } finally {
      if(n===seq) {
        header();
        panel();
        timer=setTimeout(poll,$('#sync-root')?3000:12000);
      }
    }
  }
  function show(title,body) {
    modal(title,`<div id="sync-root"><p id="sync-progress" role="status"></p>
      <div class="sync-content">${body}</div></div>`);
    $('#dialog').scrollTop=0;
    progress();
  }
  function progress() {
    const node=$('#sync-progress');
    if(!node) return;
    node.textContent=pending;
    $('#sync-root .sync-content').inert=!!pending;
  }
  function open(id=projectId,notice='') {
    show('项目同步',`<div id="sync-panel" data-id="${e(id)}" class="form">
      <p id="sync-offline" class="form-error" role="alert"></p>
      ${notice?`<p class="sync-ok" role="status">${e(notice)}</p>`:''}
      <section id="sync-overview"></section>
      <section id="sync-controls"></section>
      <p class="form-error sync-error" role="alert"></p>
      <section id="sync-list"></section>
    </div>`);
    panel();
    poll();
  }

  function edit(op,id,title,body,label) {
    show(title,`<form class="form" data-form="sync-${op}" data-id="${e(id)}" autocomplete="off">
      ${body}<p class="form-error sync-error" role="alert"></p>
      <div class="form-foot">${control('open','返回',id,'quiet')}<button class="primary" type="submit">${e(label)}</button></div>
    </form>`);
  }
  const check=(name,text,checked=false,required=false)=>`<label class="choice">
    <input type="checkbox" name="${name}"${checked?' checked':''}${required?' required':''}>${e(text)}</label>`;
  function options(p={}) {
    return `<fieldset><legend>本机设置</legend>
      ${field('自动保存到云端',`<select name="autoSave">
        ${[0,30,60].map(n=>`<option value="${n}" ${n===p.autoSave?'selected':''}>${n?'每 '+n+' 分钟':'仅手动保存'}</option>`).join('')}
      </select>`)}
      ${check('allowRemote','允许已配对设备发起交接',p.allowRemote!==false)}
      <small>开启后，已配对设备可以要求本机等当前任务或队列完成，也可以要求立即停止并交接。</small>
    </fieldset>`;
  }
  function configure(id,join) {
    const repo=field('GitHub 私有仓库',`<input name="repo" required placeholder="owner/repo 或 https://github.com/owner/repo.git" spellcheck="false" autocapitalize="off">`);
    const device=field('本机名称','<input name="deviceName" maxlength="40" required placeholder="例如，家庭工作站">');
    edit(join?'join':'bind',id,join?'接入已有项目':'绑定私有仓库',
      (join?'<p>接入后可以查看使用设备并申请交接。接管时才会下载项目。</p>':
        `<p>将「${e(projectName(id))}」的首个版本保存到全新的空私有仓库。请先等任务结束，确认项目资料、对话和文件中没有不应上传的内容。</p>`)+
      repo+'<small>请先在本机 Git 中保存 GitHub HTTPS 凭据，勿在地址中填写密码或令牌。大文件需安装 Git LFS，并会占用 GitHub 配额。</small>'+device+
      (join?field('配对密钥','<input name="pairingKey" type="password" autocomplete="new-password" required spellcheck="false" placeholder="由原工作站提供">')+
        '<small>在原工作站打开「项目同步 → 查看配对密钥」。只接入你信任的项目。</small>':
        options()+check('confirmed','我已确认这是空的私有仓库，且项目内容可以上传。',false,true)),
      join?'接入项目':'绑定并保存首版');
  }
  function keyView(id,key) {
    show('配对密钥',`<div class="form">
      <div><h3>${e(projectName(id))}</h3><p class="sync-repo">${e(find(id)?.repo)}</p></div>
      <p>在另一台工作站选择「接入已有项目」，填写同一仓库地址并输入此密钥。</p>
      <div class="folder-row"><input id="sync-key" type="password" aria-label="配对密钥" readonly autocomplete="off">
        <div class="actions">${control('reveal','显示')}${control('copy','复制')}</div></div>
      <small>密钥仅交给受信任的设备。请单独妥善保管，不要提交到仓库。</small>
      <p class="form-error sync-error" role="alert"></p>
      <div class="form-foot">${control('open','返回项目同步',id,'primary')}</div></div>`);
    $('#sync-key').value=key;
  }
  const resumeChoice=(checked=false)=>check('autoResume','接管后自动运行排队任务',checked)+
    '<small>建议先核对本机的登录、模型和工具配置，再手动恢复队列。</small>';
  function handoff(p,op,stop=false) {
    const remote=op==='request', title=remote?'申请交接':'保存并交接';
    const choice=`<fieldset class="sync-choices"><legend>如何处理正在执行的任务</legend>
      <label><input type="radio" name="mode" value="wait" checked>
        <span>等待当前任务完成<small>只等正在执行的任务，队列留给接管设备。待审批的操作可能需要在使用设备上确认。</small></span></label>
      <label><input type="radio" name="mode" value="queue">
        <span>等待当前和已排队任务完成<small>继续执行已排队的任务，后续新增的分工留给接管设备。</small></span></label>
      <label><input type="radio" name="mode" value="stop">
        <span>立即停止并交接<small>中断正在执行的任务，未完成的修改可能回滚。</small></span></label></fieldset>`;
    edit(op,p.projectId,stop?'改为立即停止并交接':title,
      `<div><h3>${e(p.name)} · ${e(p.owner || p.deviceName)}</h3><p class="muted">${e(activity(p))}</p></div>`+
      (stop?'<input type="hidden" name="mode" value="stop">':choice)+
      `<div class="sync-note danger" id="sync-stop-warning" ${stop?'':'hidden'}>${check('confirmStop',
        '我确认中断当前任务。未完成的修改可能回滚，停止后无法撤销。',false,stop)}</div>`+
      (remote?`<fieldset><legend>本机接管</legend>
        ${check('autoTake','交接完成后自动同步并接管',!stop || p.autoTake)}
        <div id="sync-resume-choice">${resumeChoice(stop && p.autoResume)}</div></fieldset>`:
        '<small>交接前请保存外部编辑器中的修改。交接期间保持工作站运行，避免改动项目文件。</small>'),
      stop?'确认立即停止':remote?'提交交接申请':'保存并交接');
    const f=$('#sync-root form');
    expect(f,p);
    function update() {
      const warning=$('#sync-stop-warning');
      warning.hidden=f.elements.mode.value!=='stop';
      f.elements.confirmStop.required=!warning.hidden;
      if(warning.hidden) f.elements.confirmStop.checked=false;
      if(remote) {
        const off=!f.elements.autoTake.checked;
        $('#sync-resume-choice').hidden=off;
        f.elements.autoResume.disabled=off;
      }
    }
    f.addEventListener('change',update);
    update();
  }
  function take(p,recover) {
    edit(recover?'recover':'take',p.projectId,recover?'异常接管':'同步并接管',
      `<h3>${e(p.name)} · 云端版本 ${e(p.version)}</h3>
        <p>请先保存本地修改，关闭正在编辑项目的外部程序。接管会将本机项目切换为云端保存的版本。</p>`+
      (recover?`<div class="sync-note danger">「${e(p.owner)}」长时间未响应。异常接管只会恢复最后一次上传的版本，原设备未上传的进度无法带到本机。请先确认原设备已经停止工作。</div>
        ${check('confirmRecover','我已确认原设备停止工作，接受从上次保存的版本接管。',false,true)}`:resumeChoice()),
      recover?'确认异常接管':'同步并接管');
    expect($('#sync-root form'),p);
    $('#sync-root form').dataset.version=String(p.version);
  }
  function resolve(p) {
    edit('resolve',p.projectId,'核对并解除冻结',
      `<h3>${e(p.name)}</h3>
       <p class="sync-note danger">请核对中断的任务是否已停止，检查文件回滚结果并处理残留修改。解除冻结将取消本次交接，任务队列保持暂停。</p>`+
      check('confirmed','我已检查任务停止与文件回滚结果，确认可以继续。',false,true),'确认解除冻结');
    expect($('#sync-root form'),p);
  }
  function exitHandoff(p) {
    edit('cancel',p.projectId,'退出交接',
      `<h3>${e(p.name)}</h3>
       <p class="sync-note danger">停止后未能完成交接。退出交接会保留本机使用权，此前已中断的任务无法恢复。请核对项目文件和执行记录。</p>`,
      '确认退出交接');
    expect($('#sync-root form'),p);
  }
  // Use the exact device, request and ownership period shown at confirmation time.
  const expected=p=>({expectedOwnerId:p.ownerId || '',expectedRequestId:p.request?.id || '',expectedLease:p.lease || ''});
  function expect(f,p) {
    Object.assign(f.dataset,expected(p));
  }

  const verbs={bind:'绑定仓库并保存首版',join:'接入项目',refresh:'刷新远端状态',save:'保存到云端',
    release:'准备交接',request:'提交申请',cancel:'撤销交接',showKey:'读取配对密钥',options:'更新设置',
    take:'接管项目',recover:'恢复上次保存的版本',resume:'恢复任务队列',resolve:'解除冻结'};
  const done={join:'项目已接入。请查看使用设备，再决定何时接管。',refresh:'已刷新远端状态。',save:'项目已保存到云端。',
    request:'交接申请已提交。',cancel:'已撤销交接。',options:'已保存本机同步设置。',resume:'任务队列已恢复。',resolve:'已解除冻结。'};
  function switchTo(id) {
    if(!byId('projects',id)) throw new Error('尚未读取到本机项目，请稍后刷新。');
    if(id!==projectId) {
      projectId=id;
      workerId=taskId=meetingId='';
    }
    $('#dialog').close();
    draw();
  }
  async function run(op,fields) {
    if(pending) return;
    const root=$('#sync-root'), error=root.querySelector('.sync-error');
    error.textContent='';
    pending='正在'+verbs[op]+'…';
    progress();
    try {
      const result=await requestAction('sync.'+op,fields);
      const id=result.projectId || fields.projectId;
      await Promise.all([poll(),refresh(true)]);
      const message=done[op] || (op==='release'?(find(id)?.phase==='ready'?'项目已交接。':'已启动交接，请保持工作站运行。'):
        op==='bind'?'已绑定。可在项目同步中查看配对密钥。':'已接管项目。');
      if(!root.isConnected || !$('#dialog').open) {
        if(op!=='showKey') say(message);
        return;
      }
      if(result.pairingKey) keyView(id,result.pairingKey);
      else if(op==='take'||op==='recover') {
        switchTo(id);
        say(message);
      } else open(id,message);
    } catch(err) {
      const message=err instanceof TypeError?'连接中断，无法确认操作结果。请恢复连接并刷新状态后再决定是否重试。':err.message;
      if(root.isConnected) {
        error.textContent=message;
        if(err.code==='INCOMPATIBLE_VERSION') {
          error.insertAdjacentHTML('beforeend',' '+button('update-open','检查工作站更新',fields.projectId || ''));
        }
        error.scrollIntoView?.({block:'nearest'});
      }
      else say(message,true);
      poll();
    } finally {
      pending='';
      progress();
    }
  }
  function click(action,id,el) {
    if(pending && action!=='sync-open') return;
    const p=find(id);
    switch(action) {
      case 'sync-open':return open(id || projectId || projects[0]?.projectId || '');
      case 'sync-retry':return poll();
      case 'sync-switch':return switchTo(id);
      case 'sync-bind':return configure(id,false);
      case 'sync-join':return configure(id || projectId,true);
      case 'sync-reveal': {
        const key=$('#sync-key');
        key.type=key.type==='password'?'text':'password';
        el.textContent=key.type==='password'?'显示':'隐藏';
        return;
      }
      case 'sync-copy': {
        const key=$('#sync-key');
        const fallback=()=>{
          if(!key.isConnected) return;
          key.focus();
          key.select();
          $('#sync-root .sync-error').textContent='无法自动复制，请显示密钥后手动复制。';
        };
        if(!navigator.clipboard) return fallback();
        return navigator.clipboard.writeText(key.value).then(()=>{el.textContent='已复制';},fallback);
      }
    }
    if(!p) return open(projectId);
    switch(action) {
      case 'sync-options':return edit('options',id,'同步设置',`<h3>${e(p.name)} · ${e(p.deviceName)}</h3>`+options(p),'保存设置');
      case 'sync-request':return handoff(p,'request');
      case 'sync-release':return handoff(p,'release');
      case 'sync-stop':return handoff(p,mine(p)?'release':'request',true);
      case 'sync-take':return take(p,false);
      case 'sync-recover':return take(p,true);
      case 'sync-resolve':return resolve(p);
      case 'sync-exit':return exitHandoff(p);
      case 'sync-key':return run('showKey',{projectId:id});
      case 'sync-cancel':case 'sync-resume':case 'sync-save':
        return run(action.slice(5),{projectId:id,...expected(p)});
      case 'sync-refresh':return run('refresh',{projectId:id});
    }
  }
  function submit(f,fd) {
    const op=f.dataset.form.slice(5), id=f.dataset.id, p=find(id);
    const text=k=>String(fd.get(k)||'').trim();
    const args=op==='join'?{}:{projectId:id};
    if(op==='bind' || op==='join') {
      args.repo=text('repo');
      args.deviceName=text('deviceName');
      if(!args.deviceName) throw new Error('请填写本机名称。');
      if(!/^(?:https:\/\/github\.com\/)?[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+\/?$/.test(args.repo)) {
        throw new Error('请输入 owner/repo 或 GitHub HTTPS 仓库地址，请勿包含令牌或其他参数。');
      }
      if(op==='join') args.pairingKey=text('pairingKey');
    }
    if(op==='bind' || op==='options') {
      args.autoSave=Number(text('autoSave'));
      args.allowRemote=fd.has('allowRemote');
    }
    if('expectedOwnerId' in f.dataset) {
      if(p?.incompatible) throw new Error(mismatch(p));
      if(!p || Object.entries(expected(p)).some(([k,v])=>v!==f.dataset[k]) ||
        ('version' in f.dataset && f.dataset.version!==String(p.version))) {
        throw new Error('交接状态已变化，请返回项目同步重新确认。');
      }
      Object.assign(args,expected(p));
    }
    if(op==='resolve') args.confirmed=fd.has('confirmed');
    if(op==='release' || op==='request') args.mode=text('mode');
    if(op==='request') args.autoTake=fd.has('autoTake');
    if(['take','recover','request'].includes(op)) args.autoResume=fd.has('autoResume') && (op!=='request' || args.autoTake);
    return run(op,args);
  }
  document.addEventListener('DOMContentLoaded',poll);
  return {click,submit,header,readOnly,queueHeld};
})();

'use strict';

const peopleUI = (() => {
  const project=()=>byId('projects',projectId);
  const pending=()=>projectRows('policies').filter(p=>p.status==='pending').length;
  const memoryRows=workerId=>projectRows('memories').filter(m=>!m.deleted && (!workerId || m.workerId===workerId));
  const pendingMemories=workerId=>memoryRows(workerId).filter(m=>m.status==='pending').length;
  const profileFields={role:'岗位职责',skills:'专业能力',boundaries:'职责边界与禁止操作',assistance:'协作规则',standards:'交付标准',rules:'工作规范'};
  const settings={autoRoute:'自动识别用户意图',autoLink:'自动关联历史任务',autoSummary:'自动整理任务摘要',autoArchive:'自动归档已完成任务'};
  const kinds={experience:'工作经验',lesson:'错误教训',preference:'个人偏好'};
  const categories={rules:'通用规范',technical:'技术标准',art:'美术风格',workflow:'工作流程',decisions:'项目决策'};
  const policyStates={pending:'待审批',approved:'生效中',rejected:'已拒绝',superseded:'旧版本',retired:'已废除'};
  const operations={create:'新增',edit:'修订',retire:'废除'};
  const options=(values,value)=>Object.entries(values).map(([id,label])=>
    `<option value="${e(id)}"${id===value?' selected':''}>${e(label)}</option>`).join('');
  const ident=id=>`data-id="${e(id)}"`;
  const read=(f,key)=>f.elements.namedItem(key)?.value?.trim() || '';
  const fields=(f,dictionary)=>Object.fromEntries(Object.keys(dictionary).map(k=>[k,read(f,k)]));
  const missing=key=>{throw new Error(key+'已变更，请重新打开。');};
  const person=id=>selected('workers',id) || missing('员工');
  const note=message=>`<p class="people-note">${e(message)}</p>`;
  const back=(action,label,id='')=>button(action,'‹ '+label,id,'small quiet');
  const titleField=record=>field('标题',`<input name="title" required maxlength="120" placeholder="简短概括这条内容" value="${e(record?.title)}">`);
  const contentField=(record,max=3000)=>field('内容',`<textarea name="content" required rows="6" maxlength="${max}" placeholder="写下适用情况和具体做法">${e(record?.content)}</textarea>`);
  function open(title,body) {
    modal(title,`<div class="people">${body}</div>`);
    $('#dialog').scrollTop=0;
  }
  function edit(title,type,body,label,id='',extra='') {
    open(title,form(type,body,label,`${ident(id)} ${extra}`));
  }
  function showError(target,error) {
    const box=target.closest('.people')?.querySelector('.form-error');
    if (!box) throw error;
    box.textContent=error.message;
    box.scrollIntoView({block:'nearest'});
  }
  function chooseWorker(id) {
    workerId=id;
    sessionStorage.setItem('alaya.worker.'+projectId,id);
  }

  // Template records are copied into an employee. A template never assigns PM permissions.
  const templateOptions=id=>list('templates').map(t=>
    `<option value="${e(t.id)}"${id===t.id?' selected':''}>${e(t.name)}</option>`).join('');
  function experienceChoices(template) {
    if(!template?.experience?.length) return '';
    return `<fieldset class="people-checks"><legend>交接模板经验</legend>
      <small>仅交接你勾选的内容。修改岗位时会保留员工原有记忆。</small>
      ${template.experience.map(item=>`<label><input type="checkbox" name="experienceIds" value="${e(item.id)}">
        <span><strong>${e(item.title)}</strong><span class="copy">${e(item.content)}</span></span></label>`).join('')}</fieldset>`;
  }
  function roleDetails(record={},template,canGenerate=true) {
    const advanced=Object.entries(profileFields).slice(1).map(([key,label])=>field(label,
      `<textarea name="${key}" rows="2" maxlength="3000" placeholder="选填">${e(record[key])}</textarea>`)).join('');
    return `<div class="people-stack" data-role-fields>
      ${template?'':field('岗位名称',`<input name="templateName" maxlength="60" placeholder="例如，关卡设计师" value="${e(record.templateName)}">`)}
      ${field('岗位职责',`<textarea name="role" rows="2" required maxlength="1200" placeholder="这位员工负责什么？">${e(record.role)}</textarea>`)}
      <div class="people-actions">
        <details class="people-expand">
          <summary>完整岗位说明书</summary>
          <div class="people-stack">${advanced}
            <small>岗位约定用于引导员工，文件和工具权限由工作站与驱动控制。</small>
          </div>
        </details>
        ${canGenerate?button('profile-generate','AI 生成职责','','small quiet'):''}
      </div>
      <div class="people-draft" role="status"></div>
      ${experienceChoices(template)}
    </div>`;
  }
  function profileEditor(record,canGenerate=true) {
    const template=byId('templates',record?.templateId);
    return `<div class="people-stack" data-profile>
      ${field('岗位模板',`<select name="templateId">${templateOptions(template?.id)}<option value=""${template?'':' selected'}>自定义岗位</option></select>`)}
      ${roleDetails(record,template,canGenerate)}
      <details class="people-expand people-save"><summary>另存为岗位模板</summary>
        <small>工作站内所有项目都可使用。只保存岗位说明书，经验需单独交接。</small>
        <div class="folder-row"><input name="saveName" aria-label="新模板名称" placeholder="新模板名称" maxlength="60">
          ${button('profile-save-template','保存为模板')}</div>
        <small role="status"></small>
      </details>
    </div>`;
  }
  function profileValues(f) {
    return {...fields(f,profileFields),templateName:read(f,'templateName'),templateId:read(f,'templateId'),
      experienceIds:new FormData(f).getAll('experienceIds')};
  }
  function workerFields(pm) {
    const engine=pm&&!data.availability?.codex?(data.availability?.gemini?'gemini':'deepseek'):'codex';
    const t=pm?list('templates')[0]:list('templates').find(t=>t.builtin && /游戏程序/.test(t.name));
    return `<div class="people-stack worker-details">
        ${field(pm?'项目经理姓名':'员工姓名',`<input name="${pm?'pmName':'name'}" required maxlength="60" placeholder="输入姓名">`)}
        ${profileEditor(t && {...t,templateId:t.id},!pm)}
      </div>
      ${modelFields(engine)}`;
  }
  function workerValues(f,pm=false) {
    return {name:read(f,pm?'pmName':'name'),...profileValues(f),...workerSettings(f)};
  }
  function editProfile(id) {
    const w=person(id);
    edit('岗位说明书','worker-profile',`<strong>${e(employeeLabel(w))}</strong>`+
      note('选择其他模板会替换下方的岗位说明。调整岗位不会改变 PM 身份。')+profileEditor(w),'保存岗位',id);
  }
  async function saveTemplate(el) {
    const f=el.form, name=read(f,'saveName');
    if(!name) throw new Error('请填写新模板名称。');
    if(!read(f,'role')) throw new Error('请填写岗位职责。');
    const saved=await post('template.save',{name,...fields(f,profileFields)});
    if(!el.isConnected) return;
    const select=f.elements.templateId, selected=select.value;
    select.innerHTML=templateOptions(selected)+`<option value=""${selected?'':' selected'}>自定义岗位</option>`;
    el.closest('details').querySelector('[role=status]').textContent=`已保存「${saved.name || name}」，可在岗位模板中查看。`;
    f.elements.saveName.value='';
  }
  async function generate(el) {
    const f=el.form, box=f.querySelector('.people-draft');
    const role=read(f,'templateName') || byId('templates',read(f,'templateId'))?.name || read(f,'role');
    if(!role) throw new Error('请先选择岗位模板或填写岗位名称。');
    el.disabled=true;
    try {
      const job=await post('profile.generate',{projectId,role:role.slice(0,200)});
      // The shared state refresh advances the job without an extra inference.
      while(box.isConnected) {
        const run=runFor(job.id);
        if(!run || activeRun(run)) {
          box.textContent=`已交给 PM，${run?.status==='running'?'正在生成':'排队中'}。关闭窗口后可到 PM 工位查看。`;
          await new Promise(resolve=>setTimeout(resolve,900));
          continue;
        }
        if(run.status!=='completed') throw new Error(run.error || '生成未完成，请到 PM 工位查看。');
        const text=list('messages').find(m=>m.runId===run.id && m.role==='assistant')?.content;
        if(!text) throw new Error('未找到岗位说明，请到 PM 工位查看。');
        let draft;
        try { draft=JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi,'')); } catch {}
        if(typeof draft?.role!=='string') draft={role:text};
        const draftKeys=Object.keys(profileFields).filter(k=>typeof draft[k]==='string');
        box.innerHTML=`<strong>PM 草稿</strong><p class="copy">${draftKeys.map(k=>`${profileFields[k]}\n${e(draft[k])}`).join('\n\n')}</p>
           <button type="button" class="small">采用草稿</button>`;
        box.querySelector('button').addEventListener('click',()=>{
          for(const k of draftKeys) f.elements[k].value=draft[k];
          f.querySelector('[data-role-fields] details').open=true;
          box.replaceChildren();
        });
        return;
      }
    } catch(error) {
      box.textContent=error.message;
    } finally { el.disabled=false; }
  }

  // Both steps share a form so returning to edit the project keeps model options intact.
  const projectFields=p=>field('项目名称',`<input name="name" required maxlength="80" placeholder="例如，星港物语" value="${e(p?.name)}">`)+
    field('项目描述',`<textarea name="description" rows="2" maxlength="4000" placeholder="游戏类型、平台和本阶段目标（选填）">${e(p?.description)}</textarea>`);
  function waveControls(p) {
    if(!data.capabilities?.defaultMaxWaves) return '';
    const limit=p?.settings?.maxWaves ?? data.capabilities.defaultMaxWaves;
    const unlimited=p?.settings?.unlimitedWaves;
    return `<fieldset><legend>自动协作</legend>
      <div class="field"><label for="wave-limit">PM 协调轮次上限</label>
      <input type="number" name="maxWaves" id="wave-limit" min="1" max="9007199254740991" step="1" required value="${e(limit)}"${unlimited?' disabled':''}></div>
      <label class="choice"><input type="checkbox" name="unlimitedWaves"${unlimited?' checked':''}>不设上限</label>
      <small>每次新要求重新计数，多人并行算一轮。不设上限时仍会检测重复派工和成果停滞，暂停时保留已有成果。</small>
    </fieldset>`;
  }
  function waveValues(f) {
    if(!f.elements.maxWaves) return {};
    const unlimitedWaves=f.elements.unlimitedWaves.checked;
    const maxWaves=f.elements.maxWaves.valueAsNumber;
    if(!Number.isSafeInteger(maxWaves) || maxWaves<1) {
      if(unlimitedWaves) return {unlimitedWaves};
      throw new Error('协作轮次上限必须是正整数');
    }
    return {maxWaves,unlimitedWaves};
  }
  function workspaceChoice(p) {
    const supported=data.capabilities?.sharedWorkspace===true;
    const hint=supported
      ? '正式任务各自在独立副本中执行，完成后合入 <code>Shared/Workspace</code>。请勿同时手动编辑。日常沟通和 PM 协调仍使用个人工位。'
      : '当前服务尚不支持此设置。请等运行中的任务结束后重启工作站。';
    return `<fieldset><legend>任务目录</legend>
      <label class="choice"><input type="checkbox" name="sharedWorkspace" aria-describedby="shared-workspace-hint"${p?.settings?.sharedWorkspace===true?' checked':''}${supported?'':' disabled'}>正式任务使用共享工作区</label>
      <small id="shared-workspace-hint">${hint}</small>
    </fieldset>`;
  }
  function createProject() {
    edit('新建本地项目','project',`<ol class="people-steps">
        <li aria-current="step">项目资料</li><li>设置主 AI</li>
      </ol>
      <fieldset class="people-step">${projectFields()}
        <div class="field"><label for="base-dir">项目存放位置</label>
          <div class="folder-row">
            <input id="base-dir" name="baseDir" placeholder="${e(data.projectsRoot || 'Projects')}" spellcheck="false" autocomplete="off" aria-describedby="folder-hint">
            ${button('folder-pick','选择文件夹')}
          </div>
          <small id="folder-hint">留空使用默认位置，也可以填写绝对路径。工作站会在其中新建以项目 UUID 命名的文件夹。</small>
        </div>
        ${workspaceChoice()}${waveControls()}
      </fieldset>
      <fieldset class="people-step" disabled hidden>
        <p class="people-note">为「<strong data-project-name></strong>」设置主 AI，直接与你对话。它也兼任首任项目经理，只有发起多人自动协作时才负责调度。</p>
        ${workerFields(true)}
      </fieldset>`,'下一步');
  }
  function step(f,index) {
    f.querySelector('.form-error').textContent='';
    f.querySelector('[data-project-name]').textContent=read(f,'name');
    f.querySelectorAll('.people-step').forEach((el,i)=>{el.disabled=el.hidden=index!==i;});
    f.querySelectorAll('.people-steps li').forEach((el,i)=>i===index?el.setAttribute('aria-current','step'):el.removeAttribute('aria-current'));
    const prev=f.querySelector('.form-foot button');
    prev.dataset.action=index?'project-back':'modal-close';
    prev.textContent=index?'上一步':'取消';
    f.querySelector('[type=submit]').textContent=index?'创建项目':'下一步';
    $('#dialog').scrollTop=0;
    f.elements[index?'pmName':'name'].focus({preventScroll:true});
  }
  function pmOptions(current,all) {
    return all.map(w=>`<option value="${e(w.id)}"${w.id===current?' selected':driverReady(w)?'':' disabled'}>
      ${e(employeeLabel(w))} · ${e(workerDriver(w))}${driverReady(w)?'':'（未就绪）'}</option>`).join('');
  }
  function handover() {
    const count=projectRows('tasks').filter(t=>t.mode==='managed' && !['completed','cancelled'].includes(t.status)).length;
    const rooms=projectRows('meetings').filter(m=>m.mode==='collaboration' && m.status!=='completed').length;
    return note(`新 PM 将接管 ${count} 项委托和 ${rooms} 场协作会议。保留项目规范和决策，个人聊天及密钥不交接。`);
  }
  function projectValues(f) {
    return {projectId,name:read(f,'name'),description:read(f,'description'),pmId:read(f,'pmId'),
      settings:{...waveValues(f),...Object.fromEntries([...Object.keys(settings),'sharedWorkspace'].map(k=>[k,f.elements[k].checked]))}};
  }
  let unsavedSettings;
  $('#dialog').addEventListener('close',()=>{ unsavedSettings=undefined; });
  function configure() {
    const p=unsavedSettings?.projectId===projectId?{...project(),...unsavedSettings}:project();
    const log=sortRecent(projectRows('handovers'));
    edit('项目设置','project-settings',`<div class="line">
      <div class="actions">${button('project-rules','项目规范'+(pending()?` · ${pending()} 待审批`:''))}
        ${button('project-memories','员工记忆'+(pendingMemories()?` · ${pendingMemories()} 待确认`:''))}${button('role-templates','岗位模板')}</div>
      ${button('project-folder','打开项目文件夹','','small quiet')}</div>
      ${projectFields(p)}
      ${workspaceChoice(p)}${waveControls(p)}
      ${field('项目经理（PM）',`<select name="pmId" required>${pmOptions(p.pmId,workers())}</select>`)}
      <div data-transfer ${p.pmId===project().pmId?'hidden':''}>${handover()}</div>
      ${p.blockedReason?`<div class="people-note alert">${e(p.blockedReason)} ${button('worker-configure','设置 PM 模型',project().pmId)}</div>`:
        '<small>更换 PM 将交接管理工作，原 PM 保留岗位并继续在职。</small>'}
      ${log.length?`<details class="people-expand"><summary>历次 PM 交接（${log.length}）</summary>
        ${log.map(r=>`<p class="copy">${e(timeOf(r.createdAt))} · ${e(employeeLabel(person(r.fromId)))} → ${e(employeeLabel(person(r.toId)))}</p>`).join('')}</details>`:''}
      <fieldset><legend>智能调度</legend><div class="people-flags">
        ${Object.entries(settings).map(([key,label])=>`<label class="choice">
          <input type="checkbox" name="${key}"${p.settings?.[key]===false?'':' checked'}>${label}</label>`).join('')}
      </div></fieldset>`,'保存设置');
  }
  function dismiss(id) {
    const w=person(id), pm=project().pmId===id;
    if(w.dismissedAt || w.dismissBlockedReason) throw new Error(w.dismissBlockedReason || '该员工已离职。');
    const eligible=workers().filter(member=>member.id!==id);
    const summary=`<p>将 <strong>${e(employeeLabel(w))}</strong> 移出项目。离职后保留聊天记录和交付文件。</p>`;
    if(pm && !eligible.some(driverReady)) {
      open('项目经理离职交接',`<div class="people-stack">${summary}${note('当前没有已就绪的接任人。请先添加一名员工，或配置其他在岗员工的模型。')}
        <div class="form-foot">${button('modal-close','取消')}${button('worker-new','添加员工','','primary')}</div></div>`);
      return;
    }
    edit(pm?'项目经理离职交接':'确认裁员','worker-dismiss',summary+(pm?
      field('指定接任员工',`<select name="successorId" required><option value="">请选择接任员工</option>${pmOptions('',eligible)}</select>`)+handover():''),
      pm?'确认交接并裁员':'确认裁员',id);
  }

  const memory=id=>selected('memories',id) || missing('工作记忆');
  const policy=id=>selected('policies',id) || missing('项目规范');
  const template=id=>byId('templates',id) || missing('岗位模板');
  const viewRecord=record=>`<h3>${e(record.title)}</h3><p class="copy">${e(record.content)}</p>`;
  const article=(kind,meta,body,controls='')=>`<article class="entry" data-type="${e(kind)}">
    <div class="people-meta">${meta}</div>${body}${controls?`<div class="actions">${controls}</div>`:''}</article>`;
  function library(title,controls,description,filters,rows) {
    open(title,`<div class="people-stack">${controls}${note(description)}
      <div class="people-search">
        <input name="query" type="search" aria-label="搜索${e(title)}" placeholder="搜索标题和内容">
        <select name="kindFilter" aria-label="筛选记录"><option value="">全部</option>${options(filters)}</select>
      </div>
      <p role="alert" class="form-error"></p>
      <section class="people-list">${rows.join('')}<p class="people-empty" ${rows.length?'hidden':''}>${rows.length?'没有匹配的记录':'暂无记录'}</p></section>
    </div>`);
  }
  function search(box) {
    const query=box.querySelector('[name=query]').value.trim().toLowerCase();
    const filter=box.querySelector('[name=kindFilter]').value;
    let count=0;
    for(const row of box.querySelectorAll('article[data-type]')) {
      row.hidden=(!!filter && row.dataset.type!==filter) || !row.textContent.toLowerCase().includes(query);
      if(!row.hidden) count++;
    }
    for(const group of box.querySelectorAll('.memory-group')) {
      const visible=group.querySelectorAll('article:not([hidden])').length;
      group.hidden=!visible;
      group.querySelector('[data-count]').textContent=String(visible);
    }
    box.querySelector('.people-empty').hidden=count>0;
  }
  function memorySource(m) {
    if(m.source!=='auto') return '';
    const run=byId('runs',m.runId);
    const origin=selected('tasks',m.taskId)?.title || selected('meetings',m.roomId)?.title ||
      (run?.projectId===projectId && run.workerId===m.workerId && run.displayPrompt);
    const original=m.original;
    return `<details class="memory-source"><summary>查看来源</summary>
      <p class="copy">${e(origin || '员工执行记录')} · ${e(timeOf(m.createdAt))}</p>
      ${m.runId?`<small>运行编号 ${e(m.runId)}</small>`:''}
      ${m.reviewedBy==='split'?'<p>原消息已转为探索，这条建议已自动撤回。</p>':
        m.reviewedAt?`<p>你于 ${e(timeOf(m.reviewedAt))} ${m.status==='rejected'?'拒绝':'采纳'}了建议</p>`:''}
      ${original && (original.kind!==m.kind || original.title!==m.title || original.content!==m.content)?
        `<div class="people-lesson">原建议 · ${e(kinds[original.kind])}${viewRecord(original)}</div>`:''}
    </details>`;
  }
  function memoryCard(m,projectView) {
    const w=byId('workers',m.workerId), available=w?.projectId===projectId;
    const from={manual:'手动添加',auto:m.status?'员工提议':'原有经验',inherited:'模板交接'};
    const meta=[available?employeeLabel(w):'原员工已移除',kinds[m.kind],from[m.source],timeOf(m.updatedAt||m.createdAt)];
    let actions='';
    if(m.status==='pending') {
      const scope=projectView?'data-scope="project"':'';
      if(available && !w.dismissedAt) actions=button('memory-review','审阅并采纳',m.id,'small primary',scope);
      else actions='<small>员工已离职或已移除，无法采纳</small>';
      actions+=button('memory-reject','拒绝',m.id,'small',scope);
    } else if(available && projectView) {
      actions=button('worker-memory','查看员工记忆',m.workerId);
    } else if(available) {
      if(m.status!=='rejected') {
        if(!w.dismissedAt) actions=button('memory-edit','编辑',m.id)+button('policy-from-memory','申请为项目规范',m.id);
        actions+=button('memory-share','交接到模板',m.id);
      }
      actions+=button('memory-delete','删除',m.id,'small quiet destructive');
    }
    return article(m.kind,e(meta.filter(Boolean).join(' · ')),viewRecord(m)+memorySource(m),actions);
  }
  function memories(id) {
    const w=id?person(id):null;
    const all=sortRecent(memoryRows(id));
    const groups=[];
    for(const [state,label] of [['pending','待确认'],['approved','已生效'],['rejected','已拒绝']]) {
      const rows=all.filter(m=>(m.status??'approved')===state);
      if(!rows.length) continue;
      groups.push(`<section class="memory-group" data-status="${state}">
        <h3>${label} <span class="badge ${state==='pending'?'attention':''}" data-count>${rows.length}</span></h3>
        ${rows.map(m=>memoryCard(m,!w)).join('')}</section>`);
    }
    const controls=w?`<strong>${e(employeeLabel(w))}</strong>${w.dismissedAt?'':button('memory-new','＋ 添加记忆',id,'small primary')}`:
      back('project-settings','项目设置')+button('project-rules','项目规范');
    library(w?'工作记忆':'员工记忆',`<div class="line">${controls}</div>`,
      '员工提议的记忆由你确认后才生效，仅供该员工参考。待确认和已拒绝的建议只保留在本机。手动添加的记忆立即生效。',kinds,groups);
  }
  function reviewMemory(m,approve,projectView) {
    const goBack=projectView?back('project-memories','员工记忆'):back('worker-memory','工作记忆',m.workerId);
    const w=byId('workers',m.workerId);
    const actor=w?.projectId===projectId?employeeLabel(w):'已移除的员工';
    const body=approve?note(`确认后，${actor} 可在后续工作中参考以下内容。你可以先修订再采纳。`)+
      field('分类',`<select name="kind">${options(kinds,m.kind)}</select>`)+titleField(m)+contentField(m):
      note(`拒绝后，${actor} 不会使用这条建议。你仍可在本机查看记录。`)+viewRecord(m);
    edit(approve?'审阅个人记忆':'拒绝记忆建议',approve?'memory-review':'memory-reject',
      `<div>${goBack}</div>`+body+memorySource(m),approve?'采纳并生效':'确认拒绝',m.id,
      `data-worker="${e(m.workerId)}" data-scope="${projectView?'project':'worker'}"`);
  }
  function editMemory(w,m) {
    edit(m?'编辑工作记忆':'添加工作记忆','memory-edit',
      `<div>${back('worker-memory','工作记忆',w.id)}</div>`+
      field('分类',`<select name="kind">${options(kinds,m?.kind)}</select>`)+titleField(m)+contentField(m),
      '保存记忆',m?.id,`data-worker="${e(w.id)}"`);
  }
  function share(record,fromPolicy) {
    const role=byId('workers',record.workerId)?.templateId;
    const goBack=fromPolicy?back('project-rules','项目规范'):back('worker-memory','工作记忆',record.workerId);
    edit('交接到岗位模板','memory-share',`<div>${goBack}</div>
      ${note('下列文字将供整个工作站的项目选用。请删除项目专属信息、隐私和密钥。其他记忆不会随之交接。')}
      ${field('接收模板',`<select name="templateId" required><option value="">选择岗位模板</option>${templateOptions(role)}</select>`)}
      ${titleField(record)}${contentField(record)}
      <small>内容限 3000 字。这里保存一份副本，需在员工的岗位说明书中勾选才会交接给该员工。</small>`,
      '确认交接',record.id,`data-source="${fromPolicy?'policy':'memory'}"`);
  }
  function templates() {
    const rows=list('templates').map(t=>{
      const description=`<h3>${e(t.name)}</h3><p class="copy">${e(t.role)}</p>
        <details><summary>完整岗位说明书</summary>
        ${Object.entries(profileFields).slice(1).filter(([key])=>t[key]).map(([key,label])=>`<p class="copy"><strong>${label}</strong><br>${e(t[key])}</p>`).join('')}</details>`;
      const experience=t.experience.map(x=>`<div class="people-lesson">${viewRecord(x)}${button('template-drop','移除经验',x.id,'small quiet destructive',`data-template="${e(t.id)}"`)}</div>`).join('');
      return article(t.builtin?'builtin':'custom',`${t.builtin?'预设模板':'自定义模板'} · ${t.experience.length} 条可交接经验`,
        description+experience,t.builtin?'':button('template-delete','删除模板',t.id,'small quiet destructive'));
    });
    library('岗位模板',`<div class="line">${back('project-settings','项目设置')}${button('template-new','＋ 新建模板','','small primary')}</div>`,
      '工作站内所有项目共用。可从员工的工作记忆或已生效的项目规范中，手动挑选经验交接到模板。',{builtin:'预设模板',custom:'自定义模板'},rows);
  }
  function policies() {
    const all=sortRecent(projectRows('policies')).sort((a,b)=>Number(b.status==='pending')-Number(a.status==='pending'));
    const rows=all.map(r=>{
      const state=r.status, reviewing=state==='pending', live=state==='approved';
      const actor=r.workerId?employeeLabel(byId('workers',r.workerId)):'你';
      const meta=`<span class="badge ${reviewing?'attention':live?'active':''}">${policyStates[state]}</span> ${operations[r.operation]} · ${categories[r.category]} · v${e(r.version)} · ${e(actor)} · ${e(timeOf(r.createdAt))}`;
      const previous=byId('policies',r.previousId);
      let body=viewRecord(r);
      if(previous && r.operation!=='retire') body+=`<details><summary>查看上一版</summary>${viewRecord(previous)}</details>`;
      if(r.reviewedBy==='split') body+='<small>原消息已转为探索，这条申请已自动撤回。</small>';
      else if(r.reviewedAt) body+=`<small>你于 ${e(timeOf(r.reviewedAt))} ${state==='rejected'?'拒绝':'批准'}了申请</small>`;
      if(r.original && (r.original.content!==r.content || r.original.title!==r.title)) body+=`<details><summary>查看原申请</summary>${viewRecord(r.original)}</details>`;
      let controls='';
      if(reviewing) controls=button('policy-review',r.operation==='retire'?'审批废除':'审阅并批准',r.id,'small primary')+button('policy-reject','拒绝',r.id);
      if(live) controls=(all.some(x=>x.status==='pending' && x.previousId===r.id)?'<small>已有变更申请</small>':
        button('policy-edit','申请修订',r.id)+button('policy-retire','申请废除',r.id,'small quiet destructive'))+
        button('policy-share','交接到模板',r.id);
      return article(state,meta,body,controls);
    });
    library('项目规范',`<div class="line">${back('project-settings','项目设置')}${button('policy-new','＋ 提议规范','','small primary')}</div>`,
      `${project().name} · ${pending()} 条待审批。只有经你批准的规范及变更才对项目生效。`,policyStates,rows);
  }
  function propose(record,source,operation='create') {
    const fromMemory=source==='memory', review=source==='review', retire=operation==='retire';
    const goBack=fromMemory?back('worker-memory','工作记忆',record.workerId):back('project-rules','项目规范');
    const body=retire?`<p>批准后将停止应用以下规范，历史版本保留。</p><div>${viewRecord(record)}</div>`:
      field('规范分类',`<select name="category">${options(categories,record?.category)}</select>`)+titleField(record)+contentField(record,6000);
    edit(review?'审批项目规范':operations[operation]+'项目规范','policy-edit',
      `<div>${goBack}</div>`+note(review?'核对以下内容，批准后在当前项目生效。':'提交后可在项目规范中审阅和批准。')+body,
      review?(retire?'批准废除':'批准并生效'):'提交审批',record?.id,`data-source="${source}" data-op="${operation}"`);
  }
  function confirmRemoval(title,body,type,id,extra='') {
    edit(title,type,body,'确认'+title,id,extra);
  }

  $('#dialog').addEventListener('input',({target})=>{
    if(target.matches('.people [name=query],.people [name=kindFilter]')) search(target.closest('.people'));
  });
  $('#dialog').addEventListener('change',({target})=>{
    if(target.name==='unlimitedWaves') target.form.elements.maxWaves.disabled=target.checked;
    if(target.matches('.people [name=pmId]')) {
      target.form.querySelector('[data-transfer]').hidden=target.value===project().pmId;
    }
    if(target.matches('[data-profile] [name=templateId]')) {
      const t=byId('templates',target.value);
      target.form.querySelector('[data-role-fields]').outerHTML=roleDetails(t,t,target.form.dataset.form!=='project');
    }
  });
  async function click(action,id,el) {
    try {
      if(el?.form?.dataset.form==='project-settings' && ['role-templates','project-rules','project-memories'].includes(action)) unsavedSettings=projectValues(el.form);
      switch(action) {
        case 'project-new': createProject();break;
        case 'project-back': step(el.form,0);break;
        case 'project-settings': configure();break;
        case 'worker-new': edit('添加项目员工','worker',workerFields(false),'添加员工');break;
        case 'worker-profile': editProfile(id);break;
        case 'worker-dismiss': dismiss(id);break;
        case 'profile-save-template': await saveTemplate(el);break;
        case 'profile-generate': await generate(el);break;
        case 'worker-memory': memories(id);break;
        case 'project-memories': memories();break;
        case 'memory-review':
        case 'memory-reject': reviewMemory(memory(id),action==='memory-review',el.dataset.scope==='project');break;
        case 'memory-new': editMemory(person(id));break;
        case 'memory-edit': editMemory(person(memory(id).workerId),memory(id));break;
        case 'memory-share': share(memory(id),false);break;
        case 'memory-delete':
          confirmRemoval('删除记忆',viewRecord(memory(id)),'memory-delete',id);break;
        case 'role-templates': templates();break;
        case 'template-new':
          edit('新建岗位模板','template-new',`<div>${back('role-templates','岗位模板')}</div>`+
            field('模板名称',input('name','例如，关卡设计师'))+roleDetails({},true,false),'保存模板');break;
        case 'template-delete':
          confirmRemoval('删除模板',note(`删除「${template(id).name}」和其中的可选经验。已添加员工的岗位与个人记忆保持不变。`),'template-delete',id);break;
        case 'template-drop': {
          const t=template(el.dataset.template), x=t.experience.find(item=>item.id===id);
          if(!x) missing('交接经验');
          confirmRemoval('移除经验',note(`从「${t.name}」中移除。已交接给员工的记忆保持不变。`)+viewRecord(x),'template-drop',id,`data-template="${e(t.id)}"`);
          break;
        }
        case 'project-rules': policies();break;
        case 'policy-from-memory': propose(memory(id),'memory');break;
        case 'policy-new': propose(null,'user');break;
        case 'policy-edit': propose(policy(id),'policy','edit');break;
        case 'policy-retire': propose(policy(id),'policy','retire');break;
        case 'policy-review': propose(policy(id),'review',policy(id).operation);break;
        case 'policy-reject':
          confirmRemoval('拒绝申请',viewRecord(policy(id)),'policy-reject',id);break;
        case 'policy-share': share(policy(id),true);break;
        default:return false;
      }
    } catch(error) {
      showError(el,error);
    }
    return true;
  }
  async function submit(f) {
    if(!f.closest('.people')) return false;
    const {form:type,id,source,op}=f.dataset;
    const value=k=>read(f,k), title=value('title'),content=value('content');
    const send=async (action,body,msg,after)=>{
      const result=await post(action,body,msg);
      if(!f.isConnected) return;
      if(after) after(result);
      else close();
    };
    function close() { $('#dialog').close();draw(); }
    switch(type) {
      case 'project': {
        const name=value('name'),baseDir=value('baseDir');
        if(!f.querySelector('.people-step').hidden) {
          if(!name) throw new Error('请填写项目名称。');
          if(baseDir && !/^(?:[a-zA-Z]:[\\/]|[\\/])/.test(baseDir)) throw new Error('请填写项目存放位置的绝对路径。');
          waveValues(f);
          step(f,1);
          break;
        }
        const settings={...waveValues(f),sharedWorkspace:f.elements.sharedWorkspace.checked};
        await send('project.create',{name,description:value('description'),baseDir,settings,mainChat:true,pm:workerValues(f,true)},'项目已创建',p=>{
          projectId=p.id;
          tab=p.mainTopicId?'home':'workers';meetingId=newRoom;taskId='';
          chooseWorker(p.pmId);
          sessionStorage.setItem('alaya.tab',tab);
          close();
        });
        break;
      }
      case 'project-settings':
        await send('project.configure',projectValues(f),'项目设置已保存');break;
      case 'worker':
        await send('worker.create',{projectId,...workerValues(f)},'员工已添加',w=>{chooseWorker(w.id);close();});break;
      case 'worker-profile':
        await send('worker.profile',{projectId,workerId:id,...profileValues(f)},'岗位说明书已保存');break;
      case 'worker-dismiss': {
        const successorId=value('successorId');
        await send('worker.dismiss',{workerId:id,successorId},successorId?'项目经理已交接，原员工已离职':'员工已离职',()=>{
          drafts.delete(id);saveRefs(id,[]);chooseWorker(successorId || workers()[0]?.id || '');close();
        });
        break;
      }
      case 'template-new':
        await send('template.save',{name:value('name'),...fields(f,profileFields)},'',templates);break;
      case 'template-drop':
        await send('template.removeExperience',{templateId:f.dataset.template,id},'',templates);break;
      case 'template-delete':
        await send('template.delete',{templateId:id},'',templates);break;
      case 'memory-edit':
        await send('memory.save',{projectId,workerId:f.dataset.worker,id:id||undefined,kind:value('kind'),title,content},'',()=>memories(f.dataset.worker));break;
      case 'memory-review':
      case 'memory-reject': {
        const approved=type==='memory-review';
        await send('memory.resolve',{projectId,workerId:f.dataset.worker,id,approved,...(approved?{kind:value('kind'),title,content}:{})},
          approved?'已采纳个人记忆':'已拒绝记忆建议',()=>memories(f.dataset.scope==='project'?undefined:f.dataset.worker));
        break;
      }
      case 'memory-delete':
        await send('memory.delete',{projectId,id},'',m=>memories(m.workerId));break;
      case 'memory-share':
        await send('memory.inherit',{projectId,...(source==='policy'?{policyId:id}:{id}),templateId:value('templateId'),title,content},'',templates);break;
      case 'policy-edit': {
        const body={projectId,...(op==='retire'?{}:{title,content,category:value('category')})};
        if(source==='review') await send('policy.resolve',{...body,id,approved:true},'',policies);
        else await send('policy.propose',{...body,operation:op,previousId:source==='policy'?id:undefined,
          workerId:source==='memory'?memory(id).workerId:undefined},'',policies);
        break;
      }
      case 'policy-reject':
        await send('policy.resolve',{projectId,id,approved:false},'',policies);break;
      default:return false;
    }
    return true;
  }
  return {click,submit,pending,pendingMemories};
})();

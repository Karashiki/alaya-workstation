'use strict';

// The service owns update policy, validation and the startup check. Only contact
// the loopback API here. Treat Git refs and release notes as plain text.
const updatesUI=(()=>{
  let state, back='', pending='', restarting, timer, generation=0, reloadNeeded=false;
  const control=(op,label,cls='small',disabled=false,id='')=>button('update-'+op,label,id,cls,disabled?'disabled':'');
  const visible=()=>$('#dialog').open && $('#update-root');
  const version=value=>value?'v'+e(value):'—';
  const message=(text,bad=false)=>text?`<p class="update-note${bad?' danger':''}" role="${bad?'alert':'status'}">${e(text)}</p>`:'';
  const when=iso=>{
    const d=new Date(iso);
    return iso && !Number.isNaN(d.getTime())?d.getFullYear()+'/'+timeOf(iso):'';
  };
  const development=()=>state?.mode==='development';
  const short=sha=>typeof sha==='string' && sha?sha.slice(0,10):'—';
  const label=op=>op==='git'?'Git 更新':op==='rollback'?'回退':'安装';
  const installTarget=()=>state.history.find(item=>item.version===state.installVersion && item.downloadable);
  const repoName=/^[a-z0-9][a-z0-9-]{0,38}\/(?!\.+$)[a-z0-9_.-]{1,100}$/i;
  function releaseLink() {
    if(!repoName.test(state.repo)) return '';
    return `<a href="https://github.com/${e(state.repo)}/releases" target="_blank" rel="noopener noreferrer">在 GitHub 查看发行版 ↗</a>`;
  }
  function block() {
    if(development()) return state.blockedReason || (state.dirty?'开发目录有未提交的改动，请先在 Git 中处理。':'');
    if(state.dirty) return state.blockedReason || '本机程序有改动。请先核对并恢复原程序文件，再安装或回退。';
    return state.blockedReason || '';
  }
  function disabled(op) {
    if(!state || state.checking || state.installing || block()) return true;
    if(development()) return op!=='install' || !!state.error || !state.available || !state.installVersion ||
      !state.git?.head || !state.git.target || state.git.head===state.git.target;
    return op==='install'?!state.available || !installTarget():!state.rollbackVersion;
  }
  function header() {
    const node=$('#studio-settings');
    const tag=state?.version?'v'+state.version:'';
    const update=development()?(state.git && !state.error?'有新提交':''):'有新版本';
    const hint=reloadNeeded?'请刷新':restarting || state?.installing?'正在更新':state?.available?update:'';
    $('#studio-version').textContent=tag;
    node.dataset.hint=hint;
    node.title=`工作站设置 · 版本与更新 ${tag}${hint?' · '+hint:''}`;
  }
  function show(content) {
    modal('工作站设置',`<div id="update-root">
      <p id="update-progress" role="status"></p><div class="update-content form">${content}</div>
    </div>`);
    $('#dialog').scrollTop=0;
  }
  function busy(text) {
    pending=text;
    if(!visible()) return;
    $('#update-progress').textContent=text;
    $('#update-root .update-content').inert=!!text;
  }
  function sourceFields() {
    if(development()) return `<h3>Git 更新</h3>
      <small>检查时获取上游提交。确认后会备份数据库、快进当前分支并重启。有未提交的修改时会暂停更新。</small>`;
    const preview=state.channel==='preview';
    return `<div class="line"><h3>更新来源</h3>
        ${repoName.test(state.officialRepo)?control('official','恢复官方源','small quiet'):''}</div>
      <div class="update-fields">
        ${field('GitHub 程序仓库',`<input name="repo" placeholder="owner/repo" value="${e(state.repo)}" spellcheck="false" autocapitalize="off" maxlength="200">`)}
        ${field('发布通道',`<select name="channel">
          <option value="stable" ${preview?'':'selected'}>正式版</option>
          <option value="preview" ${preview?'selected':''}>测试版</option></select>`)}
      </div>
      <small>公开仓库无需登录。使用私有仓库时，请先用本机 Git 登录有读取权限的 GitHub 账号。请勿填写令牌或项目交接仓库。</small>
      <small id="update-preview" ${preview?'':'hidden'}>测试通道包含预发布版本。两台工作站建议使用同一通道。</small>`;
  }
  function source() {
    return `<form class="form" data-form="update-configure" autocomplete="off">
      ${sourceFields()}
      <div class="line"><label class="choice"><input type="checkbox" name="autoCheck" ${state.autoCheck?'checked':''}>启动时自动检查更新</label>
        <button class="small" type="submit">保存设置</button></div>
      <small id="update-unsaved" hidden>请保存设置后再检查更新。${development()?'':'清空仓库并保存会关闭自动检查。'}</small>
      <p class="form-error" role="alert"></p>
    </form>`;
  }
  function sourceChanged(f) {
    const auto=f.elements.autoCheck;
    let changed=false;
    if(!development()) {
      const repo=f.elements.repo.value.trim();
      if(!repo) auto.checked=false;
      auto.disabled=!repo;
      changed=repo!==state.repo || f.elements.channel.value!==state.channel;
      $('#update-preview').hidden=f.elements.channel.value!=='preview';
      const official=$('#update-root [data-action=update-official]');
      if(official) official.disabled=repo===state.officialRepo;
    }
    changed ||= auto.checked!==state.autoCheck;
    $('#update-unsaved').hidden=!changed;
    for(const op of ['install','rollback','check']) {
      const node=$('#update-root [data-action="update-'+op+'"]');
      if(node) node.disabled=changed || (op==='check'?(!development()&&!state.repo || state.checking || state.installing):disabled(op));
    }
  }
  function description(item) {
    const meta=[item.prerelease?'测试版':'正式版',when(item.publishedAt),item.size>0?(item.size/1048576).toFixed(2)+' MiB':'',
      item.downloadable===false?'缺少可验证的更新包':''].filter(Boolean);
    return `<p class="metadata">${e(meta.join(' · '))}</p>
      <p class="update-notes">${e(item.notes || '此版本没有发行说明。')}</p>`;
  }
  function history() {
    const rows=state.history.map(item=>`<article><h3>${version(item.version)} ${e(item.title)}</h3>${description(item)}</article>`);
    return `<details id="update-history"><summary>版本历史与发行说明 · ${rows.length}</summary>
      ${rows.join('') || '<p class="muted">暂无发行记录。请配置仓库并检查更新。</p>'}
    </details>`;
  }
  function resultNote() {
    const r=state.result;
    if(!r) return '';
    const detail=r.ok?'已完成':`失败。${r.error || '请检查当前版本和更新日志。'}`;
    if(r.action==='git') return message(`${when(r.finishedAt)}　Git 更新 ${short(r.fromCommit)} → ${short(r.toCommit)} ${detail}`,!r.ok);
    return message(`${when(r.finishedAt)}　${label(r.action)} v${r.fromVersion} → v${r.toVersion} ${detail}`,!r.ok);
  }
  function release() {
    const item=installTarget();
    if(!state.available || !item) return '';
    return `<section class="update-release">
      <div class="line"><h3>更新包 ${version(item.version)}</h3>${control('install','下载并安装','primary',disabled('install'))}</div>
      ${description(item)}
    </section>`;
  }
  function versionNotes() {
    const notes=[];
    if(state.tagWarning) notes.push(state.tagWarning);
    else if(state.latestTag && !state.latest)
      notes.push('当前通道只有 Git 标签，请等待发布带签名更新包的发行版。');
    else if(state.latestTag && state.latestTag!==state.latest)
      notes.push('Git 标签与发行记录不同，只有附带签名更新包的发行版可以在线安装。');
    if(state.latest && !state.history.some(item=>item.version===state.latest && item.downloadable))
      notes.push(`发行版 v${state.latest} 缺少可用的更新包或签名。`);
    return message(notes.join(''));
  }
  function gitStatus() {
    const {branch,upstream,head,target,ahead,behind}=state.git;
    let summary='尚未检查更新';
    if(state.installing) summary='正在更新程序…';
    else if(state.checking) summary='正在检查更新…';
    else if(state.error) summary='更新检查未完成';
    else if(ahead && behind) summary='本地与上游已分叉';
    else if(behind) summary=`上游有 ${e(behind)} 个新提交`;
    else if(ahead) summary=`本地领先 ${e(ahead)} 个提交`;
    else if(target && head===target) summary='已与上游同步';
    return `<section class="update-version">
      <div class="line"><span>开发版 · ${summary}</span>
        ${control('check',state.checking?'正在检查…':'检查更新','',state.checking || state.installing)}</div>
      <dl class="update-numbers">
        <div><dt>本机版本</dt><dd id="update-local">${version(state.version)}</dd></div>
        <div><dt>当前提交</dt><dd title="${e(head)}">${e(short(head))}</dd></div>
        <div><dt>上游提交</dt><dd title="${e(target)}">${e(short(target))}</dd></div>
      </dl>
      <div class="line"><span>当前分支 <code>${e(branch || '—')}</code></span><span>跟踪上游 <code>${e(upstream || '—')}</code></span></div>
      ${state.lastChecked?`<small>上次检查 ${e(when(state.lastChecked))}</small>`:''}
    </section>`;
  }
  function releaseStatus() {
    let summary='请先配置更新来源。';
    if(state.installing) summary='正在更新程序，请保持工作站运行。';
    else if(state.checking) summary='正在检查更新…';
    else if(state.repo) {
      if(state.error) summary='检查未完成';
      else if(state.available) summary='发现可用更新';
      else if(state.latest===state.version) summary='已是最新发行版';
      else if(state.latest) summary='暂无可安装的更新';
      else summary=state.lastChecked?'暂无发行版':'尚未检查更新';
    }
    const visibility=state.visibility==='public'?'公开仓库':state.visibility==='private'?'私有仓库':'';
    return `<section class="update-version">
        <div class="line"><span>${state.channel==='preview'?'测试':'正式'}通道 · ${summary}</span>
          ${control('check',state.checking?'正在检查…':'检查更新','',!state.repo || state.checking || state.installing)}</div>
        <dl class="update-numbers">
          <div><dt>本机版本</dt><dd id="update-local">${version(state.version)}</dd></div>
          <div><dt>最新发行版</dt><dd id="update-latest">${version(state.latest)}</dd></div>
          <div><dt>最新 Git 标签</dt><dd id="update-tag">${version(state.latestTag)}</dd></div>
        </dl>
        ${state.repo?`<div class="line"><small>${e([visibility,state.lastChecked?'上次检查 '+when(state.lastChecked):''].filter(Boolean).join(' · '))}</small>${releaseLink()}</div>`:''}
      </section>`;
  }
  function dashboard(note='') {
    const git=development();
    if(git && !state.git) return show(message('请重启开发版工作站服务并刷新页面，以启用 Git 更新。')+control('open','刷新状态','small',false,back));
    const locked=block();
    const pull=git && state.available && !state.error?`<div class="line update-release">
      <h3>上游版本 ${version(state.installVersion)}</h3>${control('install','拉取更新','primary',disabled('install'))}</div>`:'';
    show(`${git?gitStatus():releaseStatus()}
      <div class="form-error update-error" role="alert"></div>
      ${message(note)}${message(state.error,true)}${resultNote()}${git?'':versionNotes()}
      ${locked!==state.error?message(locked,git || !!state.dirty):''}
      ${git?pull:release()}${source()}${git?'':history()}
      ${!git && state.rollbackVersion?`<div class="line"><div><h3>回退到 ${version(state.rollbackVersion)}</h3>
        <small>使用上次在线更新前的本机程序备份</small></div>
        ${control('rollback','一键回退','small destructive',disabled('rollback'))}</div>`:''}
      <div class="form-foot"><small>${!git && state.signer?'发布签名指纹 '+e(state.signer):''}</small>
        ${back?button('sync-open','返回项目同步',back):''}
        ${control('open','刷新状态','small quiet',false,back)}</div>`);
    const f=$('#update-root form');
    f.addEventListener('input',()=>sourceChanged(f));
    sourceChanged(f);
  }

  function confirm(op) {
    if(disabled(op)) return;
    const rollback=op==='rollback', target=rollback?state.rollbackVersion:state.installVersion;
    const git=development() && state.git;
    const info=git?`<h3>拉取 Git 更新 · ${version(target)}</h3>
      <p>${repoName.test(state.repo)?'仓库 <code>'+e(state.repo)+'</code><br>':''}将当前分支 <code>${e(git.branch)}</code> 快进到 <code>${e(git.upstream)}</code> 的指定提交。</p>
      <p>当前提交　<code>${e(git.head)}</code><br>目标提交　<code>${e(git.target)}</code></p>
      <small>开发版直接运行 Git 源码，不使用签名更新包。请确认上游分支和提交可信。</small>`:
      `<h3>${rollback?'回退程序版本':'下载并安装更新'} · ${version(state.version)} → ${version(target)}</h3>
      <p>${rollback?'将恢复上次在线更新前的程序文件，项目数据仍保留当前状态。回退后可能无法接管较新版本的项目。':
        `将从 ${e(state.repo)} 下载${installTarget().prerelease?'测试版':'正式版'}更新包，验证发布者签名后更新本机程序。`}</p>`;
    show(`<form class="form" data-form="update-${op}" data-id="${e(target)}"
      ${git?`data-head="${e(git.head)}" data-target="${e(git.target)}"`:''}>
      ${info}
      ${message('工作站将重启并刷新页面。请先保存未发送的草稿，等待运行中的任务结束，完成或暂停排队任务，确认项目交接已结束。',true)}
      <p class="form-error" role="alert"></p>
      <div class="form-foot">${control('open','取消','quiet',false,back)}
        <button type="submit" class="primary">确认${git?'更新':label(op)}并重启</button></div></form>`);
  }
  function validate(data) {
    if(!data?.version || !data.instance || !Array.isArray(data.history)) throw new Error('工作站返回的版本信息不完整，请刷新重试。');
    return data;
  }
  async function read(timeout=15000) {
    const res=await fetch('/api/updates',{cache:'no-store',signal:AbortSignal.timeout(timeout)});
    if(!res.ok) throw new Error(`读取工作站版本失败（HTTP ${res.status}）。请确认本机服务版本。`);
    return validate(await res.json());
  }
  function interrupted(err) {
    return err instanceof TypeError || err?.name==='TimeoutError' || err?.name==='AbortError';
  }
  function failure(err) {
    const text=interrupted(err)?'暂时无法连接本地工作站。请确认服务已启动，重新检查版本。':err.message;
    if(!visible()) return say(text,true);
    const error=$('#update-root .form-error');
    if(!error) show(message(text,true)+control('open','重试','small',false,back));
    else {
      error.textContent=text;
      error.scrollIntoView({block:'nearest'});
    }
  }
  function setState(data,note='',background=false) {
    const first=!state;
    state=validate(data);
    header();
    // The server starts its optional update check shortly after listening.
    // Re-read local status once without initiating a second remote check.
    if(first && state.autoCheck && !state.lastChecked && !state.error && !state.checking && !state.installing) {
      setTimeout(()=>{
        if(state.autoCheck && !state.lastChecked && !state.error && !pending && !restarting && !reloadNeeded) load(true);
      },3500);
    }
    if(state.checking || state.installing) timer=setTimeout(()=>load(true),2000);
    if(!visible()) return;
    // A delayed startup result must not replace unsaved inputs or a confirmation.
    if(background && !$('#update-unsaved')?.hidden) return;
    dashboard(note);
  }
  async function load(background=false) {
    clearTimeout(timer);
    const ticket=++generation;
    try {
      const data=await read();
      if(ticket===generation) setState(data,'',background);
    } catch(err) {
      if(ticket===generation) {
        if(visible()) failure(err);
        else if(!state) timer=setTimeout(()=>load(true),15000);
      }
    }
  }
  function open(id='') {
    back=id;
    if(reloadNeeded) return show(message('工作站已经重启。请保存草稿并刷新页面，以加载新版本。')+control('reload','刷新页面','primary'));
    if(restarting) return waitingView(restarting.expired);
    show(`<p role="status">${e(pending || '正在读取版本信息…')}</p>`);
    if(!pending) return load();
  }

  function waitingView(expired=false) {
    show(`<section class="form"><h3>${label(restarting.op)} ${version(restarting.version)}${restarting.target?' · '+e(short(restarting.target)):''}</h3>
      ${expired?message('尚未确认重启结果。请查看工作站窗口和更新日志，确认服务已启动后继续检查。请勿重复安装。',true):
        '<p role="status">正在等待本机服务重启，连接可能暂时中断。确认版本后将自动刷新页面。</p>'}
      ${expired?control('wait','继续检查重启结果','primary'):'<small>关闭此窗口不会取消操作，重启后需手动刷新页面。</small>'}</section>`);
  }
  async function watchRestart() {
    const current=restarting;
    if(!current) return;
    let data;
    try { data=await read(3500); } catch { /* The old process releases the port during installation. */ }
    if(current!==restarting) return;
    const changed=data && data.instance!==current.instance;
    const result=data?.result;
    // A Git fast-forward can keep the same package version. Match the commit
    // before reloading, even if another process has already taken the port.
    const atTarget=data?.version===current.version && (!current.target || data.git?.head===current.target);
    const finished=result && result.finishedAt!==current.lastResult && result.action===current.op && result.toVersion===current.version &&
      (!current.target || result.fromCommit===current.head && result.toCommit===current.target);
    // The replacement server can start accepting requests before the worker
    // records its health check. Give the receipt a chance to reach the new UI.
    if(changed && !data.installing && atTarget && !finished && !current.sawTarget) {
      current.sawTarget=true;
      timer=setTimeout(watchRestart,1500);
      return;
    }
    if(changed && !data.installing && (atTarget || finished && (!current.target || !result.ok))) {
      state=data;
      restarting=null;
      reloadNeeded=true;
      header();
      if(visible()) {
        sessionStorage.setItem('alaya.updateReturn','1');
        location.reload();
      } else say('工作站已重启，请保存草稿并刷新页面。');
      return;
    }
    if(finished && !result.ok && !data.installing) {
      restarting=null;
      setState(data);
      if(!visible()) say(result.error || '工作站更新未完成，请查看工作站设置。',true);
      return;
    }
    if(Date.now()-current.started>120000) {
      current.expired=true;
      if(visible()) waitingView(true);
      return;
    }
    timer=setTimeout(watchRestart,1500);
  }
  function restart(op,{version,head,target}) {
    restarting={op:target?'git':op,version,head,target,instance:state.instance,lastResult:state.result?.finishedAt,started:Date.now()};
    header();
    if(visible()) waitingView();
    timer=setTimeout(watchRestart,1000);
  }
  async function run(op,fields={}) {
    if(pending || restarting) return;
    const deploy=op==='install'||op==='rollback';
    clearTimeout(timer);
    generation++;
    const progress={configure:'正在保存设置…',check:'正在检查更新…',install:development()?'正在核对 Git 分支与提交…':'正在下载并校验更新包…',rollback:'正在检查程序备份…'};
    busy(progress[op]);
    try {
      const data=await requestAction('update.'+op,fields);
      if(deploy) {
        if(!data.restarting) throw new Error('未确认重启请求，请刷新状态后核对版本。');
        restart(op,fields);
      } else setState(data,op==='configure'?'已保存更新设置。':'');
    } catch(err) {
      if(deploy && interrupted(err)) restart(op,fields);
      else if(development() && op!=='configure' && !interrupted(err)) {
        // A failed fetch or changed upstream invalidates the old confirmation.
        await load();
        if(!visible() || !state.error) failure(err);
      } else {
        failure(err);
        if(state.checking || state.installing) timer=setTimeout(()=>load(true),2000);
      }
    } finally { busy(''); }
  }
  function click(action,id) {
    if(action==='update-open') return open(id);
    if(action==='update-reload') return location.reload();
    if(action==='update-wait' && restarting?.expired) {
      restarting.expired=false;
      restarting.started=Date.now();
      waitingView();
      return watchRestart();
    }
    if(!state || pending || restarting) return;
    if(action==='update-official' && !development() && repoName.test(state.officialRepo)) {
      const form=$('#update-root [data-form=update-configure]');
      if(form) {
        form.elements.repo.value=state.officialRepo;
        sourceChanged(form);
        form.elements.repo.focus();
      }
      return;
    }
    if(action==='update-check') return run('check');
    if(action==='update-install'||action==='update-rollback') return confirm(action.slice(7));
  }
  function submit(f,fd) {
    const op=f.dataset.form.slice(7);
    if(op==='configure') {
      if(development()) return run('configure',{autoCheck:fd.has('autoCheck')});
      const repo=String(fd.get('repo') || '').trim();
      if(repo && !repoName.test(repo.replace(/^https:\/\/github\.com\//i,'').replace(/\/$/,'').replace(/\.git$/i,'')))
        throw new Error('请填写 owner/repo 或 GitHub HTTPS 仓库地址，请勿附带密码、令牌或其他参数。');
      return run('configure',{repo,channel:fd.get('channel'),autoCheck:!!repo && fd.has('autoCheck')});
    }
    const {head,target}=f.dataset;
    if(!['install','rollback'].includes(op) || disabled(op) ||
       (development() && (head!==state.git.head || target!==state.git.target)) ||
       f.dataset.id!==(op==='install'?state.installVersion:state.rollbackVersion)) {
      throw new Error('可用版本已变化。请先刷新状态，再确认操作。');
    }
    return run(op,{version:f.dataset.id,confirmed:true,...(development()?{head,target}:{})});
  }
  document.addEventListener('DOMContentLoaded',()=>{
    const returned=sessionStorage.getItem('alaya.updateReturn');
    sessionStorage.removeItem('alaya.updateReturn');
    if(returned) open();
    else load();
  });
  return {click,submit};
})();

'use strict';

async function showMeetingUsage(id) {
  const num=n=>n==null?'—':n.toLocaleString('zh-CN');
  const dialog=$('#dialog');
  const controller=new AbortController();
  const urls=[];
  dialog.addEventListener('close',()=>{
    controller.abort();
    for(const url of urls) URL.revokeObjectURL(url);
  },{once:true});
  modal('用量分析报告','<section class="usage-view" aria-busy="true" aria-live="polite"><p class="usage-message" role="status">正在核对执行记录和模型用量…</p></section>');
  const view=$('#dialog-body .usage-view');
  dialog.scrollTop=0;
  function download(name,text,mime,label) {
    const url=URL.createObjectURL(new Blob([text],{type:mime+';charset=utf-8'}));
    urls.push(url);
    return `<a class="link-button small" href="${url}" download="${e(name)}">${label}</a>`;
  }
  function groupTable(report,key,net) {
    const labels={workers:'工位',phases:'工作环节',models:'模型',sources:'来源'};
    const metric=net?'net':'total';
    const base=report.totals[metric];
    const rows=[...report[key]].sort((a,b)=>(b[metric]??-1)-(a[metric]??-1));
    const body=rows.map(g=>{
      const pct=base && g[metric]!=null ? 100*g[metric]/base : null;
      const bar=pct==null?'—':`<div class="usage-share"><span><i style="width:${pct}%"></i></span>${pct.toFixed(1)}%</div>`;
      return `<tr><th scope="row">${e(g.name)}</th><td><strong>${num(g[metric])}</strong></td><td>${bar}</td>
        <td>${g.covered} / ${g.count}</td><td>${num(g.responses)}</td><td>${num(g.cached)}</td><td>${num(g.uncached)}</td><td>${num(g.output)}</td><td>${num(g.reasoning)}</td></tr>`;
    }).join('');
    return `<table aria-label="按${labels[key]}统计"><thead><tr><th>${labels[key]}</th><th>${net?'未缓存输入＋输出':'总 Token'}</th><th>占比</th><th>已计 / 执行</th><th>响应</th><th>缓存输入</th><th>未缓存输入</th><th>输出</th><th>其中推理</th></tr></thead><tbody>${body}</tbody></table>`;
  }
  try {
    const response=await fetch('/api/meetings/'+encodeURIComponent(id)+'/usage',{signal:controller.signal});
    const {report:r,markdown,csv,childCsv,error}=await response.json();
    if(!response.ok) throw new Error(error || '生成报告失败，请重试。');
    if(!view.isConnected || !dialog.open) return;
    const name=(r.title.replace(/[<>:"/\\|?*\u0000-\u001F]/g,'_').slice(0,70) || (r.mode==='topic'?'话题':'会议'))+'-'+id.slice(0,8);
    const t=r.totals,children=r.children || [];
    const groups=[['workers','按工位'],['phases','按环节'],['models','按模型']];
    if(r.sources?.length) groups.unshift(['sources','按来源']);
    const initial=children.length?'sources':'workers';
    const childRows=children.map(c=>`<tr><th scope="row">${c.index} · ${e(c.worker)}</th>
      <td>${e(c.name)}</td><td>${e(c.model)}</td><td>${num(c.responses)}</td><td>${num(c.cached)}</td>
      <td>${num(c.output)}</td><td><strong>${num(c.total)}</strong></td><td>${num(c.net)}</td></tr>`).join('');
    const childDetails=childRows?`<details><summary>子智能体明细（已计入所属步骤）</summary>
      ${childCsv?download(name+'-子智能体明细.csv',childCsv,'text/csv','下载子智能体明细 · CSV'):''}
      <div class="usage-scroll" tabindex="0">
        <table aria-label="子智能体明细"><thead><tr><th>步骤 · 发起工位</th><th>子智能体</th><th>模型</th><th>响应</th>
        <th>缓存输入</th><th>输出</th><th>总 Token</th><th>未缓存输入＋输出</th></tr></thead><tbody>${childRows}</tbody></table>
      </div></details>`:'';
    const rows=r.steps.map(s=>`<tr><th scope="row">${s.index} · ${e(s.worker)}</th>
      <td>${e(s.kind)}${s.fork?' · 分支':''}${s.attempt>1?' · 重试':''}</td><td>${e(s.status)}</td><td>${e(s.source || s.model)}</td>
      <td>${num(s.responses)}</td><td>${num(s.input)}</td><td>${num(s.cached)}</td><td>${num(s.uncached)}</td><td>${num(s.output)}</td><td>${num(s.reasoning)}</td>
      <td><strong>${num(s.total)}</strong></td>${children.length?`<td>${num(s.childTotal)}</td>`:''}</tr>`).join('');
    const warn=r.warnings.length?`<details class="usage-warn"><summary>有 ${r.warnings.length} 条记录需要核对</summary>
      <ul>${r.warnings.map(w=>`<li>${e(w)}</li>`).join('')}</ul></details>`:'';
    view.innerHTML=`<div class="line usage-heading"><h3>${e(r.title)}</h3>
        <div class="actions">${download(name+'-用量报告.md',markdown,'text/markdown','下载报告 · MD')}${download(name+'-用量明细.csv',csv,'text/csv','下载明细 · CSV')}</div>
      </div>
      <p class="usage-meta">${e(r.project)} · ${e(r.status)} · ${e(r.duration)}（含等待） · 已统计 ${e(r.coverage)} 次执行</p>
      <div class="usage-metrics">
        <div><span>${r.partial?'已统计 Token':'总 Token'}</span><strong>${num(t.total)}</strong></div>
        <div><span>未缓存输入＋输出</span><strong>${num(t.net)}</strong></div>
        <div><span>输入缓存命中率</span><strong>${e(t.hitRate)}</strong></div>
        <div><span>模型响应次数</span><strong>${num(t.responses)}</strong></div>
      </div>
      <p class="usage-split">输入 ${num(t.input)}（缓存 ${num(t.cached)}，未缓存 ${num(t.uncached)}）　输出 ${num(t.output)}（含推理 ${num(t.reasoning)}）</p>
      ${warn}
      ${t.covered?`<div class="line usage-controls">
        <div class="actions" role="group" aria-label="统计维度">
          ${groups.map(([k,label])=>`<button class="small" type="button" data-group="${k}" aria-pressed="${k===initial}">${label}</button>`).join('')}
        </div>
        ${t.net==null?'':`<select aria-label="用量口径"><option value="total">总 Token</option><option value="net">未缓存输入＋输出</option></select>`}
      </div><div class="usage-scroll usage-groups" tabindex="0" aria-live="polite">${groupTable(r,initial,false)}</div>`:''}
      <section class="usage-findings"><h3>${t.covered?'总用量分析':'暂无可核验的用量'}</h3>
        <ul>${r.summary.map(s=>`<li>${e(s)}</li>`).join('')}</ul></section>
      ${childDetails}
      <details><summary>逐步用量（${r.steps.length} 次执行）</summary><div class="usage-scroll" tabindex="0">
        <table aria-label="逐步用量"><thead><tr><th>步骤 · 工位</th><th>环节</th><th>状态</th><th>用量来源</th><th>响应</th><th>输入</th><th>缓存输入</th><th>未缓存输入</th><th>输出</th><th>其中推理</th><th>总 Token</th>${children.length?'<th>其中子智能体</th>':''}</tr></thead><tbody>${rows}</tbody></table>
      </div></details>
      <p class="usage-note">${e(r.scope)}「—」表示缺少数据或不适用。</p>
      <p class="usage-note">统计区间　${e(r.start)} 至 ${e(r.end)}<br>生成时间　${e(r.created)}（上海时间）</p>`;
    const controls=view.querySelector('.usage-controls');
    if(controls) {
      let group=initial;
      const metric=controls.querySelector('select');
      const update=()=>{view.querySelector('.usage-groups').innerHTML=groupTable(r,group,metric?.value==='net');};
      metric?.addEventListener('change',update);
      for(const b of controls.querySelectorAll('[data-group]')) b.addEventListener('click',()=>{
        group=b.dataset.group;
        for(const other of controls.querySelectorAll('[data-group]')) other.setAttribute('aria-pressed',String(other===b));
        update();
      });
    }
  } catch(err) {
    if(view.isConnected && dialog.open && !controller.signal.aborted) {
      view.innerHTML=`<div class="usage-message"><p role="alert">${e(err instanceof TypeError?'无法连接本地工作站。':err.message)}</p>${button('room-usage','重新生成',id)}</div>`;
    }
  } finally {
    view.setAttribute('aria-busy','false');
  }
}

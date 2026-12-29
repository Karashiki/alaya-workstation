// Derived statistics are computed once for the dialog and both offline exports.
const kinds={'room-coordinate':'协调分工','room-work':'制作与讨论',art:'绘图','room-review':'审阅'};
const states={completed:'完成',failed:'失败',cancelled:'取消',interrupted:'中断'};
const number=n=>n==null?'—':n.toLocaleString('zh-CN');
const share=(n,total)=>n==null || !total?'—':(100*n/total).toFixed(1)+'%';
const time=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'});
const stamp=ms=>Number.isFinite(ms)?time.format(ms):'—';
const sum=(items,key)=>items.length && items.every(r=>r[key]!=null) ?
  items.reduce((n,r)=>n+r[key],0) : null;

function aggregate(items) {
  const measured=items.filter(r=>r.total!=null);
  const result={count:items.length,covered:measured.length};
  for(const key of ['input','cached','uncached','output','reasoning','total','net','responses']) {
    result[key]=sum(measured,key);
  }
  result.hitRate=share(result.cached,result.input);
  return result;
}

function groups(steps,key,label,total) {
  return [...Map.groupBy(steps,key).values()].map(items=>{
    const result=aggregate(items);
    return {...result,name:label(items[0]),share:share(result.total,total)};
  }).sort((a,b)=>(b.total??-1)-(a.total??-1));
}

function metrics(u,responses,unknown=false) {
  const measured=responses>0,cache=measured && u.cached_input_tokens!=null;
  return {input:measured?u.input_tokens:null,output:measured?u.output_tokens:null,
    reasoning:measured?(u.reasoning_output_tokens??null):null,
    cached:cache?u.cached_input_tokens:null,uncached:cache?u.input_tokens-u.cached_input_tokens:null,
    net:cache?u.total_tokens-u.cached_input_tokens:null,total:measured?u.total_tokens:null,
    responses:measured && !unknown?responses:null};
}

export function analyzeUsage(raw) {
  const modelRows=[],sourceRows=[],children=[];
  const steps=raw.runs.map(r=>{
    const fallback=r.configuredModel?r.configuredModel+'（配置）':r.engine;
    const step={
      index:r.index,workerId:r.workerId,worker:r.worker,employeeNo:r.employeeNo,kind:r.phaseLabel || kinds[r.kind] || '其他',
      model:r.model || fallback,source:r.source,childTotal:r.childUsage?.total_tokens ?? null,
      status:states[r.status] || r.status,attempt:r.attempt,fork:r.newFork,started:!!r.startedAt,
      ...metrics(r.usage,r.responses,r.responseCountUnknown)
    };
    if(r.byModel?.length) {
      for(const m of r.byModel) modelRows.push({name:m.model || fallback,...metrics(m.usage,m.responses,r.responseCountUnknown)});
    } else modelRows.push({name:step.model,...step});
    const name=({codex:'Codex 主工位',gemini:'Gemini',deepseek:'DeepSeek'})[r.engine] || r.engine;
    sourceRows.push({name,...metrics(r.primaryUsage || r.usage,r.responses-(r.childResponses || 0),r.responseCountUnknown)});
    if(r.childResponses) sourceRows.push({name:'Codex 子智能体',...metrics(r.childUsage,r.childResponses)});
    for(const c of r.children || []) children.push({
      index:r.index,worker:r.worker,name:c.name || c.threadId.slice(0,8),model:c.model,turns:c.turnIds.length,
      ...metrics(c.usage,c.responses)
    });
    return step;
  });
  const totals=aggregate(steps);
  const workers=groups(steps,r=>r.workerId,r=>r.worker,totals.total);
  const phases=groups(steps,r=>r.kind,r=>r.kind,totals.total);
  const models=groups(modelRows,r=>r.name,r=>r.name,totals.total);
  const sources=groups(sourceRows,r=>r.name,r=>r.name,totals.total);
  const dates=raw.runs.flatMap(r=>[r.startedAt,r.endedAt]).map(Date.parse).filter(Number.isFinite);
  const start=Math.min(...dates),end=Math.max(...dates);
  const seconds=dates.length ? Math.round((end-start)/1000) : null;
  const duration=seconds==null?'—':(seconds>=3600?Math.floor(seconds/3600)+' 小时 ':'')+
    (seconds>=60?Math.floor(seconds/60)%60+' 分 ':'')+seconds%60+' 秒';
  const warnings=[...raw.warnings];
  const summary=[];
  if(totals.cached==null && steps.some(s=>s.cached!=null)) {
    const known=aggregate(steps.filter(s=>s.cached!=null));
    summary.push('仅 '+known.covered+' 次执行提供缓存明细，已知缓存输入 '+number(known.cached)+'，未缓存输入 '+number(known.uncached)+'，未缓存输入加输出 '+number(known.net)+'。其余执行未计入这三项。');
  }
  if(children.length) {
    const child=aggregate(children);
    summary.push('已计入 '+raw.totals.childThreads+' 个子智能体的 '+number(child.responses)+' 次响应，共 '+
      number(child.total)+' Token，占 '+share(child.total,totals.total)+'。这些用量已归入发起工位。');
  }
  const recovered=raw.runs.filter(r=>r.geminiThreadId);
  if(recovered.length) {
    const compactions=raw.audit.geminiCompactions || 0;
    summary.push('从 Gemini 本机会话核对了 '+recovered.length+' 次执行，共 '+
      number(recovered.reduce((n,r)=>n+r.usage.total_tokens,0))+' Token。'+
      (compactions?'其中 '+compactions+' 次上下文压缩消耗 '+number(raw.totals.geminiCompactionTokens)+' Token，已计入响应次数和总量。':''));
  }
  if(totals.total>0) {
    const biggest=steps.reduce((a,b)=>(a.total??-1)>(b.total??-1)?a:b);
    summary.push(workers[0].name+'占已统计用量的 '+workers[0].share+'。单次用量最高的是第 '+biggest.index+' 步（'+
      biggest.worker+' · '+biggest.kind+'），共 '+number(biggest.total)+' Token，占 '+share(biggest.total,totals.total)+'。');
    const netLeader=workers.reduce((a,b)=>(a.net??-1)>=(b.net??-1)?a:b);
    if(totals.net && netLeader!==workers[0]) summary.push('扣除缓存输入后，'+netLeader.name+
      '的用量最高，共 '+number(netLeader.net)+' Token，占该口径的 '+share(netLeader.net,totals.net)+'。');
    const host=phases.find(g=>g.name===kinds['room-coordinate']);
    if(host?.total!=null) summary.push('协调分工共 '+host.count+' 次，已记录 '+number(host.total)+' Token，占 '+host.share+
      '。其中包含必要的任务安排和交付决策。');
  }
  const retries=steps.filter(s=>s.attempt>1);
  const forks=steps.filter(s=>s.fork).length;
  if(retries.length || forks) {
    const retryTotal=aggregate(retries).total;
    summary.push((forks?'有 '+forks+' 次执行创建了会话分支。':'')+
      (retries.length?'共重试 '+retries.length+' 次'+(retryTotal!=null?'，消耗 '+number(retryTotal)+' Token，已计入总量。':'。'):''));
  }
  const coverage=totals.covered+' / '+totals.count;
  const topic=raw.mode==='topic';
  if(topic && !steps.length) summary.push('本话题还没有发起过对话或执行。继承的历史用量已归入原话题。');
  else if(!totals.covered) summary.push('没有可核验的用量。请检查本机是否保留了对应会话日志，或引擎是否提供了用量数据。');
  else if(totals.covered<totals.count) summary.push('有 '+(totals.count-totals.covered)+' 次执行未取得用量，汇总只包含已记录的部分。');
  const scope=raw.scope+'失败、取消和重试按实际记录计入。输入含缓存，输出含推理。按来源或模型拆分时，同一次执行可出现在多行，执行次数不能跨行相加。Token 统计不能直接折算为费用。';
  const status=topic?(raw.archived?'已归档':'空闲'):raw.status==='completed'?'已验收':'待验收';
  return {meetingId:raw.meetingId,title:raw.title,project:raw.project,mode:raw.mode,status,
    created:stamp(Date.parse(raw.asOf)),start:stamp(start),end:stamp(end),duration,totals,coverage,
    workers,phases,models,sources,children,steps,forks,retries:retries.length,summary,warnings,scope,
    partial:totals.covered<totals.count || warnings.length>0};
}

// Keep project/employee/model names literal in exported Markdown tables.
function literal(value) {
  return String(value??'').replace(/[\r\n]+/g,' ').replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/[\\|*_\x60[\]#!]/g,'\\$&');
}
export function usageMarkdown(report) {
  const {totals:t}=report;
  const lines=['# '+literal(report.title)+' · 用量分析报告','',
    literal(report.project)+' · '+report.status+' · '+(report.partial?'用量待核对':'用量已统计'),'',
    '统计区间为 '+report.start+' 至 '+report.end+'（上海时间），历时 '+report.duration+'，含等待。','',
    '报告生成于 '+report.created+'（上海时间）。'+(report.mode==='topic'?'话题':'会议')+' ID 为 '+literal(report.meetingId)+'。','',
    '## 用量概览','',
    '| 已统计 Token | 输入 | 缓存输入 | 缓存命中率 | 未缓存输入 | 输出 | 其中推理 | 未缓存输入＋输出 |',
    '|---:|---:|---:|---:|---:|---:|---:|---:|',
    '| '+[t.total,t.input,t.cached,t.hitRate,t.uncached,t.output,t.reasoning,t.net].map(number).join(' | ')+' |','',
    '覆盖 '+report.coverage+' 次工位执行，已记录模型响应 '+number(t.responses)+' 次。缺少数据的项目用「—」表示。','',
    ...report.summary.map(s=>'- '+literal(s)),''];
  for(const [title,groups] of [['来源',report.sources],['工位',report.workers],['工作环节',report.phases],['模型',report.models]]) {
    if(!groups.length) continue;
    lines.push('## 按'+title+'统计','','| '+title+' | 已统计 / 执行 | 响应 | 总 Token | 占比 | 缓存输入 | 未缓存输入 | 输出 | 其中推理 | 未缓存输入＋输出 |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for(const g of groups) lines.push('| '+literal(g.name)+' | '+g.covered+' / '+g.count+' | '+
      [g.responses,g.total,g.share,g.cached,g.uncached,g.output,g.reasoning,g.net].map(number).join(' | ')+' |');
    lines.push('');
  }
  if(report.children.length) {
    lines.push('## 子智能体明细','','以下用量已含在所属步骤内。','',
      '| 步骤 | 发起工位 | 子智能体 | 模型 | 回合 | 响应 | 输入 | 缓存输入 | 输出 | 总 Token | 未缓存输入＋输出 |',
      '|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for(const c of report.children) lines.push('| '+[c.index,c.worker,c.name,c.model].map(literal).join(' | ')+' | '+
      [c.turns,c.responses,c.input,c.cached,c.output,c.total,c.net].map(number).join(' | ')+' |');
    lines.push('');
  }
  lines.push('## 执行明细','','| 步骤 | 工位 | 环节 | 模型 | 状态 | 响应 | 输入 | 缓存输入 | 未缓存输入 | 输出 | 其中推理 | 总 Token | 其中子智能体 | 未缓存输入＋输出 |',
    '|---:|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for(const s of report.steps) lines.push('| '+[s.index,s.worker,s.kind,s.model,s.status+
    (s.fork?' · 分支':'')+(s.attempt>1?' · 重试':'')].map(literal).join(' | ')+' | '+
    [s.responses,s.input,s.cached,s.uncached,s.output,s.reasoning,s.total,s.childTotal,s.net].map(number).join(' | ')+' |');
  if(report.warnings.length) lines.push('','## 需要核对的记录','',...report.warnings.map(w=>'- '+literal(w)));
  return [...lines,'','## 统计口径','',report.scope,''].join('\n');
}

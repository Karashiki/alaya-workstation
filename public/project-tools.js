'use strict';

const projectTools=(()=>{
  const dialog=$('#dialog');
  let current='',content='',revision=0,port,controller,timer,session,opening=0;
  const permissions=t=>[t.unityBuild?'Unity 构建':'',t.downloadZip?'ZIP 下载':'',t.workspace?'读取共享工程':'',t.writes.length?'写入文件':'',t.commands.length?'本地命令':''].filter(Boolean).join(' · ') || '独立运行';
  function release(value) {
    if(value?.token) fetch(value.url,{method:'POST',keepalive:true,
      headers:{'X-Tool-Action':'close','X-Tool-Grant':value.token}}).catch(()=>{});
  }
  function stop() {
    opening++;
    port?.close();
    port=null;
    controller?.abort();
    release(session);
    session=null;
    $('#tool-frame')?.remove();
  }
  dialog.addEventListener('close',()=>{
    stop();
    if(current) refreshTools();
  });
  window.addEventListener('pagehide',stop);
  function sync(id) {
    if(current===id) return;
    if(dialog.open && ($('#tool-frame') || $('#tool-permission'))) dialog.close();
    stop();
    clearTimeout(timer);
    current=id;
    content='';
    revision++;
    if(current) refreshTools();
  }
  function view() {
    const actions='<div class="actions">'+button('tools-refresh','刷新')+button('tools-forget','清除本项目授权')+'</div>';
    return panel('工具库','<div id="tools-list" class="panel-body">'+(content || '正在读取…')+'</div>',actions)+
      '<details class="section" data-key="tools-help"><summary>如何添加工具</summary><p>让有文件权限的员工按工作站规范，在共享工程或员工工作目录的 ProjectTools 下创建独立 HTML 工具。修改原文件即可更新，移出目录即可下架。</p>'+
      '<p>点击工具即可在本机运行，不会派发任务。请仅运行可信工具。</p></details>';
  }
  function display(html) {
    if(content===html) return;
    content=html;
    const list=$('#tools-list');
    if(list) list.innerHTML=content;
  }
  const base=()=>'/api/projects/'+encodeURIComponent(current);
  const key=t=>t.owner+'/'+t.file;
  async function refreshTools() {
    clearTimeout(timer);
    const seq=++revision;
    try {
      const response=await fetch(base()+'/tools');
      if(!response.ok) throw new Error();
      const {tools,errors}=await response.json();
      if(seq!==revision) return;
      const entries=tools.map(t=>`<div class="tool-entry"><button class="tool-row" data-action="tools-run" data-id="${e(key(t))}">
        <span>${e(t.icon)}</span><span><strong>${e(t.name)}</strong><br>${e(t.description)}
        <small>${e(t.origin)} · ${e(t.file)} · ${permissions(t)}${t.saved?(t.authorized?' · 已永久授权':' · 版本已变更'):''}</small></span></button>
        ${t.saved?button('tools-revoke','撤销授权',key(t),'small quiet',`aria-label="撤销授权 · ${e(t.name)}"`):''}</div>`).join('') ||
        largeEmpty('还没有工具','告诉员工你要重复完成的操作，并要求“制作成项目工具，加入工具面板”。');
      display(entries+errors.map(message=>'<p class="project-alert">'+e(message)+'</p>').join(''));
    } catch {
      if(seq===revision) display('<p class="project-alert">无法读取工具目录，请刷新重试。</p>');
    } finally {
      if(seq===revision && current) timer=setTimeout(refreshTools,3000);
    }
  }
  window.addEventListener('message',event=>{
    const frame=$('#tool-frame');
    if(!frame || !session || event.source!==frame.contentWindow || event.origin!=='null' ||
        event.data!=='alaya-tool-ready' || !event.ports[0] || port) return;
    const channel=port=event.ports[0];
    const {tool,url,token}=session;
    const {signal}=controller=new AbortController();
    channel.onmessage=async({data})=>{
      const {id,method,path,content}=data || {};
      try {
        if(typeof path!=='string' || path.length>4096) throw new Error('参数无效');
        if(['build','status','zip'].includes(method)) {
          if(!token || !(method==='zip'?tool.downloadZip:tool.unityBuild)) throw new Error('该操作未声明或未授权');
          const post=async(action,target)=>{
            const res=await fetch(url+'?target='+encodeURIComponent(target),{method:'POST',signal,
              headers:{'X-Tool-Action':action,'X-Tool-Grant':token}});
            const value=await res.json();
            if(!res.ok || value.status==='failed' && action==='transfer') throw new Error(value.error || '操作失败');
            return value;
          };
          const status=$('#tool-status');
          let value=await post(method,path);
          if(method==='zip') {
            status.textContent='正在压缩下载 · '+path;
            const link=document.createElement('a');
            link.href=url+'?download='+encodeURIComponent(value.ticket);
            link.download='';
            link.click();
            do {
              await new Promise(resolve=>setTimeout(resolve,750));
              value=await post('transfer',value.ticket);
            } while(value.status!=='sent');
            value={ok:true,status:'sent'};
            status.textContent='ZIP 已发送至浏览器';
          } else status.textContent=value.message+' · '+Math.floor(value.elapsedMs/1000)+' 秒';
          channel.postMessage({id,value});
          return;
        }
        if(method==='run' || method==='write') {
          if(!token || !(method==='run'?tool.commands.some(c=>c.id===path):tool.writes.includes(path))) {
            throw new Error('该操作未声明或未授权');
          }
          if(method==='write' && typeof content!=='string' && !(content instanceof ArrayBuffer) && !ArrayBuffer.isView(content)) {
            throw new Error('请传入文本或二进制数据');
          }
          const status=$('#tool-status');
          status.textContent=(method==='run'?'正在执行命令 · ':'正在写入 · ')+path;
          const res=await fetch(url+'?target='+encodeURIComponent(path),{method:'POST',signal,
            headers:{'X-Tool-Action':method,'X-Tool-Grant':token},body:method==='write'?content:null});
          const value=await res.json();
          if(!res.ok) throw new Error(value.error || '操作失败');
          status.textContent=method==='run'?path+' · 退出码 '+value.code:'已写入 · '+path;
          channel.postMessage({id,value});
          return;
        }
        if(!tool.workspace || !['list','read'].includes(method)) throw new Error('未授权读取工程');
        const res=await fetch(url+'?target='+encodeURIComponent(path),{method:'POST',signal,
          headers:{'X-Tool-Action':method,'X-Tool-Grant':token}});
        if(!res.ok) throw new Error((await res.json()).error);
        const size=res.headers.get('Content-Length');
        if(method==='read' && (!size || Number(size)>32*1024*1024)) {
          await res.body?.cancel();
          throw new Error('无法读取该路径或文件超过 32 MiB');
        }
        const value=method==='read'?await res.arrayBuffer():(await res.json()).entries;
        channel.postMessage({id,value},method==='read'?[value]:[]);
      } catch(err) {
        if(signal.aborted) return;
        $('#tool-status').textContent=err.message;
        channel.postMessage({id,error:err.message});
      }
    };
  });
  async function click(action,id) {
    if(action==='tools-refresh') return refreshTools();
    stop();
    const request=opening;
    if(action==='tools-forget' || action==='tools-revoke') {
      const all=action==='tools-forget';
      const removed=await fetch(base()+'/tools'+(all?'':'/'+id),{method:'POST',headers:{'X-Tool-Action':'revoke'}});
      if(!removed.ok) throw new Error('撤销授权失败，请重试。');
      if(request!==opening) return;
      say(all?'已清除当前项目的工具授权':'已撤销该工具的授权');
      return refreshTools();
    }
    const project=current,url=base()+'/tools/'+id,wasOpen=dialog.open;
    const res=await fetch(url);
    if(!res.ok) throw new Error((await res.json()).error || '工具已移除或不可用，请刷新工具面板。');
    const tool=await res.json();
    if(request!==opening || project!==current || wasOpen!==dialog.open) return;
    const grant=JSON.stringify([url,tool.version,tool.cwd]);
    const elevated=tool.unityBuild || tool.downloadZip || tool.commands.length || tool.writes.length;
    const protectedTool=tool.workspace || elevated;
    let remember=false;
    if(protectedTool && !tool.authorized) {
      if(action!=='tools-allow' || $('#tool-permission')?.dataset.version!==grant) {
        modal(tool.name,`<div id="tool-permission" data-version="${e(grant)}"><p>${e(tool.description)}</p>
          <p>来源 <code>${e(id)}</code><br>工作目录 <code>${e(tool.cwd)}</code></p>
          ${tool.unityBuild?'<p class="project-alert">允许构建 Unity Windows x64。编辑器在沙箱外以本机账户运行，工程脚本和插件可访问本机文件和网络。永久授权涵盖后续工程更新，构建时不再审批。仅授权可信工程。</p>':''}
          ${tool.downloadZip?'<p>可将共享工程内可浏览的子目录压缩并下载到本机。</p>':''}
          ${tool.workspace?'<p>可读取共享工程中可浏览的文件。</p>':''}
          ${tool.writes.length?'<strong>可创建或覆盖以下文件</strong><pre>'+e(tool.writes.join('\n'))+'</pre>':''}
          ${tool.commands.length?`<strong>可执行以下本地命令</strong>
            ${tool.commands.map(c=>'<pre>'+e(c.id+'  '+JSON.stringify([c.program,...c.args]))+'</pre>').join('')}
            <p class="project-alert">命令以工作站账户运行，可联网、修改工程外的文件或执行其他程序。依赖脚本变化不会触发重新授权。请仅授权可信工具和工程。</p>`:''}
          <label class="choice"><input type="checkbox" id="tool-remember" checked>在本机永久授权此项目中的该工具</label>
          <p class="metadata">工具代码或权限变化后会重新询问。可在项目工具面板随时撤销。取消勾选则仅本次打开有效。</p>
          <div class="section actions">${button('modal-close','取消')}${button('tools-allow','授权并运行',id,'primary')}</div></div>`);
        return;
      }
      remember=$('#tool-remember').checked;
    }
    let token;
    if(protectedTool) {
      const approval=await fetch(url,{method:'POST',headers:{'X-Tool-Action':tool.authorized?'resume':'approve',
        'X-Tool-Version':tool.version,'X-Tool-Remember':remember?'yes':'no'}});
      const result=await approval.json();
      if(!approval.ok) throw new Error(result.error);
      token=result.key;
      if(request!==opening || project!==current || wasOpen!==dialog.open) return release({url,token});
    }
    if(protectedTool) session={tool,url,token};
    modal(tool.name,`<iframe id="tool-frame" title="${e(tool.name)}" sandbox="allow-scripts allow-downloads"
      src="${e(url)}?version=${tool.version}"></iframe><div class="actions">${button('modal-close',elevated?'停止并返回工具面板':'返回工具面板')}
      <span id="tool-status" role="status"></span></div>`);
  }
  return {sync,click,view};
})();

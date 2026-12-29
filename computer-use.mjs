// Room workers are otherwise unattended. This policy enables MCP questions,
// not shell escalation or permission changes. The client still filters each one.
export const desktopApprovalPolicy = {granular:{
  sandbox_approval:false, rules:false, skill_approval:false,
  request_permissions:false, mcp_elicitations:true
}};

export function desktopRequest(params) {
  const meta=params?._meta;
  const schema=params?.requestedSchema;
  // Both the Windows helper and the unified client use the same connector.
  // The REPLs also host unrelated tools. Never infer access from prompt text.
  if(!['node_repl','cua_repl'].includes(params?.serverName) ||
    meta?.connector_id!=='computer-use' || meta.codex_approval_kind!=='mcp_tool_call' ||
    params.mode!=='form' || schema?.type!=='object' || !schema.properties ||
    typeof schema.properties!=='object' || Array.isArray(schema.properties) ||
    Object.keys(schema.properties).length || (schema.required!=null &&
      (!Array.isArray(schema.required) || schema.required.length))) return null;

  const target=meta.tool_params;
  if(!target || Object.keys(target).length!==1 || typeof target.app!=='string' ||
    !target.app.trim() || target.app.length>1024 || /[\p{Cc}\p{Cf}]/u.test(target.app)) return null;
  const label=Array.isArray(meta.tool_params_display) &&
    meta.tool_params_display.find(field=>field?.name==='app')?.value;
  const name=typeof label==='string' && label.length<=128 && !/[\p{Cc}\p{Cf}]/u.test(label) && label.trim();
  return {app:target.app,name:name || target.app};
}

// Only explicit approvals live beyond a run. Never reconstruct a grant from
// the historical approval cards (they may have arrived via project sync).
export function createDesktopAccess({store,askApproval,event}) {
  const grants=new Map();
  // Keep the same foreground desktop between observing a control and typing.
  // Ordinary runs never acquire this lease.
  let owner;
  const waiting=new Map();
  function release(runId) {
    if(owner!==runId) return;
    owner=undefined;
    const next=waiting.values().next().value;
    if(next) next(true);
  }
  function acquire(runId,signal) {
    if(signal.aborted) return false;
    if(!owner || owner===runId) { owner=runId; return true; }
    event(runId,'另一名员工正在操作电脑，等待桌面空闲');
    return new Promise(resolve=>{
      const cancel=()=>finish(false);
      const finish=ok=>{
        waiting.delete(runId);
        signal.removeEventListener('abort',cancel);
        if(ok) owner=runId;
        resolve(ok);
      };
      waiting.set(runId,finish);
      signal.addEventListener('abort',cancel,{once:true});
    });
  }
  const key=run=>JSON.stringify([run.projectId,run.workerId,run.taskId]);
  function forget(match) {
    for(const [id,entry] of grants) if(match(entry)) grants.delete(id);
  }
  function forRun(run,signal) {
    // Project topics can span the whole life of a project. Manual consent
    // covers one execution there, even though the topic has a task record.
    const taskScoped=!!run.taskId&&!run.topicRun;
    let pending,denied=false,reported=false;
    const worker=()=>store.get('workers',run.workerId);
    const active=()=>!signal.aborted && ['running','waiting'].includes(store.get('runs',run.id)?.status);
    let allowedHere=false;
    const granted=()=>taskScoped ? grants.has(key(run)) : allowedHere;
    async function reserve(combined) {
      if(!await acquire(run.id,combined)) return false;
      if(active() && !combined.aborted && (granted() || worker()?.computerUseAutoApprove===true)) return true;
      release(run.id);
      return false;
    }
    async function decide({app,name},requestSignal) {
      if(!active() || requestSignal?.aborted || denied) return false;
      const combined=requestSignal?AbortSignal.any([signal,requestSignal]):signal;
      const w=worker();
      if(w?.engine!=='codex' || w.dismissedAt || w.projectId!==run.projectId) return false;
      const automatic=w.computerUseAutoApprove===true;
      if(automatic || granted()) {
        if(!reported) event(run.id,automatic?'已按员工设置自动批准电脑操作':'已沿用该员工在本任务中的电脑操作授权');
        reported=true;
        return reserve(combined);
      }
      const target=name===app ? app : name+'（'+app+'）';
      const duration=taskScoped?'本任务':'本轮对话';
      const description=w.name+' 请求操作电脑，首个应用为 '+target+'。\n'+
        '批准后，该员工在'+duration+'内可以查看应用窗口、将截图交给模型、操作键盘和鼠标。访问其他应用不再询问。请留意前台窗口。';
      const yes=await askApproval(run,description,combined,'computer-use');
      if(!active() || combined.aborted) return false;
      denied=!yes;
      reported=true;
      if(yes) {
        if(taskScoped) grants.set(key(run),{projectId:run.projectId,workerId:run.workerId,taskId:run.taskId});
        else allowedHere=true;
      }
      event(run.id,yes?'已批准该员工在'+duration+'内操作电脑':'电脑操作被拒绝，本轮不再申请');
      if(!yes) release(run.id);
      return yes && reserve(combined);
    }
    return async (target,requestSignal)=>{
      if(!pending) pending=decide(target,requestSignal).finally(()=>{pending=undefined;});
      const accepted=await pending;
      return accepted && active() && !requestSignal?.aborted;
    };
  }
  return {forRun,forget,release};
}

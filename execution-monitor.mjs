import { isProvisioningFailure } from './codex-runtime.mjs';

const minute=60_000;
const idleInterval=5*minute;
const systemClock={now:Date.now,setTimeout,clearTimeout};
const iso=time=>new Date(time).toISOString();

// Each running CLI assignment owns one clock. Never race the driver with a
// rejecting Promise: its workspace stays occupied until the process exits.
export function executionMonitor({parent,minutes,update,report,clock=systemClock}) {
  const controller=new AbortController();
  const signal=AbortSignal.any([parent,controller.signal]);
  let last=clock.now(),saved=last,deadline=last+minutes*minute;
  let idle=false,pausedAt=null,finished=false,timer,probe;
  const clear=()=>clock.clearTimeout(timer);
  function arm(at) {
    clear();
    if(finished || signal.aborted || pausedAt!==null) return;
    timer=clock.setTimeout(check,Math.max(0,Math.min(deadline,at)-clock.now()));
    timer.unref?.();
  }
  function stop(code,message) {
    const reason=Object.assign(new Error(message),{code});
    report(message);
    controller.abort(reason);
  }
  function check() {
    if(finished || signal.aborted || pausedAt!==null) return;
    const now=clock.now();
    if(now>=deadline) return stop('timeout','本次执行已达到 '+minutes+' 分钟上限。');
    if(now-last<idleInterval) return arm(last+idleInterval);
    let alive;
    try { alive=probe?.(); } catch { /* Unknown health is not a disconnect. */ }
    if(alive===false) return stop('network','长时间没有进展，检查发现执行进程或通信通道已断开。');
    if(!idle) {
      idle=true;
      update({idleSince:iso(last),lastActivityAt:iso(last)});
      report('已连续 5 分钟没有新活动，'+(alive?'进程和通信通道仍连接':'尚未确认进程状态')+'，继续等待。');
    }
    arm(now+idleInterval);
  }
  function activity() {
    if(finished || signal.aborted || pausedAt!==null) return;
    last=clock.now();
    if(idle || last-saved>=15_000) {
      if(idle) report('已收到新的执行活动。');
      update({lastActivityAt:iso(last),idleSince:null});
      idle=false;
      saved=last;
    }
  }
  function pause() {
    if(finished || signal.aborted || pausedAt!==null) return;
    pausedAt=clock.now();
    clear();
    idle=false;
    update({idleSince:null});
  }
  function resume() {
    if(pausedAt===null || finished || signal.aborted) return;
    deadline+=clock.now()-pausedAt;
    pausedAt=null;
    activity();
    arm(last+idleInterval);
  }
  function finish() {
    if(finished) return;
    clear();
    finished=true;
    probe=null;
    parent.removeEventListener('abort',clear);
    update({lastActivityAt:iso(last),idleSince:null});
  }
  update({timeoutMinutes:minutes,lastActivityAt:iso(last),idleSince:null});
  parent.addEventListener('abort',clear,{once:true});
  arm(last+idleInterval);
  return {signal,activity,pause,resume,finish,health:fn=>{probe=fn;},
    get failure(){return controller.signal.aborted?controller.signal.reason:null;}};
}

const hints={
  permission:'检查员工的工具权限和已交接的资料，或转交给有权限的员工。',
  auth:'检查该员工的 CLI 登录或 API 密钥，恢复连接后再重试。',
  model:'在「设置模型」核对模型和推理强度。',
  network:'检查网络、代理和驱动连接，确认原步骤已停止后再重试。',
  quota:'检查余额或限流状态，待额度恢复后再试。',
  timeout:'核对执行记录和已发生的外部操作，可拆分任务或在「设置模型」调整时限。',
  empty:'检查会话中是否有工具请求受阻，核对结果后再决定重试或转交。',
  protocol:'检查驱动版本和回复格式，必要时重试该步骤。',
  unavailable:'检查驱动是否安装、版本是否支持，以及工作站能否找到它。',
  'codex-runtime':'请检查 Codex 安装，确认 Windows 沙箱可正常启动后再重试。无需扩大项目权限。',
  unconfirmed:'先核对原会话和外部操作，确认没有重复执行风险再重试。',
  recovery:'请核对工位文件及快照，确认恢复成功前不要重复执行。',
  execution:'查看本步执行记录，解决问题后重试或转交。'
};

function category(err,message) {
  if(err.code==='CODEX_RUNTIME_UNAVAILABLE' || isProvisioningFailure(message)) return 'codex-runtime';
  if(err.permissionDenied) return 'permission';
  if(err.emptyResponse) return 'empty';
  if(Object.hasOwn(hints,err.code)) return err.code;
  if(err.name==='TimeoutError' || /超时|timed? ?out|deadline exceeded/i.test(message)) return 'timeout';
  if(/额度|余额|限流|过于频繁|quota|rate.limit|resource.exhausted|API 返回 (402|429)/i.test(message)) return 'quota';
  if(/需要登录|未登录|API Key|登录失效|认证失败|authentication|unauthenticated|unauthorized|API 返回 (401|403)/i.test(message)) return 'auth';
  if(/权限|工具审批|permission denied|access denied/i.test(message)) return 'permission';
  if(/网络|无法连接|连接已关闭|途中断开|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket|API 返回 5\d\d/i.test(message)) return 'network';
  if(/CLI 启动失败|找不到驱动|not installed/i.test(message)) return 'unavailable';
  if(/模型不|没有这个模型|推理强度|unknown model|invalid model/i.test(message)) return 'model';
  if(/没有返回文字|没有返回数据|未返回最终答复/.test(message)) return 'empty';
  if(err instanceof SyntaxError || /回复格式|无效数据|未返回完整/.test(message)) return 'protocol';
  return 'execution';
}

// Retain actionable local validation errors. Do not echo raw service bodies,
// credential fragments or provider transcripts into the shared meeting.
export function failureFeedback(err,{recoveryError,unconfirmed,snapshotPhase}={}) {
  const message=String(err.message || err);
  const failureKind=recoveryError?'recovery':unconfirmed || err.unconfirmedTurn?'unconfirmed':category(err,message);
  let error=message;
  if(failureKind==='recovery') error='未能完全恢复开工前的文件快照，已停止自动重试。';
  else if(failureKind==='unconfirmed') error='无法确认执行结果或追加要求是否送达，已停止自动重试。';
  else if(failureKind==='codex-runtime') error='Codex 无法启动 Windows 沙箱，本次执行已停止。';
  else if(err instanceof SyntaxError) error='执行端返回的内容不是有效的结构化回复。';
  else if(/(?:Bearer\s|sk-[\w-]+|(?:token|key|password|secret)\s*[:=]|https?:\/\/|[\r\n])/i.test(error)) {
    error='执行未完成，原始诊断可能包含敏感信息。';
  }
  const suggestion=hints[failureKind];
  return {failureKind,suggestion,error:((snapshotPhase?snapshotPhase+'未能保存。':'')+error).slice(0,1500)};
}

export function mayAutoRetry(failureKind) {
  return ['execution','protocol'].includes(failureKind);
}

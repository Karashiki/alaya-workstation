import {createHash} from 'node:crypto';
import {watch} from 'node:fs';
import { isProvisioningFailure } from './codex-runtime.mjs';

const minute=60_000;
const idleInterval=5*minute;
const systemClock={now:Date.now,setTimeout,clearTimeout};
const iso=time=>new Date(time).toISOString();

// Only fingerprints stay in memory. Never persist raw commands, output or file names.
function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex');
}
function cycleCount(history) {
  let best=1;
  for(let width=1;width<=4;width++) {
    let n=1;
    while((n+1)*width<=history.length &&
      history.slice(-width).every((v,i)=>v===history[history.length-(n+1)*width+i])) n++;
    best=Math.max(best,n);
  }
  return best;
}

export function executionMonitor({parent,minutes,smart=true,update,report,clock=systemClock,cwd}) {
  const controller=new AbortController();
  const signal=AbortSignal.any([parent,controller.signal]);
  let last=clock.now(),contact=last,saved=last,deadline=minutes?last+minutes*minute:Infinity;
  let pausedAt=null,finished=false,timer,probe,steer,watcher,operation='',stage=0,warning=false;
  let state='working',detail='正在处理任务',changedFiles=0,lastLabel=detail;
  const files=new Set(),history=[],textHistory=[];
  let fragment='';
  const clear=()=>clock.clearTimeout(timer);
  const inactive=()=>finished || signal.aborted || pausedAt!==null;
  function publish(status,label,force=false) {
    const now=clock.now();
    if(!force && state===status && now-saved<15000) return;
    state=status;
    saved=now;
    update({monitorState:state,monitorDetail:label,lastActivityAt:iso(contact),lastProgressAt:iso(last),
      idleSince:stage && pausedAt===null?iso(last):null,changedFiles,elapsedMinutes:Math.floor((now-started-waited)/minute)});
  }
  const started=last;
  let waited=0;
  function arm(at) {
    clear();
    if(inactive()) return;
    timer=clock.setTimeout(check,Math.max(0,Math.min(deadline,at)-clock.now()));
    timer.unref?.();
  }
  function stop(code,message) {
    const reason=Object.assign(new Error(message),{code});
    publish('stopping','正在停止并保存阶段成果',true);
    report(message);
    dispose();
    controller.abort(reason);
  }
  function remind(message) {
    if(!steer || inactive()) return;
    try { Promise.resolve(steer(message)).catch(()=>{}); } catch { /* Turn already closed. */ }
  }
  function check() {
    if(inactive()) return;
    const now=clock.now();
    if(now>=deadline) return stop('timeout','本次执行已达到 '+minutes+' 分钟上限。');
    const age=now-last;
    if(age<idleInterval) return arm(last+idleInterval);
    let alive;
    try { alive=probe?.(); } catch { /* unknown health */ }
    if(alive===false) return stop('network','长时间没有进展，检查发现执行进程或通信通道已断开。');
    const grace=operation?30*minute:0;
    if(smart && age>=30*minute+grace) return stop('stalled','连续 '+(operation?60:30)+' 分钟未观察到有效进展，已停止本次执行。');
    const next=smart && age>=20*minute+grace?3:smart && age>=15*minute+grace?2:1;
    if(next===stage) update({elapsedMinutes:Math.floor((now-started-waited)/minute),lastActivityAt:iso(contact)});
    if(next!==stage) {
      stage=next;
      const message=stage===3?'持续未见进展，等待收尾':stage===2?'疑似停滞，正在核对状态':
        (operation || '暂未收到新进展')+'，'+(alive?'进程仍连接':'连接状态未确认');
      report(message);
      publish(operation && stage===1?'long':'idle',message,true);
      if(stage===2) remind('请核对当前操作是否仍在推进，说明已完成内容和阻塞原因，不要反复执行相同操作。');
      if(stage===3) remind('请保存已有成果并汇报未完成项和续作位置。停止无效重试。');
    }
    arm(now+idleInterval);
  }
  function activity(event={}) {
    if(inactive()) return;
    contact=clock.now();
    if(event.type==='pulse') {
      if(contact-saved>=15000) { saved=contact;update({lastActivityAt:iso(contact),elapsedMinutes:Math.floor((contact-started-waited)/minute)}); }
      return;
    }
    if(event.type==='start') {
      operation=event.long?event.label:'';
      detail=event.label || '正在使用工具';
      if(!stage && !warning) publish(operation?'long':'working',detail,detail!==lastLabel);
      lastLabel=detail;
      return;
    }
    if(event.type==='end') { operation=''; return; }
    if(event.type==='artifact') operation='';
    if(event.type==='stream' && warning) return;
    const before=files.size;
    if(event.type==='file') {
      if(files.size<10000) files.add(fingerprint(event.name));
      changedFiles=files.size;
      if(warning && files.size===before) return;
    }
    const tool=event.type==='tool',text=event.type==='text';
    if(tool) operation='';
    let key=event.key;
    if(smart && text && event.chunk) {
      // Group tiny token deltas. Repeating whitespace or a single punctuation
      // token is not enough evidence to interrupt a valid response.
      fragment+=event.chunk;
      if(fragment.length>=64 || event.chunk.length>=16) {
        key=fragment;
        fragment='';
      }
    }
    if(smart && (tool || text) && key) {
      const recent=tool?history:textHistory;
      recent.push(fingerprint(key));
      if(recent.length>40) recent.shift();
      const count=cycleCount(recent);
      const threshold=text?6:event.failed?3:4;
      if(count>=threshold) {
        if(count>=threshold*2) return stop('loop','检测到重复执行且结果未变化，已停止本次执行。');
        if(!warning) {
          warning=true;
          report('疑似重复执行，正在等待新的结果或处理方式。');
          publish('loop','重复操作或输出，等待调整',true);
          remind('多次操作返回了相同结果。请停止重复尝试，换用其他方法或保存成果并报告阻塞原因。');
        }
        return;
      }
      if(count>1) return;
    }
    if(files.size!==before || event.type==='artifact') {
      history.length=0;
      textHistory.length=0;
    }
    if(tool) { textHistory.length=0; fragment=''; }
    if(warning && text && (history.length || !key)) return;
    if(stage) report('已收到新的执行进展。');
    const recovered=stage || warning;
    warning=false;
    stage=0;
    last=contact;
    detail=operation || event.label || '正在处理任务';
    publish(operation?'long':'working',detail,recovered || detail!==lastLabel);
    lastLabel=detail;
  }
  function pause() {
    if(inactive()) return;
    pausedAt=clock.now();
    clear();
    publish('approval','等待审批，计时已暂停',true);
  }
  function resume() {
    if(pausedAt===null || signal.aborted || finished) return;
    const duration=clock.now()-pausedAt;
    deadline+=duration;
    waited+=duration;
    pausedAt=null;
    activity();
    arm(last+idleInterval);
  }
  function dispose() { clear(); watcher?.close(); }
  function finish() {
    if(finished) return;
    dispose();
    finished=true;
    probe=steer=null;
    parent.removeEventListener('abort',dispose);
    update({lastActivityAt:iso(contact),lastProgressAt:iso(last),changedFiles,idleSince:null});
  }
  update({timeoutMinutes:minutes ?? null,smartMonitor:smart,monitorState:state,monitorDetail:detail,
    lastActivityAt:iso(contact),lastProgressAt:iso(last),idleSince:null,changedFiles:0,elapsedMinutes:0});
  parent.addEventListener('abort',dispose,{once:true});
  if(cwd && smart && !signal.aborted) {
    try {
      watcher=watch(cwd,{recursive:process.platform==='win32',persistent:false},(_,name)=>{
        if(!name || /(^|[\\/])(?:\.|Library[\\/]|Temp[\\/]|Logs[\\/]|node_modules[\\/]|obj[\\/])|(?:\.log|\.tmp)$/i.test(name)) return;
        activity({type:'file',name,label:'工程文件发生变化'});
      });
      watcher.on('error',()=>watcher.close());
    } catch { /* Event feeds remain active on unsupported volumes. */ }
  }
  arm(last+idleInterval);
  return {signal,activity,pause,resume,finish,health:fn=>{probe=fn;},steer:fn=>{steer=fn;},
    get failure(){return controller.signal.aborted?controller.signal.reason:null;}};
}
const hints={
  stalled:'核对最近进展与阶段成果，排除阻塞后再续做。',
  loop:'请调整任务要求或解决重复报错后再续做。',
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

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { getEngine, isApi, nativeSession } from './providers.mjs';
import { directorySummary, toolPlan } from './gemini-tools.mjs';

const profiles=new Set(['standard','development','testing']);
const modes=new Set(['auto','strict','files']);
const budgets=new Set(['auto','standard','long','fixed','smart-limit']);
const simpleTest=new Set(['npm test','npm run test','node --test','dotnet test','pytest']);
const simpleBuild=/^(?:npm run build|dotnet build)$/;
const unity=/^(?:Unity(?:\.exe)?|"[A-Za-z]:\\[\w .\\-]+\\Unity\.exe") -batchmode(?: -quit)? -projectPath \. (?:-runTests -testPlatform (?:EditMode|PlayMode)(?: -testResults [\w-]+\.xml)?|-executeMethod [a-zA-Z_][\w.]*) (?:-logFile [\w-]+\.log)$/i;

function trustedCommand(line,profile) {
  if(typeof line!=='string' || !line || line.length>400 || /[\r\n]|[.]{2}/.test(line)) return false;
  if(simpleTest.has(line) || (profile==='development' && simpleBuild.test(line))) return true;
  return unity.test(line) && (profile==='development' || / -runTests /i.test(line));
}

// Settings are controlled only by the employee form. A role description,
// document, assignment or model reply never grants a tool permission.
export function workerPolicy(engine,data,current={}) {
  const timeBudget=data.timeBudget===undefined ? current.timeBudget ?? 'auto' : data.timeBudget;
  if(!budgets.has(timeBudget)) throw new Error('请选择有效的执行时限');
  const timer={timeBudget};
  if(['fixed','smart-limit'].includes(timeBudget)) {
    const value=data.limitMinutes===undefined?current.limitMinutes:data.limitMinutes;
    if(!Number.isSafeInteger(value) || value<1 || value>Math.floor(Number.MAX_SAFE_INTEGER/60000))
      throw new Error('最长执行时间必须是有效的正整数分钟');
    timer.limitMinutes=value;
  } else if(current.limitMinutes!==undefined) timer.limitMinutes=undefined;
  if(isApi(engine)) return timeBudget==='auto' && !current.timeBudget?{}:timer;
  if(!nativeSession(engine)) {
    const cliWorkspace=data.cliWorkspace ?? current.cliWorkspace ?? false;
    if(typeof cliWorkspace!=='boolean' || (cliWorkspace && !getEngine(engine)?.workspace)) throw new Error('此驱动不支持该工程权限设置');
    return {cliWorkspace,...(timeBudget==='auto' && !current.timeBudget?{}:timer)};
  }
  // Only an explicit per-employee opt-out disables the terminal sandbox.
  const terminalSandbox=data.terminalSandbox===undefined ? current.terminalSandbox!==false : data.terminalSandbox;
  if(typeof terminalSandbox!=='boolean') throw new Error('终端沙箱设置必须为开启或关闭');
  if(engine==='codex') {
    const computerUseAutoApprove=data.computerUseAutoApprove===undefined
      ? current.computerUseAutoApprove===true : data.computerUseAutoApprove;
    if(typeof computerUseAutoApprove!=='boolean') throw new Error('自动批准电脑操作必须为开启或关闭');
    return {...timer,terminalSandbox,computerUseAutoApprove};
  }
  const executionMode=data.executionMode===undefined ? current.executionMode ?? 'auto' : data.executionMode;
  if(!modes.has(executionMode)) throw new Error('请选择有效的 Gemini 执行策略');
  const toolProfile=data.toolProfile===undefined ? current.toolProfile ?? 'standard' : data.toolProfile;
  if(!profiles.has(toolProfile)) throw new Error('请选择有效的 Gemini 工具权限');
  const lines=data.allowedCommands===undefined ?
    (current.toolProfile===toolProfile ? current.allowedCommands ?? [] : []) : data.allowedCommands;
  if(!Array.isArray(lines) || lines.length>12 || (toolProfile==='standard' && lines.length)) {
    throw new Error('资料岗位不能预授权脚本，其他岗位最多指定 12 条命令');
  }
  if(lines.some(line=>!trustedCommand(line,toolProfile))) {
    throw new Error('请仅填写支持的完整测试或构建命令，测试岗位不能授权构建。具体格式见使用说明。');
  }
  return {...timer,executionMode,terminalSandbox,toolProfile,allowedCommands:[...new Set(lines)]};
}

export function budgetMinutes(worker) {
  if(worker.timeBudget==='long') return 60;
  if(worker.timeBudget==='standard') return 30;
  if(['fixed','smart-limit'].includes(worker.timeBudget)) return worker.limitMinutes;
  return null;
}

const target=dir=>dir.split(path.sep).join('/');
const read=dir=>'read_file('+target(dir)+')';
const write=dir=>'write_file('+target(dir)+')';
// Bare commands match prefixes on some platforms. Anchor even the fixed
// directory listings, so additional arguments do not match a grant.
const exact=line=>'command(regex:^'+line.replace(/[.*+?^$()|[\]\\]/g,'\\$&')+'$)';

// Apply the same ceiling at dispatch, after user restrictions are merged.
// A missing policy must never turn into a normal, file-enabled CLI turn.
export function geminiExplorationSettings(cwd,settings) {
  const rules=settings?.permissions;
  if(!Array.isArray(rules?.allow) || !Array.isArray(rules?.ask) || !Array.isArray(rules?.deny))
    throw Object.assign(new Error('探索执行缺少独立的 Gemini 权限设置。'),{code:'permission'});
  const tests=new Set([...simpleTest].map(exact));
  const allow=rules.allow.filter(v=>v===read(cwd) || v===write(cwd) || tests.has(v));
  const deny=new Set([...rules.deny,write(path.join(cwd,'.inputs')),'mcp(*)','read_url(*)','execute_url(*)']);
  if(!allow.some(v=>tests.has(v))) deny.add('command(*)');
  return {enableTerminalSandbox:true,allowNonWorkspaceAccess:false,
    toolPermission:settings.toolPermission==='strict'?'strict':'request-review',
    permissions:{allow,ask:[...rules.ask],deny:[...deny]}};
}

export function geminiPolicy(store,worker,run,cwd,readOnly=false,supplements=[]) {
  const root=store.projectDir(worker.projectId);
  const permissions={allow:[],ask:[],deny:[]};
  const {allow,deny}=permissions;
  const {executionMode,allowedCommands,terminalSandbox}=workerPolicy('gemini',worker);
  // A scheduled run keeps the decision across follow-ups. Legacy runs never
  // opted out. Unscheduled routing decisions use the employee's current value.
  const enableTerminalSandbox=run ? !!run.sandboxId || run.terminalSandbox!==false : terminalSandbox;
  const settings={enableTerminalSandbox,allowNonWorkspaceAccess:false,toolPermission:'request-review',permissions};
  const plan=readOnly ? {contextOnly:true} : toolPlan(run,executionMode,supplements);
  if(plan.contextOnly) {
    deny.push('write_file(*)','read_file(*)','command(*)','mcp(*)','read_url(*)','execute_url(*)');
    return {settings,commands:[],contextOnly:true};
  }
  if(run.workerId!==worker.id || run.projectId!==worker.projectId || path.relative(cwd,store.runDir(run))) {
    throw Object.assign(new Error('工作目录与本轮授权不一致。'),{code:'permission'});
  }
  if(run.sandboxId) {
    if(run.sandboxId!==run.roomId || !run.exploration || run.shared || run.projectChat || run.isolated)
      throw Object.assign(new Error('探索目录和当前话题不匹配。'),{code:'permission'});
    const commands=plan.test && toolPlan(run,'auto',supplements).test ?
      allowedCommands.filter(line=>simpleTest.has(line)) : [];
    allow.push(read(cwd),write(cwd),...commands.map(exact));
    deny.push(read(root),write(root));
    return {settings:geminiExplorationSettings(cwd,settings),commands};
  }
  const relative=path.relative(cwd,root);
  const list=dir=>process.platform==='win32'?'Get-ChildItem -Force '+dir:'ls -la '+dir;
  const roots=new Map([['Workspace',cwd]]);
  const commands=plan.list?[list('.')]:[];
  allow.push(read(cwd),write(cwd));
  deny.push(write(path.join(cwd,'.inputs')));
  for(const folder of ['Docs','Resources','Deliverables']) {
    const dir=path.join(root,folder);
    // Never expand an approved root through a moved or linked directory.
    const stat=lstatSync(dir,{throwIfNoEntry:false});
    if(!stat) continue;
    if(!stat.isDirectory() || stat.isSymbolicLink() || path.relative(dir,realpathSync.native(dir))) {
      throw Object.assign(new Error('项目资料目录不可用，请核查目录和链接。'),{code:'permission'});
    }
    allow.push(read(dir));
    deny.push(write(dir));
    roots.set(folder,dir);
    if(plan.list) commands.push(list(path.join(relative,folder)));
  }
  deny.push(read(path.join(root,'Management')),read(path.join(root,'Knowledge')));
  if(run.shared) deny.push(read(path.join(root,'Employees')));
  else {
    deny.push(read(path.join(root,'Shared')));
    for(const w of store.rows('workers')) {
      if(w.projectId===worker.projectId && w.id!==worker.id && w.workspace) deny.push(read(w.workspace));
    }
    for(const part of ['Profile','Memory','Tasks']) deny.push(read(path.join(worker.workspace,part)));
  }
  for(const p of store.rows('projects')) {
    if(p.id!==worker.projectId && p.workspace) deny.push(read(p.workspace));
  }
  for(const line of allowedCommands) {
    const isTest=simpleTest.has(line) || / -runTests /i.test(line);
    if(isTest?plan.test:plan.build) commands.push(line);
  }
  allow.push(...commands.map(exact));
  if(!commands.length) deny.push('command(*)','mcp(*)','read_url(*)','execute_url(*)');
  const policy={settings,commands};
  if(plan.inventory) {
    // Node's enumeration happens outside the CLI. Skip it when additional
    // user rules could restrict visibility instead of trying to emulate them.
    const merged=withUserRestrictions(settings);
    const restricted=merged.toolPermission==='strict' || merged.permissions.ask.length ||
      merged.permissions.deny.length!==deny.length;
    if(restricted) policy.skipped=true;
    else policy.inventory=directorySummary(roots);
  }
  return policy;
}

// Preserve stricter user rules even when the CLI replaces an entire array
// with the session overlay. Do not copy unrelated settings or credentials.
export function withUserRestrictions(settings,filename=path.join(homedir(),'.gemini','antigravity-cli','settings.json')) {
  let user;
  try {
    user=JSON.parse(readFileSync(filename,'utf8').replace(/^\uFEFF/,''));
    const permissions={...settings.permissions};
    for(const key of ['ask','deny']) {
      const rules=user.permissions?.[key] ?? [];
      if(!Array.isArray(rules) || rules.some(rule=>typeof rule!=='string')) throw new Error();
      permissions[key]=[...new Set([...permissions[key],...rules])];
    }
    return {...settings,permissions,toolPermission:user.toolPermission==='strict'?'strict':settings.toolPermission};
  } catch(error) {
    if(error.code==='ENOENT') return settings;
    throw Object.assign(new Error('无法读取 Antigravity CLI 的审批规则，请检查用户 settings.json。'),{code:'permission'});
  }
}

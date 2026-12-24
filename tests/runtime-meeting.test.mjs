import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createStore} from '../store.mjs';
import {createStudio} from '../studio.mjs';

const reply=value=>({text:JSON.stringify(value)});
const absolute=path=>path.replaceAll('\\','/');

async function until(check,label) {
  for(let i=0;i<600;i++) {
    const result=check();
    if(result) return result;
    await delay(10);
  }
  assert.fail('等待超时：'+label);
}

function permits(allow,command) {
  return allow.some(rule=>{
    const match=/^command\((.*)\)$/.exec(rule);
    if(!match) return false;
    return match[1].startsWith('regex:')?new RegExp(match[1].slice(6)).test(command):match[1]===command;
  });
}

test('模拟 Gemini 协作会议中各岗位的权限边界、只读调整、权限受阻及转交',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alaya-runtime-'));
  const calls=[],checks=[],team=[];
  let plans=0,studio,store;
  // Use a synthetic home and model catalog even when a real CLI is installed.
  const env={HOME:root,USERPROFILE:root,CODEX_HOME:root,CODEX_BIN:join(root,'no-codex'),AGY_BIN:join(root,'no-agy')};
  const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  t.after(async()=>{
    try {
      studio?.shutdown();
      for(const call of calls) call.finish({text:'结束模拟'});
      if(studio) await until(()=>studio.idle(),'释放模拟员工');
    } finally {
      for(const [key,value] of Object.entries(saved)) {
        if(value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
      store?.close();
      rmSync(root,{recursive:true,force:true,maxRetries:3});
    }
  });
  assert.equal(homedir(),root);
  writeFileSync(join(root,'models_cache.json'),JSON.stringify({models:[{slug:'fixture'}]}));

  store=createStore(join(root,'data'));
  studio=createStudio(store,{maxConcurrent:3,availability:()=>({gemini:true}),runAgent:async options=>{
    const schema=options.outputSchema?.properties;
    if(schema?.changes) {
      checks.push(options);
      return reply({summary:'已记录补充说明',changes:[]});
    }
    if(schema?.action) {
      const first=++plans===1;
      const assignments=team.map(w=>({workerId:w.id,kind:'work',instruction:w.role,artifactIds:[]}));
      return reply({title:'版本协作',summary:first?'分配工作':'汇总结果',action:first?'dispatch':'deliver',
        deliveryType:'conversation',assignments:first?assignments:[],artifactIds:[],reviewerIds:[]});
    }
    const gate=Promise.withResolvers();
    calls.push({...options,finish:gate.resolve,fail:gate.reject});
    return gate.promise;
  }});
  const act=(action,data)=>studio.action({action,...data});
  const p=act('project.create',{name:'模拟测试',pm:{name:'主持',engine:'gemini'}});
  const hire=(name,role,toolProfile,allowedCommands,timeBudget,executionMode)=>act('worker.create',{
    projectId:p.id,name,role,engine:'gemini',toolProfile,allowedCommands,timeBudget,executionMode
  });
  const writer=hire('资料员','查看项目目录并整理文档','standard',[],'auto');
  const developer=hire('开发','制作工程','development',['npm run build'],'long','strict');
  const tester=hire('测试','独立运行测试','testing',['npm test'],'standard');
  act('worker.configure',{workerId:developer.id,terminalSandbox:false});
  writeFileSync(join(p.workspace,'Docs','会议目标.md'),'文档内容不得自动加入');
  team.push(writer,developer,tester);
  const {id:meetingId}=act('meeting.open',{projectId:p.id,text:'整理文档并制作、验证工程'});
  const room=()=>store.get('meetings',meetingId);
  const runs=w=>store.rows('runs').filter(r=>r.roomId===meetingId && r.workerId===w.id);
  const call=w=>calls.find(c=>c.workerId===w.id);
  await until(()=>team.every(call),'三个岗位同时开工');
  for(const w of team) {
    const {cwd,geminiSettings}=call(w);
    assert.equal(geminiSettings.enableTerminalSandbox,w!==developer);
    const {allow,deny}=geminiSettings.permissions;
    assert.equal(cwd,join(w.workspace,'Workspace'));
    assert.ok(allow.includes('read_file('+absolute(cwd)+')'));
    assert.ok(allow.includes('write_file('+absolute(cwd)+')'));
    assert.ok(deny.includes('write_file('+absolute(join(cwd,'.inputs'))+')'));
    for(const dir of ['Docs','Deliverables','Resources']) {
      assert.ok(allow.includes('read_file('+absolute(join(p.workspace,dir))+')'));
      assert.ok(deny.includes('write_file('+absolute(join(p.workspace,dir))+')'));
    }
    for(const other of team.filter(person=>person!==w)) {
      assert.ok(deny.includes('read_file('+absolute(other.workspace)+')'));
      assert.ok(!allow.some(rule=>rule.includes(absolute(other.workspace))));
    }
    assert.ok(!allow.some(rule=>/^(?:read_file|write_file|command)\(\*\)$/.test(rule)));
    const ls=process.platform==='win32'?'Get-ChildItem -Force ':'ls -la ';
    assert.equal(permits(allow,ls+'.'),w===developer);
    assert.equal(deny.includes('command(*)'),w===writer);
    assert.equal(call(w).prompt.includes('会议目标.md'),w===writer);
    assert.ok(!call(w).prompt.includes('文档内容不得自动加入'));
    assert.ok(!permits(allow,ls+'..'));
    assert.equal(permits(allow,'npm run build'),w===developer);
    assert.equal(permits(allow,'npm test'),w===tester);
    assert.equal(permits(allow,'npm run build && npm test'),false);
    assert.equal(runs(w)[0].timeoutMinutes,w===writer?null:w===developer?60:30);
  }

  act('meeting.say',{meetingId,text:'保留原有分工，汇总时说明验证结果。'});
  await until(()=>checks.length && !room().adjustmentId,'占满执行名额时仍能判断补充要求');
  assert.equal(checks.length,1);
  assert.equal(checks[0].workerId,p.pmId);
  assert.equal(checks[0].readOnly,true);
  const {allow,deny}=checks[0].geminiSettings.permissions;
  assert.ok(deny.includes('write_file(*)'));
  assert.ok(deny.includes('command(*)'));
  assert.ok(!allow.some(rule=>/^(?:command|write_file)\(/.test(rule)));

  const draft=join(call(developer).cwd,'未完成.txt');
  writeFileSync(draft,'未交付');
  call(developer).fail(Object.assign(new Error('工具审批未通过'),{code:'permission',permissionDenied:true}));
  await until(()=>runs(developer)[0].status==='failed','记录权限阻塞');
  const [failed]=runs(developer);
  assert.equal(failed.failureKind,'permission');
  assert.ok(failed.suggestion?.trim());
  assert.ok(!existsSync(draft));
  assert.equal(runs(developer).length,1);
  assert.equal(room().status,'working');

  const next=hire('替补开发','接替原任务','standard',[],'standard');
  act('meeting.transfer',{meetingId,revision:room().revision,runId:failed.id,workerId:next.id});
  const replacement=await until(()=>call(next),'接替人开工');
  assert.equal(replacement.geminiSettings.enableTerminalSandbox,true);
  assert.ok(replacement.prompt.includes(developer.role));
  assert.equal(permits(replacement.geminiSettings.permissions.allow,'npm run build'),false);
  assert.equal(runs(next)[0].timeoutMinutes,30);
  for(const w of [writer,tester]) {
    assert.equal(call(w).signal.aborted,false);
    assert.equal(runs(w)[0].status,'running');
    call(w).finish({text:'按原要求交付'});
  }
  replacement.finish({text:'接替完成'});
  await until(()=>room().status==='review' && studio.idle(),'交付待验收');
  for(const w of [...team,next]) assert.equal(runs(w).length,1);
  assert.equal(calls.length,4);
});

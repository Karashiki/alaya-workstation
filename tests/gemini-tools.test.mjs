import assert from 'node:assert/strict';
import test from 'node:test';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {linkSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {geminiPolicy} from '../worker-policy.mjs';
import {toolPlan} from '../gemini-tools.mjs';

function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-tools-')));
  const env={HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE};
  t.after(()=>{
    for(const [key,value] of Object.entries(env)) {
      if(value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  process.env.HOME=process.env.USERPROFILE=root;
  assert.equal(homedir(),root);
  const settings=join(root,'.gemini','antigravity-cli','settings.json');
  const workspace=join(root,'Employees','3');
  const cwd=join(workspace,'Workspace'),shared=join(root,'Shared','Workspace');
  for(const dir of [cwd,shared,'Resources','Docs','Deliverables','Management','.gemini/antigravity-cli']) {
    mkdirSync(dir===cwd||dir===shared?dir:join(root,dir),{recursive:true});
  }
  const worker={id:'employee',projectId:'p',workspace,toolProfile:'development',allowedCommands:['npm test','npm run build']};
  const store={projectDir:()=>root,runDir:r=>r.shared?shared:cwd,rows:()=>[]};
  const run={workerId:worker.id,projectId:worker.projectId,kind:'work',displayPrompt:'查看项目目录'};
  const policy=(instruction,executionMode='auto',fields={})=>{
    const task={...run,displayPrompt:instruction??run.displayPrompt,...fields};
    return geminiPolicy(store,{...worker,executionMode},task,store.runDir(task));
  };
  return {cwd,shared,root,settings,policy};
}

test('智能策略按需收窄已授权命令，资料策略不启动终端，固定命令沿用完整白名单',t=>{
  const {policy}=fixture(t);
  assert.deepEqual(policy('请运行测试并编译项目').commands,['npm test','npm run build']);
  assert.deepEqual(policy('运行回归测试，分析结果').commands,['npm test']);
  assert.deepEqual(policy('使用 npm run build 构建项目').commands,['npm run build']);
  assert.deepEqual(policy('查看目录，讨论如何运行测试').commands,[]);
  assert.deepEqual(policy('整理编译日志和测试文档').commands,[]);
  const files=policy('查看 Docs 并执行 npm test','files');
  assert.ok(files.inventory);
  assert.deepEqual(files.commands,[]);
  assert.ok(files.settings.permissions.deny.includes('command(*)'));
  assert.ok(files.settings.permissions.allow.some(v=>v.startsWith('write_file(')));
  assert.equal(policy('核对文档','strict').commands.length,6);
  assert.equal(policy('用终端列出项目目录').commands.length,4);
  assert.ok(!policy('不要查看目录，直接撰写文档').inventory);
  assert.ok(policy('核对项目目录。不要编辑文件，不访问其他目录和外部服务。').inventory);
  assert.ok(!policy('仅看附件，不访问其他目录。').inventory);
  assert.ok(policy('你好','auto',{kind:'chat'}).contextOnly);
  const restricted=policy('查看目录并构建工程','strict',{kind:'room-coordinate'});
  assert.deepEqual(restricted.settings.permissions.allow,[]);
  assert.ok(!restricted.inventory);
  for(const fields of [{kind:'handoff'},{kind:'work',assistanceReturn:true}]) {
    assert.deepEqual(policy('执行 npm test','auto',fields).commands,[]);
  }
  const run={kind:'work',displayPrompt:'运行测试'};
  assert.equal(toolPlan(run,'auto',[{content:'禁止使用终端'},{content:'继续'}]).test,false);
});

test('清单限于当前授权目录，排除敏感文件、内部目录和文件正文，超长时明确标记',t=>{
  const {cwd,shared,root,policy}=fixture(t);
  writeFileSync(join(cwd,'本职.md'),'仅文件正文中的内容');
  writeFileSync(join(shared,'共享.md'),'');
  writeFileSync(join(root,'Management','人事.md'),'');
  const docs=join(root,'Docs');
  for(const name of ['普通.md','密钥.txt','login.pem','access-token.md','.env','.$test','$demo.md']) writeFileSync(join(docs,name),'');
  mkdirSync(join(docs,'章节'));
  writeFileSync(join(docs,'章节','第二页.md'),'');
  mkdirSync(join(cwd,'.inputs'));
  for(let i=0;i<85;i++) writeFileSync(join(root,'Resources',i+'.txt'),'');
  const {inventory}=policy();
  assert.doesNotMatch(inventory,/共享\.md|\.inputs|仅文件正文|密钥|login\.pem|access-token|\.env|人事|第二页|\$demo/);
  const {folders}=JSON.parse(inventory.split('\n').at(-1));
  assert.deepEqual(Object.keys(folders),['Workspace','Docs','Resources','Deliverables']);
  assert.deepEqual(folders.Workspace.entries,['本职.md']);
  assert.deepEqual(folders.Docs.entries,['$demo.md','普通.md','章节/']);
  assert.ok(folders.Docs.partial && folders.Resources.partial);
  assert.equal(folders.Resources.entries.length,64);
  const s=policy(undefined,'auto',{shared:true}).inventory;
  assert.match(s,/共享\.md/);
  assert.doesNotMatch(s,/本职\.md/);
});

test('探索执行只允许本话题的文件工具和已授权且明确请求的普通测试，不暴露主项目资料、清单或 Unity',t=>{
  const {root}=fixture(t);
  const project=join(root,'Projects','main');
  const cwd=join(root,'Explorations','p','topic','Workspace');
  mkdirSync(cwd,{recursive:true});
  const store={projectDir:()=>project,runDir:()=>cwd,rows:()=>assert.fail('不能遍历其他工位')};
  const worker={id:'e',projectId:'p',toolProfile:'development',terminalSandbox:false,
    allowedCommands:['npm test','node --test','npm run build','Unity -batchmode -projectPath . -runTests -testPlatform EditMode -logFile results.log']};
  const run={kind:'room-work',projectId:'p',workerId:'e',roomId:'topic',sandboxId:'topic',exploration:true,terminalSandbox:false};
  const produce=(displayPrompt,mode='auto',changes={})=>geminiPolicy(store,{...worker,executionMode:mode},{...run,displayPrompt,...changes},cwd);
  const test=produce('查看项目目录，运行测试并构建工程');
  assert.deepEqual(test.commands,['npm test','node --test']);
  assert.equal(test.inventory,undefined);
  assert.equal(test.settings.enableTerminalSandbox,true);
  assert.equal(test.settings.allowNonWorkspaceAccess,false);
  const local=cwd.replaceAll('\\','/'),main=project.replaceAll('\\','/');
  const {allow,deny}=test.settings.permissions;
  assert.deepEqual(allow,['read_file('+local+')','write_file('+local+')','command(regex:^npm test$)','command(regex:^node --test$)']);
  for(const v of ['write_file('+local+'/.inputs)','read_file('+main+')','write_file('+main+')','mcp(*)','read_url(*)','execute_url(*)'])
    assert.ok(deny.includes(v));
  for(const p of [produce('编写文件'),produce('写入文件，禁止运行测试','strict'),produce('运行测试','files')]) {
    assert.deepEqual(p.commands,[]);
    assert.ok(p.settings.permissions.deny.includes('command(*)'));
  }
  for(const change of [{roomId:'another'},{shared:true},{exploration:false},{isolated:true}])
    assert.throws(()=>produce('编写文件','auto',change),{code:'permission'});
});

test('不收录硬链接和目录链接，拒绝被替换为链接的资料根目录',t=>{
  const {root,policy}=fixture(t);
  const docs=join(root,'Docs'),external=join(root,'Management');
  const target=join(external,'人事.md');
  writeFileSync(target,'');
  const link=dir=>symlinkSync(external,dir,process.platform==='win32'?'junction':'dir');
  try {
    linkSync(target,join(docs,'硬链接.md'));
    link(join(docs,'跳转'));
  } catch(error) {
    if(['EPERM','EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接');
    throw error;
  }
  assert.doesNotMatch(policy().inventory,/人事|跳转|硬链接/);
  renameSync(docs,join(root,'oldDocs'));
  link(docs);
  assert.throws(()=>policy(),{code:'permission'});
});

test('本机严格模式、确认或拒绝规则均阻止自动清单，设置格式异常时拒绝继续',t=>{
  const {settings,policy}=fixture(t);
  for(const user of [{toolPermission:'strict'},{permissions:{deny:['read_file(*)']}},{permissions:{ask:['read_file(*)']}}]) {
    writeFileSync(settings,JSON.stringify(user));
    const restricted=policy();
    assert.equal(restricted.skipped,true);
    assert.equal(restricted.inventory,undefined);
  }
  writeFileSync(settings,'{');
  assert.throws(()=>policy(),{code:'permission'});
});

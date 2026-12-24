import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../server.mjs';

const job={name:'小周',role:'编写说明文档',engine:'codex'};
const read=file=>readFileSync(file,'utf8');
const link=(target,path)=>symlinkSync(target,path,process.platform==='win32'?'junction':'dir');
const sharedDir=p=>join(p.workspace,'Shared','Workspace');
function published(cwd) {
  if(!/[\\/]Shared[\\/]Run-[\w-]+$/.test(cwd)) return cwd;
  assert.ok(!existsSync(cwd),'已完成的副本应清理');
  return join(cwd,'..','Workspace');
}

async function fixture(t,agent) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-workspaces-')));
  const dataDir=join(root,'工作站','.studio'), projectsRoot=join(root,'工作站','Projects');
  const external=join(root,'外部项目 & 文档');
  mkdirSync(external);
  const opened=[], calls=[], picks=[external,''];
  let app, base;
  async function restart() {
    if(app) await app.close();
    app=createServer({dataDir,availability:()=>({codex:true,gemini:true}),
      pickFolder:async()=>picks.shift(),openFolder:async path=>opened.push(path),
      agent:async args=>{
        const {cwd,workerId,prompt,threadId,geminiSettings}=args;
        calls.push({cwd,workerId,prompt,threadId,geminiSettings});
        if(agent) return agent(args);
        writeFileSync(join(cwd,'result.md'),'成稿 '+workerId);
        return {text:'已交稿'};
      }});
    await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
    base='http://127.0.0.1:'+app.server.address().port;
  }
  t.after(async()=>{
    await app?.close();
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,force:true});
  });
  await restart();
  async function act(action,fields={},expected=200) {
    const response=await fetch(base+'/api/action',{method:'POST',headers:{'Content-Type':'application/json',connection:'close'},
      body:JSON.stringify({action,requestId:randomUUID(),...fields})});
    const result=await response.json();
    assert.equal(response.status,expected,action+' '+JSON.stringify(result));
    return result;
  }
  async function finish(runId,status='completed') {
    for(let i=0;i<250;i++){
      const run=app.store.get('runs',runId);
      if(!['queued','running','waiting'].includes(run.status)) {
        assert.equal(run.status,status,run.error);
        return run;
      }
      await delay(10);
    }
    assert.fail('工位未结束执行');
  }
  const project=baseDir=>act('project.create',{name:'同名中文项目',baseDir,pm:job});
  const hire=(p,engine=job.engine)=>act('worker.create',{projectId:p.id,...job,engine});
  const state=async()=> (await fetch(base+'/api/state',{headers:{connection:'close'}})).json();
  const workspaceZip=id=>fetch(base+'/api/projects/'+id+'/workspace.zip',{headers:{connection:'close'}});
  return {root,dataDir,projectsRoot,external,calls,opened,restart,act,project,hire,state,finish,workspaceZip,get base(){return base;},
    get store(){return app.store;},get studio(){return app.studio;}};
}

test('员工收到制作规范，在工位交付的工具自动注册',async t=>{
  const app=await fixture(t,async({cwd})=>{
    mkdirSync(join(cwd,'ProjectTools'));
    writeFileSync(join(cwd,'ProjectTools','count.html'),
      '<!-- alaya-tool {"name":"字数","icon":"文","description":"统计字数"} -->\n<body>统计</body>');
    return {text:'已制作'};
  });
  const p=await app.project(),worker=await app.hire(p);
  const run=await app.act('chat.send',{workerId:worker.id,mode:'new',text:'制作字数统计项目工具，加入工具面板'});
  await app.finish(run.id);
  assert.match(app.calls[0].prompt,/ProjectTools\/.*alaya-tool/);
  const {tools}=await (await fetch(app.base+'/api/projects/'+p.id+'/tools')).json();
  assert.equal(tools[0].owner,worker.id);
  assert.equal(tools[0].workspace,false);
  assert.equal(app.calls.length,1);
});

test('项目工具按项目动态发现、隔离运行、更新和下架，不调用员工',async t=>{
  const app=await fixture(t),p=await app.project(),other=await app.project();
  const root=id=>app.base+'/api/projects/'+id+'/tools';
  const list=async id=>(await fetch(root(id))).json();
  assert.deepEqual((await list(p.id)).tools,[]);
  const dir=join(sharedDir(p),'ProjectTools');
  mkdirSync(dir);
  const file=join(dir,'inspect.html');
  const html='<!-- alaya-tool {"name":"检查","icon":"🔍","description":"检查内容","workspace":true} -->\n<p>测试</p>';
  writeFileSync(file,html);
  writeFileSync(join(dir,'bad.html'),'invalid');
  const worker=app.store.get('workers',p.pmId);
  const personal=join(worker.workspace,'Workspace','ProjectTools');
  mkdirSync(personal);
  writeFileSync(join(personal,'inspect.html'),html);
  const {tools,errors}=await list(p.id);
  assert.equal(tools.length,2);
  assert.equal(errors.length,1);
  assert.equal(tools[0].name,'检查');
  assert.deepEqual((await list(other.id)).tools,[]);
  assert.equal((await fetch(root(other.id)+'/'+worker.id+'/inspect.html')).status,404);
  const url=root(p.id)+'/shared/inspect.html';
  const {version}=await (await fetch(url)).json();
  const run=url+'?version='+version;
  const frame=await fetch(run);
  assert.match(frame.headers.get('Content-Security-Policy'),/sandbox allow-scripts allow-downloads;/);
  assert.match(await frame.text(),/window.alaya/);
  writeFileSync(file,html+'v2');
  assert.equal((await fetch(run)).status,409);
  renameSync(file,file+'.off');
  assert.equal((await list(p.id)).tools.length,1);
  assert.equal((await fetch(run)).status,404);
  assert.equal(app.calls.length,0);
});

test('项目工具显示声明错误，按会话隔离构建与一次性压缩下载',async t=>{
  const app=await fixture(t),p=await app.project(),root=sharedDir(p);
  mkdirSync(join(root,'ProjectTools'));
  const file=join(root,'ProjectTools','sample.html');
  const base=app.base+'/api/projects/'+p.id+'/tools',url=base+'/shared/sample.html';
  for(const [value,re] of [['{bad}',/JSON/],['{"name":"'+'x'.repeat(2050)+'"}',/2048/],
      ['{"name":"a","icon":"b","description":"c","unityBuild":1}',/unityBuild/]]) {
    writeFileSync(file,'<!-- alaya-tool '+value+' -->');
    assert.match((await (await fetch(base)).json()).errors[0],re);
  }
  writeFileSync(file,'<!-- alaya-tool {"name":"a","icon":"b","description":"c","unityBuild":true,"downloadZip":true} -->');
  const {version}=await (await fetch(url)).json();
  const post=(action,target='',key='')=>fetch(url+'?target='+encodeURIComponent(target),{method:'POST',headers:{
    Origin:app.base,'Sec-Fetch-Site':'same-origin','X-Tool-Action':action,'X-Tool-Grant':key,'X-Tool-Version':version}});
  const open=async()=>(await (await post('approve')).json()).key;
  const key=await open(),other=await open();
  const {taskId}=await (await post('build','',key)).json();
  assert.ok(taskId);
  assert.equal((await post('status',taskId,other)).status,404);
  let state;
  for(let i=0;i<100;i++) {
    state=await (await post('status',taskId,key)).json();
    if(state.status!=='running') break;
    await delay(20);
  }
  assert.equal(state.status,'failed');
  assert.ok(state.error);
  for(const path of ['','..','../ProjectTools','C:/Windows']) assert.equal((await post('zip',path,key)).status,400);
  mkdirSync(join(root,'Reports'));
  writeFileSync(join(root,'Reports','report.txt'),'contents');
  writeFileSync(join(root,'Reports','.env'),'private');
  const {ticket}=await (await post('zip','Reports',key)).json();
  const get=()=>fetch(url+'?download='+ticket,{headers:{'Sec-Fetch-Site':'same-origin'}});
  const bytes=Buffer.from(await (await get()).arrayBuffer());
  assert.ok(bytes.includes('report.txt'));
  assert.ok(!bytes.includes('.env'));
  assert.equal((await get()).status,403);
  assert.equal(app.calls.length,0);
});

test('本地工具只执行已授权版本声明的命令和写入，拒绝跨项目、跨站和危险路径',async t=>{
  const app=await fixture(t),p=await app.project(),other=await app.project();
  const dir=join(sharedDir(p),'ProjectTools');
  mkdirSync(dir);
  const file=join(dir,'verify.html');
  const meta={name:'检查',description:'检查文件',icon:'文',writes:['out/文件.txt'],
    commands:[{id:'check',program:process.execPath,args:['-e',"console.log(require('fs').readFileSync('out/文件.txt','utf8'))"]}]};
  const source='<!-- alaya-tool '+JSON.stringify(meta)+' -->\n<body>检查</body>';
  writeFileSync(file,source);
  const url=app.base+'/api/projects/'+p.id+'/tools/shared/verify.html';
  const {version}=await (await fetch(url)).json();
  let token='';
  function post(action,target='',body,headers={},endpoint=url) {
    return fetch(endpoint+'?target='+encodeURIComponent(target),{method:'POST',body,headers:{
      Origin:app.base,'Sec-Fetch-Site':'same-origin','X-Tool-Action':action,'X-Tool-Grant':token,
      'X-Tool-Version':version,...headers}});
  }
  assert.equal((await post('run','check')).status,403);
  assert.equal((await post('approve','',undefined,{Origin:'null'})).status,403);
  assert.equal((await post('approve','',undefined,{'X-Tool-Version':'old'})).status,409);
  token=(await (await post('approve')).json()).key;
  assert.ok(token);
  for(const method of ['build','status','zip']) assert.equal((await post(method)).status,403);
  assert.equal((await post('write','out/文件.txt','x',{},url.replace(p.id,other.id))).status,403);
  assert.equal((await post('write','../test.txt','x')).status,403);
  assert.equal((await post('run','other')).status,403);
  assert.equal((await post('write','out/文件.txt','初始')).status,200);
  assert.equal((await post('write','out/文件.txt','完成')).status,200);
  const result=await (await post('run','check')).json();
  assert.equal(result.code,0);
  assert.equal(result.stdout.trim(),'完成');
  writeFileSync(file,source+' changed');
  assert.equal((await post('write','out/文件.txt','changed')).status,409);
  assert.equal(read(join(sharedDir(p),'out','文件.txt')),'完成');
  writeFileSync(file,source);
  assert.equal((await post('close')).status,200);
  assert.equal((await post('run','check')).status,403);
  for(const name of ['../x','/x','.git/config','.env','ProjectTools/edit.html','a\\b','file.txt:stream']) {
    writeFileSync(file,'<!-- alaya-tool '+JSON.stringify({...meta,writes:[name]})+' -->');
    assert.equal((await fetch(url)).status,404,name);
  }
  assert.equal(app.calls.length,0);
});

test('工具永久授权按项目保存，重启后复用，变更权限或代码失效，撤销同时关闭活动授权',async t=>{
  const app=await fixture(t),p=await app.project(),other=await app.project();
  const meta={name:'统计',icon:'文',description:'检查文件',workspace:true,writes:['out.txt']};
  const file=project=>join(sharedDir(project),'ProjectTools','check.html');
  const source=(changes={})=>'<!-- alaya-tool '+JSON.stringify({...meta,...changes})+' -->\n<body>检查</body>';
  for(const project of [p,other]) {
    mkdirSync(join(sharedDir(project),'ProjectTools'));
    writeFileSync(file(project),source());
  }
  const url=(project=p)=>app.base+'/api/projects/'+project.id+'/tools/shared/check.html';
  const info=async project=>(await fetch(url(project))).json();
  const post=async(action,key='',project=p)=>fetch(url(project)+'?target=out.txt',{method:'POST',headers:{
    Origin:app.base,'Sec-Fetch-Site':'same-origin','X-Tool-Action':action,'X-Tool-Grant':key,
    'X-Tool-Remember':'yes','X-Tool-Version':(await info(project)).version}});
  assert.equal((await post('resume')).status,403);
  const old=(await (await post('approve')).json()).key;
  await app.restart();
  assert.equal((await info()).authorized,true);
  assert.equal((await info(other)).authorized,false);
  assert.equal((await post('resume','',other)).status,403);
  assert.equal((await post('write',old)).status,403);
  writeFileSync(file(p),source({name:'新名称',description:'新说明',icon:'✓'}));
  assert.equal((await info()).authorized,true);
  for(const changed of [source()+'<!-- v2 -->',source({workspace:false}),source({unityBuild:true}),source({downloadZip:true}),source({writes:['other.txt']}),
    source({commands:[{id:'verify',program:process.execPath,args:['--version']}]})]) {
    writeFileSync(file(p),changed);
    assert.equal((await info()).authorized,false);
    assert.equal((await post('resume')).status,403);
  }
  writeFileSync(file(p),source());
  const token=(await (await post('resume')).json()).key;
  assert.equal((await post('write',token)).status,200);
  assert.equal((await post('read',token)).status,200);
  assert.equal((await post('approve','',other)).status,200);
  assert.equal((await post('revoke')).status,200);
  assert.equal((await post('read',token)).status,403);
  assert.equal((await post('write',token)).status,403);
  await app.restart();
  assert.equal((await info()).authorized,false);
  assert.equal((await info(other)).authorized,true);
  const clear=await fetch(app.base+'/api/projects/'+other.id+'/tools',{method:'POST',
    headers:{Origin:app.base,'Sec-Fetch-Site':'same-origin','X-Tool-Action':'revoke'}});
  assert.equal(clear.status,200);
  assert.equal((await info(other)).authorized,false);
});

test('停止工具中断本地命令并释放共享工程锁',async t=>{
  const app=await fixture(t),p=await app.project();
  const root=sharedDir(p),folder=join(root,'ProjectTools');
  mkdirSync(folder);
  const meta={name:'等待',description:'中途停止测试',icon:'文',commands:[{id:'wait',program:process.execPath,
    args:['-e',"require('fs').writeFileSync('ready.txt','ok');setTimeout(()=>{},15000)"]}]};
  writeFileSync(join(folder,'wait.html'),'<!-- alaya-tool '+JSON.stringify(meta)+' -->');
  const url=app.base+'/api/projects/'+p.id+'/tools/shared/wait.html';
  const {version}=await (await fetch(url)).json();
  const headers={Origin:app.base,'Sec-Fetch-Site':'same-origin','X-Tool-Version':version};
  const post=action=>fetch(url+'?target=wait',{method:'POST',headers:{...headers,'X-Tool-Action':action}});
  headers['X-Tool-Grant']=(await (await post('approve')).json()).key;
  const running=post('run');
  for(let i=0;i<250 && !existsSync(join(root,'ready.txt'));i++) await delay(20);
  assert.ok(existsSync(join(root,'ready.txt')));
  assert.equal(app.studio.syncActivity(p.id).running,1);
  assert.equal((await app.workspaceZip(p.id)).status,409);
  assert.equal((await post('run')).status,409);
  assert.equal((await post('close')).status,200);
  assert.match((await (await running).json()).error,/取消/);
  assert.equal(app.studio.syncActivity(p.id).running,0);
  const zip=await app.workspaceZip(p.id);
  assert.equal(zip.status,200);
  await zip.arrayBuffer();
});

test('超时阶段下载仅包含本次修改，不泄露附件或凭据，重试不覆盖新版本',async t=>{
  let calls=0;
  const app=await fixture(t,async({cwd,prompt})=>{
    if(++calls===1) {
      writeFileSync(join(cwd,'stage.txt'),'saved-progress');
      writeFileSync(join(cwd,'.env'),'excluded-secret');
      throw Object.assign(new Error('执行超时'),{code:'timeout'});
    }
    const folder=prompt.match(/\.inputs\/progress-[\w-]+/)[0];
    assert.equal(read(join(cwd,folder,'stage.txt')),'saved-progress');
    assert.equal(read(join(cwd,'stage.txt')),'newer-version');
    return {text:'核对完成'};
  });
  const p=await app.project(),other=await app.project(),worker=await app.hire(p);
  const cwd=join(worker.workspace,'Workspace');
  writeFileSync(join(cwd,'stage.txt'),'original');
  const run=await app.act('chat.send',{workerId:worker.id,text:'保存进度',mode:'new'});
  assert.equal((await app.finish(run.id,'failed')).progressCount,1);
  assert.equal(read(join(cwd,'stage.txt')),'original');
  const url=id=>app.base+'/api/projects/'+id+'/progress/'+run.id+'.zip';
  assert.equal((await fetch(url(other.id))).status,404);
  const res=await fetch(url(p.id));
  assert.equal(res.status,200);
  const bytes=Buffer.from(await res.arrayBuffer());
  assert.ok(bytes.includes('saved-progress'));
  assert.ok(!bytes.includes('excluded-secret'));
  writeFileSync(join(cwd,'stage.txt'),'newer-version');
  await app.restart();
  const next=await app.act('run.retry',{runId:run.id});
  await app.finish(next.id);
  assert.equal(calls,2);
});

function checkProject(project,base) {
  assert.equal(project.workspace,join(base,project.id));
  const entries=readdirSync(project.workspace,{withFileTypes:true});
  assert.ok(entries.every(entry=>entry.isDirectory()));
  assert.deepEqual(entries.map(entry=>entry.name).sort(),['Deliverables','Docs','Employees','Knowledge','Management','Resources','Shared']);
}

test('员工随交付登记本轮图片，项目标签跨员工复用，重启后保留手动调整',async t=>{
  const app=await fixture(t,async({cwd,art,onDelta})=>{
    if(art) {
      writeFileSync(join(cwd,'封面.png'),'原稿');
      const text='完成封面。\n<image-note>{"purpose":"draft","tags":["封面"],"description":"画面为森林"}</image-note>';
      onDelta(text);
      return {text};
    }
    writeFileSync(join(cwd,'排版.png'),'版式');
    writeFileSync(join(cwd,'另存.png'),'原稿');
    return {text:['已整理版式。','<image-note>invalid</image-note>',
      '<image-note>{"path":"封面.png","description":"错误地引用旧文件"}</image-note>',
      '<image-note>{"path":"排版.png","purpose":"preview","tags":["版式"]}</image-note>',
      '<image-note>{"path":"另存.png","purpose":"other","tags":["错误标签"],"description":"新版说明"}</image-note>'].join('\n')};
  });
  const {project,hire,act,finish,restart,state,calls}=app;
  const p=await project(),artist=await hire(p),editor=await hire(p,'gemini');
  await act('project.configure',{projectId:p.id,settings:{sharedWorkspace:true}});
  const run=await act('art.create',{projectId:p.id,workerId:artist.id,prompt:'创作封面'});
  await finish(run.id);
  const first=await state();
  assert.match(calls[0].prompt,/<image-note>/);
  assert.equal(first.messages.find(m=>m.runId===run.id && m.role==='assistant').content,'完成封面。');
  const original=first.imageNotes[0];
  assert.equal(original.purpose,'draft');
  assert.deepEqual(original.tags,['封面']);
  assert.equal(original.workerId,artist.id);
  await act('image.annotate',{projectId:p.id,targets:[{artifactId:original.artifactId}],purpose:'final',tags:['书封','插画']});
  await restart();
  const next=await act('chat.send',{workerId:editor.id,mode:'new',text:'编排版面'});
  await finish(next.id);
  const last=await state();
  assert.match(calls[1].prompt,/书封.*插画/);
  assert.equal(last.messages.find(m=>m.runId===next.id && m.role==='assistant').content,'已整理版式。');
  assert.equal(last.imageNotes.length,2);
  const kept=last.imageNotes.find(n=>n.hash===original.hash);
  assert.deepEqual(kept.tags,['书封','插画']);
  assert.equal(kept.purpose,'final');
  assert.equal(kept.description,'新版说明');
  assert.equal(last.imageNotes.find(n=>n.hash!==original.hash).purpose,'preview');
  assert.deepEqual(readdirSync(sharedDir(p)).filter(x=>!x.startsWith('.')).sort(),['另存.png','封面.png','排版.png'].sort());
  assert.equal(last.policies.length,0);
});

test('创建同名项目即有七个子目录，同名员工按全局工号分配目录，重启与离职均不回收工号',async t=>{
  const {project,hire,state,act,restart,projectsRoot}=await fixture(t);
  assert.equal((await state()).projectsRoot,projectsRoot);
  const first=await project(),second=await project();
  assert.notEqual(first.id,second.id);
  assert.equal(first.baseDir,'');
  checkProject(first,projectsRoot);
  checkProject(second,projectsRoot);
  assert.deepEqual((await state()).workers.map(w=>w.id),[first.pmId,second.pmId]);
  const a=await hire(first),b=await hire(second),c=await hire(first);
  assert.deepEqual([a.employeeNo,b.employeeNo,c.employeeNo],['0003','0004','0005']);
  for(const [p,w] of [[first,a],[second,b],[first,c]]) {
    assert.equal(w.workspace,join(p.workspace,'Employees',w.employeeNo));
    assert.ok(statSync(w.workspace).isDirectory());
  }
  writeFileSync(join(c.workspace,'留档.txt'),'离职保留');
  await act('worker.dismiss',{workerId:c.id});
  await restart();
  const d=await hire(second);
  assert.equal(d.employeeNo,'0006');
  assert.equal(d.workspace,join(second.workspace,'Employees','0006'));
  const {workers}=await state();
  assert.deepEqual(workers.map(w=>w.employeeNo),['0001','0002','0003','0004','0005','0006']);
  assert.ok(workers.find(w=>w.id===c.id).dismissedAt);
  assert.equal(read(join(c.workspace,'留档.txt')),'离职保留');
});

test('选择父目录后保存自定义位置，重启后打开项目及工位只接受所属记录的 ID',async t=>{
  const {act,external,project,hire,opened,restart}=await fixture(t);
  const {path}=await act('folder.pick');
  assert.equal(path,external);
  assert.deepEqual(await act('folder.pick'),{path:''});
  const p=await project(path),other=await project();
  assert.equal(p.baseDir,external);
  checkProject(p,external);
  const w=await hire(p);
  assert.equal(w.workspace,join(external,p.id,'Employees','0003'));
  await restart();
  await act('folder.open',{projectId:p.id});
  await act('folder.open',{projectId:p.id,workerId:w.id});
  for(const fields of [{path},{projectId:p.id,path},{projectId:other.id,workerId:w.id},
    {projectId:'../非法路径'},{projectId:p.id,workerId:'missing'},{workerId:w.id}]) {
    await act('folder.open',fields,400);
  }
  assert.deepEqual(opened,[p.workspace,w.workspace]);
});

test('导入、交接、执行和快照恢复均使用所选项目下的工位，不串入同名项目',async t=>{
  const app=await fixture(t);
  const {act,external,project,hire,finish,calls,state}=app;
  const local=await project(),p=await project(join(external,'手填父目录'));
  const other=await hire(local),author=await hire(p),editor=await hire(p);
  const content='不可变原稿',name='原稿.txt';
  const upload={projectId:p.id,name,contentBase64:Buffer.from(content).toString('base64')};
  await act('project.import',{...upload,workerId:other.id},400);
  const file=await act('project.import',{...upload,workerId:author.id});
  assert.equal(file.projectId,p.id);
  assert.equal(file.resourcePath,'Resources/'+file.name);
  assert.equal(read(join(p.workspace,file.resourcePath)),content);
  const source=join(author.workspace,'Workspace',file.name);
  assert.equal(read(source),content);
  writeFileSync(source,'已修改');
  assert.equal(read(app.store.file(file.id)),content);
  const fields={text:'接收交付',artifactIds:[file.id]};
  await act('chat.send',{...fields,workerId:other.id},400);
  const run=await act('chat.send',{...fields,workerId:editor.id});
  await finish(run.id);
  const staged=join(editor.workspace,'Workspace','.inputs',file.id,file.name);
  assert.equal(read(staged),content);
  assert.equal(calls.length,1);
  assert.equal(calls[0].cwd,join(external,'手填父目录',p.id,'Employees',editor.employeeNo,'Workspace'));
  assert.ok(calls[0].prompt.includes(staged));
  const result=(await state()).artifacts.find(a=>a.runId===run.id);
  assert.equal(result.projectId,p.id);
  assert.equal(result.workerId,editor.id);
  assert.equal(read(app.store.file(result.id)),'成稿 '+editor.id);
  const handoff={artifactId:file.id,workerId:editor.id};
  const adopted=await act('artifact.adopt',handoff);
  await finish(adopted.handoffIds[0]);
  assert.equal(adopted.adopted,true);
  assert.match(adopted.sharedPath,/^Shared\//);
  assert.match(adopted.deliveryPath,/^Deliverables\//);
  for(const path of [file.resourcePath,adopted.sharedPath,adopted.deliveryPath]) {
    assert.equal(read(join(p.workspace,path)),content);
    assert.equal(existsSync(join(local.workspace,path)),false);
  }
  assert.deepEqual((await act('artifact.adopt',handoff)).handoffIds,adopted.handoffIds);
  await act('artifact.restore',{artifactId:file.id});
  assert.equal(read(source),content);
  assert.deepEqual(readdirSync(join(other.workspace,'Workspace')),[]);
});

test('聊天附件校验项目、文件名、大小和重复上传，重启后同名版本仍可分别读取',async t=>{
  const app=await fixture(t);
  const {act,project,hire,restart,state}=app;
  const p=await project(),w=await hire(p),other=await project();
  const upload={projectId:p.id,workerId:w.id,name:'原始资料.docx',contentBase64:'YQ=='};
  await act('project.attach',{...upload,workerId:other.pmId},400);
  for(const name of ['../a','..\\a','NUL.txt']) await act('project.attach',{...upload,name},400);
  await act('project.attach',{...upload,contentBase64:'a'.repeat(16*1024*1024+4)},400);
  assert.deepEqual((await state()).artifacts,[]);
  const requestId=randomUUID();
  const first=await act('project.attach',{...upload,requestId});
  assert.deepEqual(await act('project.attach',{...upload,requestId}),first);
  const second=await act('project.attach',{...upload,contentBase64:'Yg=='});
  assert.notEqual(first.name,second.name);
  await restart();
  assert.equal((await state()).artifacts.length,2);
  assert.equal(read(app.store.file(first.id)),'a');
  assert.equal(read(app.store.file(second.id)),'b');
  assert.deepEqual(readdirSync(join(w.workspace,'Workspace')),[]);
});

test('非法父目录及已占用工号不会留下记录或覆盖已有文件',async t=>{
  const {dataDir,project,act,state}=await fixture(t);
  const p=await project();
  for(const baseDir of ['relative',dataDir,join(p.workspace,'Shared')]) {
    await act('project.create',{name:'无效路径',baseDir,pm:job},400);
  }
  const occupied=join(p.workspace,'Employees','0002');
  mkdirSync(occupied);
  writeFileSync(join(occupied,'原件.txt'),'保留');
  await act('worker.create',{projectId:p.id,...job},400);
  const data=await state();
  assert.equal(data.projects.length,1);
  assert.deepEqual(data.workers.map(w=>w.id),[p.pmId]);
  assert.equal(read(join(occupied,'原件.txt')),'保留');
});

test('父目录不能使用目录联接，已建立项目的父目录被替换后也不能打开或写入',async t=>{
  const {root,external,project,hire,act,finish,calls,opened}=await fixture(t);
  const junction=join(root,'目录链接');
  try {link(external,junction);}
  catch (error) {
    if(['EPERM','EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接');
    throw error;
  }
  for(const baseDir of [junction,join(junction,'sub')]) {
    await act('project.create',{name:'无效路径',baseDir,pm:job},400);
  }
  assert.deepEqual(readdirSync(external),[]);
  const p=await project(external),w=await hire(p);
  const moved=join(root,'已移动');
  renameSync(external,moved);
  link(moved,external);
  await act('folder.open',{projectId:p.id},400);
  const run=await act('chat.send',{workerId:w.id,text:'不能在此执行'});
  await finish(run.id,'failed');
  assert.deepEqual(calls,[]);
  assert.deepEqual(opened,[]);
  assert.deepEqual(readdirSync(join(moved,p.id,'Employees',w.employeeNo,'Workspace')),[]);
});

test('外部父目录移动后重启，受影响的任务安全失败，其他项目仍可派单',async t=>{
  const {root,external,project,hire,act,finish,restart,calls,opened,state}=await fixture(t);
  const p=await project(external),other=await project();
  const offline=await hire(p),online=await hire(other);
  const moved=join(root,'已移动');
  renameSync(external,moved);
  await restart();
  await act('folder.open',{projectId:p.id},400);
  await act('worker.create',{projectId:p.id,...job},400);
  const run=await act('chat.send',{workerId:offline.id,text:'不能在此执行'});
  await finish(run.id,'failed');
  assert.deepEqual(calls,[]);
  assert.deepEqual(opened,[]);
  assert.equal(existsSync(external),false);
  assert.deepEqual(readdirSync(join(moved,p.id,'Employees',offline.employeeNo,'Workspace')),[]);
  const task=await act('task.create',{projectId:other.id,title:'正常工作',brief:'交稿',items:[{workerId:online.id,brief:'交稿'}]});
  const dispatched=await act('task.dispatch',{taskId:task.id});
  await finish(dispatched.items[0].runId);
  assert.equal(calls.length,1);
  assert.equal(calls[0].cwd,join(online.workspace,'Workspace'));
  assert.equal(read(join(online.workspace,'Workspace','result.md')),'成稿 '+online.id);
  writeFileSync(join(online.workspace,'Workspace','result.md'),'交稿后改动');
  await act('task.complete',{taskId:task.id});
  const accepted=(await state()).artifacts.find(a=>a.taskId===task.id);
  assert.equal(accepted.adopted,true);
  assert.match(accepted.deliveryPath,/^Deliverables\//);
  assert.equal(read(join(other.workspace,accepted.deliveryPath)),'成稿 '+online.id);
});

test('开启共享工程后，正式任务的追加使用独立会话，日常沟通仍用个人工位',async t=>{
  const app=await fixture(t,async({cwd})=>({text:'已核对',threadId:cwd===desk?'desk':'game'}));
  const {act,project,hire,finish,external,calls,restart}=app;
  const p=await project(external),w=await hire(p);
  const dir=sharedDir(p),desk=join(w.workspace,'Workspace');
  const configure=sharedWorkspace=>act('project.configure',{projectId:p.id,settings:{sharedWorkspace}});
  const send=async fields=>finish((await act('chat.send',{
    workerId:w.id,mode:'new',text:'请检查共享工程文件',...fields
  })).id);
  const {taskId}=await send({shared:true,sharedWorkspace:true});
  const append=()=>send({mode:'append',taskId,text:'继续检查代码'});
  await configure(true);
  await append();
  await restart();
  await append();
  await send({mode:'chat'});
  await configure(false);
  await append();
  assert.deepEqual(calls.map(c=>[published(c.cwd),c.threadId??null]),[
    [desk,null],[dir,null],[dir,'game'],[desk,null],[desk,'desk']
  ]);
});

for(const useLink of [false,true]) test('共享工程被换成'+(useLink?'其他项目的目录联接':'普通文件')+'时拒绝授权、执行和打包',async t=>{
  const {project,hire,act,calls,finish,workspaceZip}=await fixture(t);
  const p=await project(),other=await project(),w=await hire(p);
  const dir=sharedDir(p),outside=sharedDir(other);
  const fields={projectId:p.id,settings:{sharedWorkspace:true}};
  await act('project.configure',{projectId:p.id,settings:{sharedWorkspace:outside}},400);
  await act('project.configure',fields);
  renameSync(dir,join(p.workspace,'old'));
  writeFileSync(join(outside,'other.txt'),'其他项目');
  if(useLink) {
    try {link(outside,dir);}
    catch(error) {
      if(['EPERM','EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接');
      throw error;
    }
  } else writeFileSync(dir,'保留');
  await finish((await act('chat.send',{workerId:w.id,mode:'new',text:'开发游戏'})).id,'failed');
  assert.ok(!(await workspaceZip(p.id)).ok);
  await act('project.configure',{projectId:p.id,settings:{sharedWorkspace:false}});
  await act('project.configure',fields,400);
  assert.deepEqual(calls,[]);
  assert.deepEqual(readdirSync(outside),['other.txt']);
  if(!useLink) assert.equal(read(dir),'保留');
});

test('普通工单并行编辑后由后提交的员工只读合并，整批提交',async t=>{
  const start=Promise.withResolvers(),end=Promise.withResolvers();
  const app=await fixture(t,async({cwd,engine,checkout,readOnly,outputSchema,prompt,threadId})=>{
    if(readOnly && outputSchema?.properties.content) {
      assert.equal(engine,'gemini');
      assert.ok(!threadId);
      assert.match(prompt,/原版 codex/);
      assert.match(prompt,/原版 gemini/);
      return {text:JSON.stringify({action:'merge',content:'原版 codex gemini'})};
    }
    checkout({edit:['Assets/Game.cs']});
    const file=join(cwd,'Assets','Game.cs');
    await (engine==='codex'?start:end).promise;
    if(engine==='gemini' && read(file)==='原版') writeFileSync(join(cwd,'extra.txt'),'随整批文件提交');
    writeFileSync(file,read(file)+' '+engine);
    return {text:'完成修改'};
  });
  const {act,hire,finish,calls,workspaceZip}=app;
  const p=await act('project.create',{name:'游戏',pm:job,settings:{sharedWorkspace:true}});
  const author=await hire(p),editor=await hire(p,'gemini');
  const dir=sharedDir(p),file=join(dir,'Assets','Game.cs');
  mkdirSync(join(dir,'Assets'));
  writeFileSync(file,'原版');
  const draft=await act('task.create',{projectId:p.id,title:'游戏',brief:'接续修改',
    items:[author,editor].map(w=>({workerId:w.id,kind:'work',brief:'修改游戏代码'}))});
  let initial,second;
  try {
    const task=await act('task.dispatch',{taskId:draft.id});
    const first=task.items[0].runId;
    second=task.items[1].runId;
    assert.equal(app.store.get('runs',second).status,'running');
    assert.notEqual(calls[0].cwd,calls[1].cwd);
    assert.ok(calls.every(c=>c.cwd!==dir));
    start.resolve();
    assert.equal((await finish(first)).shared,true);
    initial=app.store.rows('artifacts').find(a=>a.runId===first);
    assert.equal(initial.shared,true);
    assert.equal(app.store.get('runs',second).status,'running');
    await act('artifact.restore',{artifactId:initial.id},409);
    assert.equal((await workspaceZip(p.id)).status,409);
  } finally {start.resolve();end.resolve();}
  assert.deepEqual((await finish(second)).merged,['Assets/Game.cs']);
  assert.equal(read(join(dir,'extra.txt')),'随整批文件提交');
  assert.deepEqual(calls.map(c=>published(c.cwd)),[dir,dir,dir]);
  assert.ok(calls.slice(0,2).every(c=>c.prompt.includes('共享工程') && c.prompt.includes(' ../../Resources')));
  const {allow,deny}=calls[1].geminiSettings.permissions;
  const rule=(action,path)=>action+'_file('+path.replaceAll('\\','/')+')';
  assert.ok(allow.includes(rule('write',calls[1].cwd)));
  assert.ok(!allow.includes(rule('write',dir)));
  assert.ok(!allow.includes(rule('write',p.workspace)));
  for(const sub of ['Employees','Knowledge','Management']) assert.ok(deny.includes(rule('read',join(p.workspace,sub))));
  assert.equal(read(file),'原版 codex gemini');
  await act('task.complete',{taskId:draft.id});
  assert.deepEqual(app.store.rows('artifacts').filter(a=>a.adopted).map(a=>[a.name,a.runId]).sort(),
    [['Assets/Game.cs',second],['extra.txt',second]]);
  await act('project.configure',{projectId:p.id,settings:{sharedWorkspace:false}});
  await act('artifact.restore',{artifactId:initial.id});
  assert.equal(read(file),'原版 codex');
  assert.equal(app.store.rows('artifacts').at(-1).shared,true);
  assert.deepEqual(readdirSync(join(author.workspace,'Workspace')),[]);
});

test('工单追加沿用明确指定的共享工程，普通分工跟随项目设置',async t=>{
  const {project,hire,act,finish,calls}=await fixture(t);
  const p=await project(),w=await hire(p);
  for(const kind of ['work','shared']) {
    const task=await act('task.create',{projectId:p.id,title:'写作',brief:'编写',items:[{kind,workerId:w.id,brief:'写一稿'}]});
    const sent=await act('task.dispatch',{taskId:task.id});
    await finish(sent.items[0].runId);
    for(const sharedWorkspace of [true,false]) {
      await act('project.configure',{projectId:p.id,settings:{sharedWorkspace}});
      await finish((await act('chat.send',{workerId:w.id,mode:'append',taskId:task.id,text:'再写一稿'})).id);
    }
  }
  const desk=join(w.workspace,'Workspace'),dir=sharedDir(p);
  assert.deepEqual(calls.map(c=>published(c.cwd)),[desk,dir,desk,dir,dir,dir]);
});

test('共享工程中 DeepSeek 的文字任务由工作站代存，日常沟通不产生交付',async t=>{
  const {project,hire,act,finish,store}=await fixture(t,async()=>({text:'游戏玩法草案'}));
  const p=await project(),w=await hire(p,'deepseek');
  await act('project.configure',{projectId:p.id,settings:{sharedWorkspace:true}});
  for(const mode of ['chat','new']) await finish((await act('chat.send',{workerId:w.id,mode,text:'写玩法草案'})).id);
  const files=store.rows('artifacts');
  assert.equal(files.length,1);
  assert.equal(files[0].shared,true);
  assert.equal(read(join(sharedDir(p),files[0].name)),'游戏玩法草案');
  assert.deepEqual(readdirSync(join(w.workspace,'Workspace')),[]);
});

test('直属工程任务回滚和重试保留共享目录，交接从共享目录读取指定快照',async t=>{
  const app=await fixture(t,async({cwd,checkout})=>{
    checkout({edit:['main.js']});
    if(app.calls.length===3) {
      const a=app.store.rows('artifacts').find(a=>a.name==='main.js');
      assert.equal(read(join(cwd,'.inputs',a.id,a.name)),'游戏!');
    }
    const file=join(cwd,'main.js');
    writeFileSync(file,read(file)+'!');
    if(app.calls.length===1) throw new Error('模拟中断');
    return {text:'已提交'};
  });
  const {act,project,hire,finish,calls}=app;
  const p=await project(),w=await hire(p),next=await hire(p);
  const dir=sharedDir(p),file=join(dir,'main.js');
  writeFileSync(file,'游戏');
  const configure=sharedWorkspace=>act('project.configure',{projectId:p.id,settings:{sharedWorkspace}});
  await configure(true);
  const run=await act('chat.send',{workerId:w.id,mode:'new',text:'实现玩法'});
  await finish(run.id,'failed');
  assert.equal(read(file),'游戏');
  await configure(false);
  const retry=await act('run.retry',{runId:run.id});
  await finish(retry.id);
  await configure(true);
  const a=app.store.rows('artifacts').find(a=>a.runId===retry.id);
  const handoff=await act('artifact.adopt',{artifactId:a.id,workerId:next.id});
  await finish(handoff.handoffIds[0]);
  assert.deepEqual(calls.map(c=>published(c.cwd)),[dir,dir,dir]);
  assert.equal(read(file),'游戏!!');
  const input=join(calls.at(-1).cwd,'.inputs',a.id,a.name);
  assert.ok(calls.at(-1).prompt.includes(input));
  assert.ok(!existsSync(join(dir,'.inputs',a.id,a.name)));
});

test('工程会议的 PM 在个人工位协调，执行与审阅员工进入同一共享工程',async t=>{
  const app=await fixture(t,async({cwd,outputSchema})=>{
    if(outputSchema?.properties.action) {
      const file=app.store.rows('artifacts').find(a=>a.name==='game.js');
      const done=app.store.rows('runs').some(r=>r.kind==='room-review' && r.status==='completed');
      const assignment=file?{kind:'review',workerId:reviewer.id,instruction:'检查游戏脚本',artifactIds:[file.id]}
        :{kind:'work',workerId:w.id,instruction:'创建游戏脚本',artifactIds:[]};
      return {text:JSON.stringify({action:done?'deliver':'dispatch',title:'游戏',summary:'会议进度',deliveryType:'files',
        assignments:done?[]:[assignment],artifactIds:done?[file.id]:[],reviewerIds:[reviewer.id]})};
    }
    if(outputSchema?.properties.verdict) {
      return {text:JSON.stringify({verdict:'pass',note:read(join(cwd,'game.js'))})};
    }
    writeFileSync(join(cwd,'game.js'),'脚本');
    return {text:'已创建脚本'};
  });
  const {act,project,hire,calls}=app;
  const p=await project(),w=await hire(p),reviewer=await hire(p);
  const pm=join(app.store.get('workers',p.pmId).workspace,'Workspace'),dir=sharedDir(p);
  await act('project.configure',{projectId:p.id,settings:{sharedWorkspace:true}});
  const m=await act('meeting.open',{projectId:p.id,text:'制作游戏'});
  const room=()=>app.store.get('meetings',m.id);
  for(let i=0;i<250 && ['working','planning'].includes(room().status);i++) await delay(10);
  assert.equal(room().status,'review');
  assert.deepEqual(calls.map(c=>published(c.cwd)),[pm,dir,pm,dir,pm]);
  assert.equal(read(join(dir,'game.js')),'脚本');
  assert.equal(app.store.get('artifacts',room().resultArtifactIds[0]).shared,true);
});

// Inspect the actual paths and contents in the small, uncompressed HTTP fixture.
function zipContents(bytes) {
  const end=bytes.length-22,files=new Map();
  assert.equal(bytes.readUInt32LE(end),0x06054b50);
  let offset=bytes.readUInt32LE(end+16);
  for(let i=0;i<bytes.readUInt16LE(end+10);i++) {
    assert.equal(bytes.readUInt32LE(offset),0x02014b50);
    assert.equal(bytes.readUInt16LE(offset+10),0);
    const local=bytes.readUInt32LE(offset+42),length=bytes.readUInt16LE(offset+28);
    const name=bytes.toString('utf8',offset+46,offset+46+length);
    const start=local+30+bytes.readUInt16LE(local+26)+bytes.readUInt16LE(local+28);
    files.set(name,bytes.toString('utf8',start,start+bytes.readUInt32LE(offset+24)));
    offset+=46+length+bytes.readUInt16LE(offset+30)+bytes.readUInt16LE(offset+32);
  }
  return files;
}

test('按需下载共享工程 ZIP，根层直放当前源码和未改动的文件，排除交接、缓存和工位资料',async t=>{
  const app=await fixture(t,async({cwd})=>{
    writeFileSync(join(cwd,'Assets','Game.cs'),'员工交付版');
    return {text:'完成'};
  });
  const {act,project,hire,finish,workspaceZip}=app;
  const p=await project(),w=await hire(p),dir=sharedDir(p);
  await act('project.configure',{projectId:p.id,settings:{sharedWorkspace:true}});
  assert.equal((await workspaceZip(p.id)).status,404);
  for(const folder of ['Assets','ProjectSettings','Packages','.inputs','.alaya-tmp','.sworld-tmp','Library','Logs','Temp','UserSettings']) {
    mkdirSync(join(dir,folder));
  }
  for(const folder of ['.inputs','.alaya-tmp','.sworld-tmp','Library','Logs','Temp','UserSettings']) writeFileSync(join(dir,folder,'skip.txt'),'不打包');
  writeFileSync(join(w.workspace,'Workspace','私人.txt'),'不打包');
  writeFileSync(join(p.workspace,'Shared','手动交接.txt'),'不打包');
  const expected=new Map([
    ['Assets/场景.unity','原有场景'],['Assets/场景.unity.meta','场景元数据'],
    ['ProjectSettings/ProjectVersion.txt','m_EditorVersion: 6000.0.0f1'],['Packages/manifest.json','{}']
  ]);
  for(const [name,value] of expected) writeFileSync(join(dir,name),value);
  await finish((await act('chat.send',{workerId:w.id,mode:'new',text:'开发玩法'})).id);
  const file=join(dir,'Assets','Game.cs');
  assert.equal(read(file),'员工交付版');
  writeFileSync(file,'用户更新版');
  expected.set('Assets/Game.cs','用户更新版');
  const response=await workspaceZip(p.id);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('content-type'),'application/zip');
  assert.deepEqual(zipContents(Buffer.from(await response.arrayBuffer())),expected);
  assert.deepEqual(app.store.rows('artifacts').map(a=>a.name),['Assets/Game.cs']);
});

test('共享工程下载期间新任务排队，断开连接后恢复调度',async t=>{
  const {project,hire,act,store,studio,finish,calls}=await fixture(t);
  const p=await project(),w=await hire(p);
  await act('project.configure',{projectId:p.id,settings:{sharedWorkspace:true}});
  writeFileSync(join(sharedDir(p),'result.md'),'原稿');
  let run;
  await assert.rejects(studio.downloadWorkspace(p.id,async()=>{
    run=await act('chat.send',{workerId:w.id,mode:'new',text:'修改文件 result.md'});
    assert.equal(store.get('runs',run.id).status,'queued');
    assert.equal(calls.length,0);
    throw new Error('模拟取消下载');
  }),/模拟取消下载/);
  await finish(run.id);
  assert.equal(read(join(sharedDir(p),'result.md')),'成稿 '+w.id);
});

test('共享工单串行接力修改同一文件，只归档最终稿，连续恢复不影响私人文件和线程',async t=>{
  const releaseWriter=Promise.withResolvers(), releaseReviewer=Promise.withResolvers();
  let writer,reviewer,shared;
  const app=await fixture(t,async({cwd,workerId,onThread})=>{
    const file=join(cwd,'notes.md');
    if(!cwd.startsWith(join(shared,'..','Run-'))) {
      await onThread('private-'+workerId);
      writeFileSync(file,'私人笔记');
      return {text:'工位已就绪'};
    }
    await onThread('shared-'+workerId);
    if(workerId===writer.id) {
      await releaseWriter.promise;
      writeFileSync(file,'第一版');
    } else {
      const current=read(file);
      await releaseReviewer.promise;
      writeFileSync(file,current+'，已校对');
    }
    return {text:'共享工程已更新'};
  });
  const {act,project,hire,finish,state,calls,restart}=app;
  const p=await project();
  shared=join(p.workspace,'Shared','Workspace');
  writer=await hire(p);
  reviewer=await hire(p,'gemini');
  const planner=await hire(p,'deepseek');
  const item=w=>({workerId:w.id,kind:'shared',brief:'接续编辑 notes.md'});
  const brief={projectId:p.id,title:'共同编写',brief:'写完再校对'};
  await act('task.create',{...brief,items:[item(planner)]},400);
  for(const w of [writer,reviewer]) await finish((await act('chat.send',{workerId:w.id,mode:'chat',text:'写私人笔记'})).id);
  const draft=await act('task.create',{...brief,items:[item(writer),item(reviewer)]});
  let first,second,initial;
  try {
    const task=await act('task.dispatch',{taskId:draft.id});
    [first,second]=task.items.map(i=>i.runId);
    assert.equal(app.store.get('runs',first).shared,true);
    assert.equal(app.store.get('runs',second).status,'queued');
    assert.equal(calls.length,3);
    releaseWriter.resolve();
    await finish(first);
    initial=app.store.rows('artifacts').find(a=>a.runId===first);
    assert.equal(initial.shared,true);
    assert.equal(app.store.get('runs',second).status,'running');
    await act('artifact.restore',{artifactId:initial.id},409);
  } finally {releaseWriter.resolve();releaseReviewer.resolve();}
  assert.equal((await finish(second)).shared,true);
  assert.deepEqual(calls.slice(2).map(c=>[c.workerId,published(c.cwd)]),[[writer.id,shared],[reviewer.id,shared]]);
  assert.ok(calls.slice(2).every(c=>!c.threadId));
  const file=join(shared,'notes.md');
  assert.equal(read(file),'第一版，已校对');
  await act('task.complete',{taskId:draft.id});
  const accepted=(await state()).artifacts.filter(a=>a.taskId===draft.id && a.adopted);
  assert.deepEqual(accepted.map(a=>a.runId),[second]);
  const delivered=join(p.workspace,accepted[0].deliveryPath);
  assert.equal(read(delivered),'第一版，已校对');
  await restart();
  await act('artifact.restore',{artifactId:initial.id});
  assert.equal(read(file),'第一版');
  const restored=app.store.rows('artifacts').find(a=>a.sourceArtifactId===initial.id);
  assert.equal(restored.shared,true);
  writeFileSync(file,'临时改动');
  await act('artifact.restore',{artifactId:restored.id});
  assert.equal(read(file),'第一版');
  assert.equal(read(delivered),'第一版，已校对');
  for(const w of [writer,reviewer]) {
    const saved=app.store.get('workers',w.id);
    assert.equal(saved.threadId,'private-'+w.id);
    assert.equal(app.store.get('tasks',draft.id).threads[w.id+'-shared'],'shared-'+w.id);
    assert.equal(read(join(w.workspace,'Workspace','notes.md')),'私人笔记');
  }
});

for(const failure of ['timeout','execution','success']) test('跨任务隔离：另一名员工先交付后，慢任务 '+failure+' 不覆盖已交付成果',async t=>{
  const release=Promise.withResolvers();
  let slow;
  const app=await fixture(t,async({cwd,workerId,checkout})=>{
    checkout(workerId===slow.id?{edit:['old.txt']}:{sync:['old.txt']});
    if(workerId===slow.id) {
      writeFileSync(join(cwd,'slow.txt'),'阶段稿');
      rmSync(join(cwd,'old.txt'));
      await release.promise;
      if(failure!=='success') throw Object.assign(new Error('模拟中断'),{code:failure});
    } else {
      assert.ok(!existsSync(join(cwd,'slow.txt')));
      assert.equal(read(join(cwd,'old.txt')),'初始');
      writeFileSync(join(cwd,'new.txt'),'已交付');
    }
    return {text:'已保存'};
  });
  const {act,hire,finish,store}=app;
  const p=await act('project.create',{name:'隔离',pm:job,settings:{sharedWorkspace:true}});
  slow=await hire(p);
  const fast=await hire(p),dir=sharedDir(p);
  writeFileSync(join(dir,'old.txt'),'初始');
  const send=w=>act('chat.send',{workerId:w.id,mode:'new',text:'独立制作'});
  const first=await send(slow);
  try {
    const other=await send(fast);
    await finish(other.id);
    assert.equal(store.get('runs',first.id).status,'running');
    assert.equal(read(join(dir,'new.txt')),'已交付');
    assert.equal(read(join(dir,'old.txt')),'初始');
    assert.ok(!existsSync(join(dir,'slow.txt')));
  } finally {release.resolve();}
  const run=await finish(first.id,failure==='success'?'completed':'failed');
  if(failure==='timeout') assert.deepEqual(store.progressFiles(run).map(f=>f.name),['slow.txt']);
  assert.equal(read(join(dir,'new.txt')),'已交付');
  assert.equal(existsSync(join(dir,'old.txt')),failure!=='success');
  assert.equal(existsSync(join(dir,'slow.txt')),failure==='success');
  assert.deepEqual(readdirSync(join(dir,'..')).filter(n=>n.startsWith('Run-')),[]);
});

test('同一轮 PM 分工并行，下一轮协调读取两份合入成果',async t=>{
  const release=Promise.withResolvers(),both=Promise.withResolvers(),started=[];
  let members,round=0;
  const app=await fixture(t,async({cwd,workerId,outputSchema})=>{
    if(outputSchema?.properties.action) {
      const dispatch=round++===0;
      return {text:JSON.stringify({action:dispatch?'dispatch':'ask',title:'并行测试',summary:'核对分工',deliveryType:'files',
        assignments:dispatch?members.map(w=>({workerId:w.id,kind:'work',instruction:'制作独立文档',artifactIds:[]})):[],
        artifactIds:[],reviewerIds:[]})};
    }
    started.push(cwd);
    if(started.length===2) both.resolve();
    await release.promise;
    writeFileSync(join(cwd,workerId+'.txt'),'完成');
    return {text:'完成'};
  });
  const p=await app.act('project.create',{name:'同轮',pm:job,settings:{sharedWorkspace:true}});
  members=[await app.hire(p),await app.hire(p)];
  const m=await app.act('meeting.open',{projectId:p.id,text:'制作两份独立文档'});
  try {
    await Promise.race([both.promise,delay(2500,null,{ref:false})]);
    assert.equal(new Set(started).size,2);
    assert.equal(round,1);
  } finally {release.resolve();}
  for(let i=0;i<250 && round<2;i++) await delay(10);
  assert.equal(round,2);
  for(const w of members) assert.equal(read(join(sharedDir(p),w.id+'.txt')),'完成');
  assert.equal(app.store.get('meetings',m.id).status,'clarify');
});

test('员工在接力任务中等待时，可以先执行另一项独立任务',async t=>{
  const release=Promise.withResolvers();
  let writer;
  const app=await fixture(t,async({cwd,workerId,prompt})=>{
    if(workerId===writer.id) {
      await release.promise;
      writeFileSync(join(cwd,'draft.md'),'第一版');
    } else if(prompt.includes('制作独立工具')) {
      writeFileSync(join(cwd,'tool.md'),'独立任务');
    } else {
      assert.equal(read(join(cwd,'draft.md')),'第一版');
      writeFileSync(join(cwd,'draft.md'),'已校对');
    }
    return {text:'完成'};
  });
  const p=await app.act('project.create',{name:'跨任务',pm:job,settings:{sharedWorkspace:true}});
  writer=await app.hire(p);
  const editor=await app.hire(p);
  const draft=await app.act('task.create',{projectId:p.id,title:'接力',brief:'撰写后校对',
    items:[writer,editor].map(w=>({workerId:w.id,kind:'shared',brief:'编辑文档'}))});
  const task=await app.act('task.dispatch',{taskId:draft.id});
  const second=task.items[1].runId;
  try {
    const tool=await app.act('chat.send',{workerId:editor.id,mode:'new',text:'制作独立工具'});
    await app.finish(tool.id);
    assert.equal(read(join(sharedDir(p),'tool.md')),'独立任务');
    assert.match(app.store.get('runs',second).queueReason,/接力/);
  } finally {release.resolve();}
  await app.finish(second);
  assert.equal(read(join(sharedDir(p),'draft.md')),'已校对');
});

test('交付事务在收集文件后失败，只撤回本次增删改，保留同事已提交内容',async t=>{
  const {project,hire,store}=await fixture(t);
  const p=await project(),w=await hire(p),dir=sharedDir(p);
  const run={id:randomUUID(),projectId:p.id,workerId:w.id,shared:true,isolated:true};
  writeFileSync(join(dir,'old.txt'),'原文');
  writeFileSync(join(dir,'deleted.txt'),'保留');
  store.before(run);
  const copy=store.runDir(run);
  writeFileSync(join(dir,'colleague.txt'),'同事的交付');
  writeFileSync(join(copy,'old.txt'),'更新');
  writeFileSync(join(copy,'added.txt'),'新增');
  rmSync(join(copy,'deleted.txt'));
  assert.throws(()=>store.tx(()=>{
    store.collect(run);
    assert.equal(read(join(dir,'old.txt')),'更新');
    throw new Error('交付校验失败');
  }),/交付校验失败/);
  store.rollbackRun(run);
  store.discardCopy(run);
  assert.equal(read(join(dir,'old.txt')),'原文');
  assert.equal(read(join(dir,'deleted.txt')),'保留');
  assert.equal(read(join(dir,'colleague.txt')),'同事的交付');
  assert.ok(!existsSync(join(dir,'added.txt')));
  assert.equal(store.rows('artifacts').length,0);
});

test('版本管理按需签出，场景和 meta 互斥，未签出的文件保留，支持完整副本兜底',async t=>{
  const release=Promise.withResolvers();
  let a;
  const app=await fixture(t,async({workerId,cwd,checkout})=>{
    assert.ok(!existsSync(join(cwd,'large.bin')));
    if(workerId===a.id) {
      writeFileSync(join(cwd,'.alaya-tmp','request.json'),JSON.stringify({id:'r1',edit:['map.unity']}));
      const response=join(cwd,'.alaya-tmp','r1.json');
      for(let i=0;i<150 && !existsSync(response);i++) await delay(10);
      assert.ok(JSON.parse(read(response)).ok);
      await release.promise;
      writeFileSync(join(cwd,'map.unity'),'场景已更新');
    } else {
      assert.throws(()=>checkout({edit:['map.unity.meta']}),/独占/);
      assert.throws(()=>checkout({edit:['../secret']}),/清单/);
      assert.throws(()=>checkout({sync:['.env']}),/清单/);
      checkout({add:['sprite.png']});
      assert.deepEqual(checkout({release:['sprite.png']}).released,['sprite.png']);
      checkout({sync:['read.md']});
      assert.equal(read(join(cwd,'read.md')),'资料');
      assert.equal(checkout({full:true}).mode,'full');
      assert.ok(existsSync(join(cwd,'large.bin')));
      writeFileSync(join(cwd,'read.md'),'新资料');
    }
    return {text:'完成'};
  });
  const p=await app.act('project.create',{name:'按需',pm:job,settings:{sharedWorkspace:true}});
  a=await app.hire(p);
  const b=await app.hire(p),dir=sharedDir(p);
  for(const [n,t] of [['read.md','资料'],['map.unity','原场景'],['map.unity.meta','meta'],['.env','private'],['large.bin',Buffer.alloc(1048576)]]) writeFileSync(join(dir,n),t);
  const send=w=>app.act('chat.send',{mode:'new',workerId:w.id,text:'修改场景或资料'});
  const first=await send(a);
  try {
    for(let i=0;i<200 && !app.store.get('runs',first.id).opened;i++) await delay(10);
    assert.equal((await fetch(app.base+'/api/projects/'+p.id+'/versions')).status,404);
    const visible=(await app.state()).runs.find(r=>r.id===first.id);
    assert.ok(!('opened' in visible) && !('workMode' in visible));
    await app.finish((await send(b)).id);
  } finally {release.resolve();}
  await app.finish(first.id);
  assert.equal(read(join(dir,'map.unity')),'场景已更新');
  assert.equal(read(join(dir,'read.md')),'新资料');
  assert.equal(statSync(join(dir,'large.bin')).size,1048576);
  assert.ok(!existsSync(join(dir,'..','Run-'+first.id)));
});

test('不相交的文本修改直接合并，无需额外调用模型',async t=>{
  let a;
  const release=Promise.withResolvers();
  const app=await fixture(t,async({workerId,cwd,checkout})=>{
    checkout({edit:['main.cs']});
    if(workerId===a.id) await release.promise;
    const file=join(cwd,'main.cs');
    writeFileSync(file,workerId===a.id?'A\nb\nc\n':'a\nb\nC\n');
    return {text:'已修改'};
  });
  const p=await app.act('project.create',{name:'合并',pm:job,settings:{sharedWorkspace:true}});
  a=await app.hire(p);
  const b=await app.hire(p),file=join(sharedDir(p),'main.cs');
  writeFileSync(file,'a\nb\nc\n');
  const send=w=>app.act('chat.send',{mode:'new',workerId:w.id,text:'修改代码'});
  const first=await send(a);
  try { await app.finish((await send(b)).id); } finally {release.resolve();}
  const run=await app.finish(first.id);
  assert.deepEqual(run.merged,['main.cs']);
  assert.equal(read(file),'A\nb\nC\n');
  assert.equal(app.calls.length,2);
  assert.equal((await fetch(app.base+'/api/projects/'+p.id+'/versions/'+run.id+'?name=main.cs')).status,404);
  await app.act('version.resolve',{runId:run.id,projectId:p.id},400);
});

test('未签出的覆盖自动搁置，不能通过合并绕过签出',async t=>{
  const app=await fixture(t,async({cwd})=>{
    writeFileSync(join(cwd,'a.txt'),'草稿');
    return {text:'提交'};
  });
  const p=await app.act('project.create',{name:'搁置',pm:job,settings:{sharedWorkspace:true}});
  const w=await app.hire(p),file=join(sharedDir(p),'a.txt');
  writeFileSync(file,'初版');
  const run=await app.act('chat.send',{mode:'new',workerId:w.id,text:'制作说明'});
  assert.equal((await app.finish(run.id,'failed')).failureKind,'merge-conflict');
  assert.equal(read(file),'初版');
  await app.restart();
  const saved=app.store.progressFiles(app.store.get('runs',run.id));
  assert.equal(read(saved[0].path),'草稿');
  assert.equal(read(file),'初版');
  assert.equal(app.calls.length,1);
});

for(const mode of ['stale','invalid','cancel','binary']) test('自动合并只使用已核对的版本并保护同事成果 · '+mode,async t=>{
  let head,run,attempts=0;
  const name=mode==='binary'?'actor.png':'player.json';
  const app=await fixture(t,async({cwd,readOnly,checkout,prompt,signal,outputSchema,approve})=>{
    if(!readOnly) {
      checkout({edit:[name]});
      writeFileSync(join(cwd,name),'{"mine":1}');
      writeFileSync(join(cwd,'extra.txt'),'另一份成果');
      writeFileSync(head,'{"head":1}');
      return {text:'完成'};
    }
    attempts++;
    assert.equal(await approve('修改工程'),false);
    assert.ok(outputSchema.properties.content);
    const input=JSON.parse(prompt.split('\n').at(-1));
    assert.equal(input.base,'{}');
    assert.equal(input.mine,'{"mine":1}');
    assert.equal(input.head,read(head));
    if(mode==='invalid') return {text:JSON.stringify({action:'merge',content:'{bad'})};
    if(mode==='cancel') {
      while(!run) await delay(1);
      await app.act('run.cancel',{runId:run.id});
      assert.ok(signal.aborted);
    }
    if(mode==='stale' && attempts===1) writeFileSync(head,'{"head":2}');
    return {text:JSON.stringify({action:'merge',content:JSON.stringify({head:attempts,mine:1})})};
  });
  const p=await app.act('project.create',{name:'内部合并',pm:job,settings:{sharedWorkspace:true}});
  const w=await app.hire(p);
  head=join(sharedDir(p),name);
  writeFileSync(head,'{}');
  run=await app.act('chat.send',{mode:'new',workerId:w.id,text:'补充资源'});
  const end=await app.finish(run.id,mode==='stale'?'completed':mode==='cancel'?'cancelled':'failed');
  if(mode==='stale') {
    assert.equal(attempts,2);
    assert.deepEqual(JSON.parse(read(head)),{head:2,mine:1});
    assert.equal(read(join(sharedDir(p),'extra.txt')),'另一份成果');
  } else {
    assert.equal(attempts,mode==='binary'?0:mode==='cancel'?1:2);
    assert.equal(read(head),'{"head":1}');
    assert.ok(!existsSync(join(sharedDir(p),'extra.txt')));
    if(mode!=='cancel') assert.equal(end.failureKind,'merge-conflict');
  }
});

test('共享工单失败后只回滚共享区，重试仍在同一工程内执行',async t=>{
  let attempts=0;
  const {project,hire,act,finish,calls}=await fixture(t,async({cwd})=>{
    const file=join(cwd,'result.md');
    if(++attempts===1) {
      writeFileSync(file,'未完成');
      writeFileSync(join(cwd,'partial.txt'),'失败产物');
      throw new Error('模拟中断');
    }
    writeFileSync(file,read(file)+'，重试成功');
    return {text:'完成'};
  });
  const p=await project(),w=await hire(p);
  const shared=join(p.workspace,'Shared','Workspace');
  writeFileSync(join(shared,'result.md'),'原稿');
  writeFileSync(join(w.workspace,'Workspace','result.md'),'个人记录');
  const draft=await act('task.create',{projectId:p.id,title:'续写',brief:'续写原稿',
    items:[{workerId:w.id,kind:'shared',brief:'按要求续写'}]});
  const dispatched=await act('task.dispatch',{taskId:draft.id});
  const runId=dispatched.items[0].runId;
  await finish(runId,'failed');
  assert.equal(read(join(shared,'result.md')),'原稿');
  assert.equal(existsSync(join(shared,'partial.txt')),false);
  const retry=await act('run.retry',{runId});
  assert.equal((await finish(retry.id)).shared,true);
  assert.deepEqual(calls.map(c=>published(c.cwd)),[shared,shared]);
  assert.equal(read(join(shared,'result.md')),'原稿，重试成功');
  assert.equal(read(join(w.workspace,'Workspace','result.md')),'个人记录');
});

test('恢复后原地接续，历次验收隔离同名成果和会议纪要',async t=>{
  let n=0;
  const app=await fixture(t,async({cwd})=>{
    writeFileSync(join(cwd,'result.txt'),'version-'+(++n));
    return {text:'提交第'+n+'版'};
  });
  const p=await app.project(),w=await app.hire(p),projectId=p.id;
  const m=await app.act('meeting.open',{projectId,memberIds:[w.id],text:'制作文档'});
  const room=()=>app.store.get('meetings',m.id),task=()=>app.store.get('tasks',m.taskId);
  const tree=()=>app.store.get('projects',projectId).taskTree||{revision:0};
  const edit=(op,fields)=>app.act('task.tree',{projectId,revision:tree().revision,op,...fields});
  const accept=()=>app.act('meeting.accept',{meetingId:m.id,revision:room().revision});
  await app.finish(room().runIds.at(-1));
  const parent=(await edit('create',{name:'整理'})).key;
  await edit('move',{key:m.id,parent});
  await accept();
  if(!task().archivedAt) await edit('archive',{key:m.id});
  const first=task().deliveries[0],minutes=join(p.workspace,first.minutesPath),before=read(minutes);
  await app.restart();
  assert.equal((await edit('restore',{key:m.id})).meetingId,m.id);
  assert.equal(tree().nodes.find(node=>node.key===m.id).parent,parent);
  assert.equal(room().status,'clarify');
  assert.equal(task().status,'waiting');
  assert.deepEqual(room().memberIds,m.memberIds);
  assert.ok(!task().archivedAt);
  assert.equal(n,1);
  await app.act('meeting.accept',{meetingId:m.id,revision:first.revision},409);
  await app.act('meeting.say',{meetingId:m.id,text:'更新文档'});
  await app.finish(room().runIds.at(-1));
  await accept();
  await app.restart();
  const [old,next]=task().deliveries;
  assert.deepEqual(old,first);
  assert.equal(next.number,2);
  assert.notEqual(next.minutesPath,first.minutesPath);
  assert.equal(read(minutes),before);
  assert.match(read(join(p.workspace,next.minutesPath)),/更新文档/);
  const zip=(record,pid=projectId)=>fetch(app.base+'/api/projects/'+pid+'/deliveries/'+m.taskId+'/'+record.id+'.zip');
  for(const d of [old,next]){
    const res=await zip(d);
    assert.equal(res.status,200);
    const bytes=Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.includes('version-'+d.number));
    assert.ok(!bytes.includes('version-'+(3-d.number)));
  }
  assert.equal((await zip(old,(await app.project()).id)).status,404);
  assert.equal((await zip({id:randomUUID()})).status,404);
});

test('老版本只有验收消息和纪要时，恢复补记首次验收且不重复',async t=>{
  const app=await fixture(t),p=await app.project(),w=await app.hire(p);
  const room=await app.act('meeting.open',{projectId:p.id,memberIds:[w.id],text:'提交文档'});
  await app.finish(room.runIds[0]);
  const readRoom=()=>app.store.get('meetings',room.id);
  const task=()=>app.store.get('tasks',room.taskId);
  await app.act('meeting.accept',{meetingId:room.id,revision:readRoom().revision});
  const first=task().deliveries[0];
  app.store.patch('tasks',room.taskId,{deliveries:undefined});
  await app.act('task.reopen',{meetingId:room.id,revision:readRoom().revision});
  assert.deepEqual(task().deliveries,[{...first,id:task().deliveries[0].id}]);
  await app.act('meeting.say',{meetingId:room.id,text:'补充文档'});
  await app.finish(readRoom().runIds.at(-1));
  await app.act('meeting.accept',{meetingId:room.id,revision:readRoom().revision});
  assert.equal(task().deliveries.length,2);
});

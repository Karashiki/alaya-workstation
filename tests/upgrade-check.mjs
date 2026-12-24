// node tests/upgrade-check.mjs [unpacked-release/program]
// Use separate processes so no old SQLite handle or ESM import survives the update.
import assert from 'node:assert/strict';
import {execFileSync,fork} from 'node:child_process';
import {once} from 'node:events';
import {copyFileSync,cpSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,
  realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const baseline='Sworld-Studio-0.1.0-Windows-20261218.zip';
const config='SWORLD_PORT=45431\r\n';
const sharedName='共享说明.md',draftName='工作稿.md',binaryName='素材.bin';
const binary=Buffer.from([0,255,34,0,65,128,10,13]);
const revisedBinary=Buffer.from([1,254,34,0,65,128,10,13]);
const sharedText=id=>'共享工程 '+id;
const brief=id=>'设计原文 '+id+'\r\n第二行。';
const draft=id=>brief(id)+'\n初稿';
const read=path=>readFileSync(path,'utf8');
const tables=['projects','workers','tasks','meetings','runs','artifacts','messages'];

async function exercise(phase) {
  const app=process.cwd(),root=dirname(app);
  assert.equal(process.env.SWORLD_DATA_DIR,join(app,'.studio'));
  assert.equal(read(join(app,'.env')),config);
  if(phase==='http') {
    const {createServer}=await import(pathToFileURL(join(app,'server.mjs')));
    const previous=JSON.parse(read(join(root,'before.json')));
    const instance=createServer({dataDir:join(app,'.studio'),availability:()=>({codex:true}),
      agent:()=>{throw new Error('只读工作站检查不应派工');}});
    try {
      instance.server.listen(0,'127.0.0.1');
      await once(instance.server,'listening');
      const origin='http://127.0.0.1:'+instance.server.address().port;
      const request=async route=>{
        const res=await fetch(origin+route,{headers:{'x-alaya-view':'desktop'},signal:AbortSignal.timeout(10000)});
        assert.equal(res.status,200,route);
        return res;
      };
      const state=await (await request('/api/state')).json();
      assert.ok(state.capabilities.sharedWorkspace);
      for(const key of tables) assert.deepEqual(state[key].map(x=>x.id).sort(),previous[key].map(x=>x.id).sort());
      for(const room of state.meetings) assert.equal(room.status,'clarify');
      const file=previous.artifacts.find(a=>a.name===binaryName);
      assert.deepEqual(Buffer.from(await (await request('/api/artifacts/'+file.id)).arrayBuffer()),binary);
      const page=await (await request('/')).text();
      assert.match(page,/<title>[^<]*Alaya/i);
      assert.doesNotMatch(page,/三尺间|sworld/i);
      for(const icon of ['brand.svg','alaya.ico','alaya.png']) {
        const bytes=await (await request('/'+icon)).arrayBuffer();
        assert.deepEqual(Buffer.from(bytes),readFileSync(join(app,'public',icon)));
      }
      const assets=new Set([...page.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map(m=>m[1]));
      for(const route of assets) assert.ok((await (await request(route)).arrayBuffer()).byteLength>0);
      assert.match(await (await request('/usage.js')).text(),/子智能体明细/);
      console.log('已验证新版 HTTP 服务、网页资源、项目和待办清单、旧版二进制附件');
    } finally {await instance.close();}
    return;
  }
  const {createStore}=await import(pathToFileURL(join(app,'store.mjs')));
  const {createStudio}=await import(pathToFileURL(join(app,'studio.mjs')));
  const store=createStore(join(app,'.studio'));
  let respond;
  const studio=createStudio(store,{availability:()=>({codex:true}),runAgent:async args=>respond(args)});
  const act=(action,data)=>studio.action({action,...data});
  const wait=async(table,id,status)=>{
    for(let i=0;i<1000;i++) {
      const item=store.get(table,id);
      if(studio.idle() && item.status===status) return item;
      if(item.status==='failed') break;
      await delay(10);
    }
    assert.fail(JSON.stringify(store.rows('runs').map(r=>[r.kind,r.status,r.error])));
  };
  const custom=join(root,'自定义项目 & 资料');
  const snapshot=join(root,'before.json');
  try {
    const seed=phase==='seed';
    if(!seed) {
      const old=JSON.parse(read(snapshot));
      for(const table of tables) {
        assert.ok(old[table].length,table);
        for(const row of old[table]) assert.partialDeepStrictEqual(store.get(table,row.id),row);
      }
      console.log('已核对旧版记录',Object.fromEntries(tables.map(t=>[t,old[t].length])));
    }
    for(const baseDir of ['',custom]) {
      const name=baseDir?'外部项目':'默认项目';
      const project=seed?act('project.create',{name,baseDir,pm:{name:'主持人',engine:'codex'}}):
        store.rows('projects').find(p=>p.name===name);
      const {id:projectId,workspace,pmId}=project;
      assert.equal(workspace,join(baseDir || join(app,'Projects'),projectId));
      assert.equal(store.projectDir(projectId),workspace);
      const shared=join(workspace,'Shared','Workspace');
      const worker=seed?act('worker.create',{projectId,name:'作者',role:'制作设计稿',engine:'codex',model:'fixture'}):
        store.rows('workers').find(w=>w.projectId===projectId && w.id!==pmId);
      const workerId=worker.id;
      assert.equal(worker.model,'fixture');
      const files=()=>store.rows('artifacts').filter(a=>a.projectId===projectId);
      const source=seed?act('project.import',{projectId,name:'原始资料.md',
        contentBase64:Buffer.from(brief(projectId)).toString('base64')}):files().find(a=>a.resourcePath);
      assert.equal(read(store.file(source.id)),brief(projectId));
      assert.equal(read(join(workspace,source.resourcePath)),brief(projectId));

      if(seed) {
        act('project.configure',{projectId,settings:{autoSummary:false,autoArchive:false}});
        respond=({cwd})=>{
          assert.ok(cwd===shared || cwd.startsWith(join(workspace,'Shared','Run-')));
          writeFileSync(join(cwd,sharedName),sharedText(projectId));
          writeFileSync(join(cwd,binaryName),binary);
          return {text:'已交付共享工程'};
        };
        const task=act('task.create',{projectId,title:'旧版共享工程',brief:'制作素材',
          items:[{workerId,kind:'shared',brief:'保存说明和素材'}]});
        act('task.dispatch',{taskId:task.id});
        await wait('tasks',task.id,'review');
        act('task.complete',{taskId:task.id});
      }
      const note=files().find(a=>a.name===sharedName);
      assert.ok(note.shared && note.adopted);
      assert.equal(read(join(workspace,note.deliveryPath)),sharedText(projectId));
      assert.equal(read(join(shared,sharedName)),sharedText(projectId));
      assert.deepEqual(readFileSync(join(shared,binaryName)),binary);
      assert.deepEqual(readFileSync(store.preview(note.id,binaryName)),binary);

      const previous=files().find(a=>a.name===draftName);
      const oldRoom=store.rows('meetings').find(m=>m.projectId===projectId);
      const useShared=!seed && !!baseDir;
      if(!seed) {
        assert.equal(oldRoom.status,'clarify');
        assert.equal(oldRoom.threads.host,'host-'+projectId);
        assert.equal(oldRoom.threads[workerId],'author-'+projectId);
        assert.equal(project.settings.autoArchive,false);
        assert.equal(project.settings.autoSummary,false);
        assert.equal(read(store.file(previous.id)),draft(projectId));
        assert.equal(read(join(worker.workspace,'Workspace',draftName)),draft(projectId));
        if(useShared) act('project.configure',{projectId,settings:{sharedWorkspace:true}});
      }
      const output=useShared?sharedName:draftName;
      const inputs=seed?[source]:[source,previous];
      const result=draft(projectId)+(seed?'':'\n修订交付');
      const calls=[];
      respond=({workerId:actor,cwd,threadId,prompt,checkout})=>{
        calls.push(actor);
        if(actor===pmId) {
          const first=calls.length===1;
          if(!seed) {
            assert.equal(threadId,oldRoom.threads.host);
            assert.ok(prompt.includes('保留初稿并修订交付'));
          }
          const action=first?'dispatch':seed?'ask':'deliver';
          const assignments=first?[{workerId,kind:'work',instruction:'按原文制作并保留内容',
            artifactIds:inputs.map(a=>a.id)}]:[];
          const artifactIds=action==='deliver'?[files().findLast(a=>a.name===output).id]:[];
          return {threadId:'host-'+projectId,text:JSON.stringify({action,title:'交付测试',summary:'核对稿件',
            deliveryType:'files',reviewerIds:[],assignments,artifactIds})};
        }
        assert.equal(actor,workerId);
        if(useShared) {
          assert.ok(cwd.startsWith(join(workspace,'Shared','Run-')));
          checkout?.({edit:[sharedName,binaryName]});
        }
        else assert.equal(cwd,join(worker.workspace,'Workspace'));
        if(!seed && !useShared) assert.equal(threadId,oldRoom.threads[workerId]);
        const staged=inputs.map(file=>{
          const bytes=readFileSync(join(cwd,'.inputs',file.id,file.name));
          assert.deepEqual(bytes,readFileSync(store.file(file.id)));
          return bytes.toString('utf8');
        });
        if(!seed) assert.equal(read(join(cwd,output)),useShared?sharedText(projectId):draft(projectId));
        writeFileSync(join(cwd,output),seed?staged[0]+'\n初稿':staged[1]+'\n修订交付');
        if(useShared) writeFileSync(join(cwd,binaryName),revisedBinary);
        return {text:'稿件已交付',threadId:'author-'+projectId};
      };
      const room=seed?act('meeting.open',{projectId,text:'编写初稿，等待下一步确认'}):
        act('meeting.say',{meetingId:oldRoom.id,text:'保留初稿并修订交付'});
      const current=await wait('meetings',room.id,seed?'clarify':'review');
      assert.deepEqual(calls,[pmId,workerId,pmId]);
      assert.equal(read(store.file(files().findLast(a=>a.name===output).id)),result);
      if(!seed) {
        assert.equal(current.id,oldRoom.id);
        assert.equal(current.runIds.length,oldRoom.runIds.length+3);
        for(const id of current.runIds.slice(-3)) assert.equal(store.get('runs',id).status,'completed');
        const accepted=act('meeting.accept',{meetingId:current.id,revision:current.revision});
        assert.equal(accepted.status,'completed');
        assert.equal(store.get('tasks',oldRoom.taskId).status,'completed');
        const delivered=store.get('artifacts',accepted.resultArtifactIds[0]);
        assert.equal(delivered.shared,useShared);
        assert.equal(read(join(workspace,delivered.deliveryPath)),result);
        const minutes=read(join(workspace,accepted.minutesPath));
        assert.ok(minutes.includes('编写初稿，等待下一步确认') && minutes.includes('保留初稿并修订交付'));
        assert.equal(read(store.file(previous.id)),draft(projectId));
        assert.equal(read(store.file(note.id)),sharedText(projectId));
        // The same sibling path now holds different bytes in two immutable snapshots.
        if(useShared) assert.deepEqual(readFileSync(store.preview(delivered.id,binaryName)),revisedBinary);
        assert.deepEqual(readFileSync(store.preview(note.id,binaryName)),binary);
      }
      console.log(name,seed?'已生成共享工单、附件和待续办会议':'已续办原会议并验收新交付',useShared?'共享工作区':'员工工位');
    }
    if(seed) writeFileSync(snapshot,JSON.stringify(Object.fromEntries(tables.map(t=>[t,store.rows(t)]))));
  } finally {
    studio.shutdown();
    while(!studio.idle()) await delay(5);
    store.close();
  }
}

async function check(program) {
  const source=dirname(import.meta.dirname);
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-upgrade-')));
  const app=join(root,'Sworld-Studio');
  const home=join(root,'profile');
  const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,Path:process.env.PATH,
    TEMP:root,TMP:root,TMPDIR:root,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,
    CODEX_HOME:home,CODEX_BIN:join(home,'disabled-codex'),AGY_BIN:join(home,'disabled-agy'),
    SWORLD_DATA_DIR:join(app,'.studio')};
  async function run(phase) {
    const child=fork(import.meta.filename,[],{cwd:app,env:{...env,ALAYA_UPGRADE_CASE:phase},windowsHide:true});
    const [code]=await once(child,'exit');
    assert.equal(code,0,phase);
  }
  try {
    mkdirSync(home);
    mkdirSync(join(root,'自定义项目 & 资料'));
    writeFileSync(join(home,'models_cache.json'),JSON.stringify({models:[{slug:'fixture',visibility:'list'}]}));
    execFileSync('tar.exe',['-xf',join(source,'dist',baseline),'-C',root],{windowsHide:true});
    writeFileSync(join(app,'.env'),config,{flag:'wx'});
    await run('seed');
    const next=program?resolve(program):source;
    assert.ok(existsSync(join(next,'server.mjs')));
    if(program) {
      execFileSync(process.execPath,[join(dirname(next),'update.mjs'),app],{cwd:root,env,stdio:'inherit',windowsHide:true});
    } else {
      for(const file of readdirSync(next).filter(f=>f.endsWith('.mjs'))) copyFileSync(join(next,file),join(app,file));
      cpSync(join(next,'public'),join(app,'public'),{recursive:true});
      copyFileSync(join(next,'package.json'),join(app,'package.json'));
    }
    assert.equal(JSON.parse(read(join(app,'package.json'))).name,'alaya');
    for(const file of ['server.mjs','studio.mjs','room.mjs','public/app.js']) {
      assert.deepEqual(readFileSync(join(app,file)),readFileSync(join(next,file)),file);
    }
    await run('http');
    await run('resume');
    console.log('通过',baseline,program?'发布包更新':'工作区覆盖');
  } finally {
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
}

if(process.send && process.env.ALAYA_UPGRADE_CASE) await exercise(process.env.ALAYA_UPGRADE_CASE);
else await check(process.argv[2]);

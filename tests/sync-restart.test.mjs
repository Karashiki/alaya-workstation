import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from '../server.mjs';
import {lead} from './team.mjs';

test('Git 交接在重启时核对使用权，遵守远程开关，支持等待转停止，拒绝覆盖未同步文件',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alaya-git-test-'));
  const repo='org/restart',remote=join(root,'remote.git'),open=new Set();
  t.after(async()=>{
    await Promise.all([...open].map(app=>app.close()));
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  try {
    execFileSync('git',['init','--bare','--quiet','--initial-branch=main',remote],{cwd:root,windowsHide:true});
  } catch(error) {
    if(error.code==='ENOENT') return t.skip('需要安装 Git 才能运行跨工作站交接测试');
    throw error;
  }
  const calls=[];
  function workstation(name) {
    const app=createServer({
      dataDir:join(root,name),availability:()=>({codex:true}),
      syncOptions:{localRemotes:new Map([[repo,remote]]),pollMs:0},
      agent:async({signal})=>{
        calls.push({name,signal});
        await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
        signal.throwIfAborted();
      }
    });
    open.add(app);
    return app;
  }
  let office=workstation('office');
  const home=workstation('home');
  const {id:projectId,pmId}=office.studio.action({action:'project.create',name:'重启后交接',pm:lead});
  const sync=(app,op,fields)=>app.sync.action({action:'sync.'+op,projectId,...fields});
  const state=app=>app.sync.state().projects.find(p=>p.projectId===projectId);
  const progress=app=>join(app.store.sharedWorkspace(projectId),'progress.md');
  writeFileSync(progress(office),'已同步的内容');
  const {pairingKey}=await sync(office,'bind',{repo,deviceName:'公司',allowRemote:false});
  await home.sync.action({action:'sync.join',repo,deviceName:'家',pairingKey});
  await assert.rejects(sync(home,'request',{mode:'stop'}),/未允许远程交接/);
  assert.ok(!state(home).request);
  await sync(office,'options',{allowRemote:true});

  // Stop in the same JS turn as submission, before the scheduler's microtask.
  const chat=()=>office.studio.action({action:'chat.send',workerId:pmId,mode:'chat',text:'测试重启后派工'});
  const run=chat();
  const device=office.sync.state().deviceId;
  await office.close();
  open.delete(office);
  office=workstation('office');
  await delay(20);
  assert.equal(office.sync.state().deviceId,device);
  assert.equal(state(office).readOnly,true);
  assert.equal(office.store.get('runs',run.id).status,'queued');
  assert.throws(chat,{status:409});
  assert.equal(calls.length,0);
  await sync(office,'refresh');
  assert.deepEqual(calls.map(c=>c.name),['office']);
  assert.equal(office.store.get('runs',run.id).status,'running');

  await sync(home,'request',{mode:'wait',autoTake:true});
  const requestId=state(home).request.id;
  await sync(office,'refresh');
  assert.equal(state(office).request.accepted,true);
  assert.equal(calls[0].signal.aborted,false);
  await sync(home,'request',{mode:'stop',autoTake:true,expectedRequestId:requestId});
  assert.equal(state(home).request.id,requestId);
  await sync(office,'refresh');
  assert.equal(calls[0].signal.aborted,true);
  for(let i=0;i<200 && !office.studio.idle();i++) await delay(10);
  assert.equal(office.store.get('runs',run.id).status,'interrupted');
  if(state(office).phase==='draining') await sync(office,'refresh');
  assert.equal(state(office).phase,'ready');

  // Direct edits in an external editor bypass the disabled UI. A failed
  // takeover must leave the local file and the other device's request intact.
  writeFileSync(progress(office),'未上传的本地修改');
  await assert.rejects(sync(office,'take'),/未上传的修改|阻止覆盖/);
  assert.equal(readFileSync(progress(office),'utf8'),'未上传的本地修改');
  assert.equal(state(office).readOnly,true);
  await sync(home,'refresh');
  assert.equal(state(home).phase,'active');
  assert.equal(readFileSync(progress(home),'utf8'),'已同步的内容');
  assert.equal(home.store.get('runs',run.id).status,'interrupted');
  assert.equal(calls.length,1);
});

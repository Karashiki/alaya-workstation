import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from '../server.mjs';
import {lead} from './team.mjs';

async function until(test,message) {
  for(let n=0;n<500;n++) {
    if(test()) return;
    await delay(10);
  }
  assert.fail(message);
}

test('两台工作站通过 Git 双向交接，先等公司完工，再中断家里的执行，接管后分别确认队列',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alaya-git-test-'));
  const repo='org/game',remote=join(root,'empty.git'),apps=[];
  const finished=Promise.withResolvers();
  t.after(async()=>{
    finished.resolve();
    await Promise.all(apps.map(app=>app.close()));
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  try {
    execFileSync('git',['init','--bare','--quiet','--initial-branch=main',remote],{cwd:root,windowsHide:true});
  } catch(error) {
    if(error.code==='ENOENT') return t.skip('需要安装 Git 才能运行跨工作站交接测试');
    throw error;
  }
  const calls=[];
  let firstSignal,secondSignal;
  function machine(name) {
    const app=createServer({
      dataDir:join(root,name),
      syncOptions:{localRemotes:new Map([[repo,remote]]),pollMs:0},
      availability:()=>({codex:true}),
      agent:async({cwd,signal})=>{
        calls.push(name);
        const file=join(cwd,'progress.md');
        if(calls.length===1) {
          firstSignal=signal;
          writeFileSync(file,'公司正在工作');
          await finished.promise;
          signal.throwIfAborted();
          writeFileSync(file,'公司已交付');
        } else if(calls.length===2) {
          secondSignal=signal;
          writeFileSync(file,'家里尚未交付的草稿');
          await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
          signal.throwIfAborted();
        } else writeFileSync(file,'公司恢复排队任务');
        return {text:'本轮完成'};
      }
    });
    apps.push(app);
    return app;
  }
  const office=machine('office'),home=machine('home');
  const {id:projectId}=office.studio.action({action:'project.create',name:'交接测试',pm:lead,settings:{sharedWorkspace:true}});
  const {id:workerId}=office.studio.action({action:'worker.create',projectId,name:'程序',role:'开发',engine:'codex'});
  const start=(app,text)=>app.studio.action({action:'chat.send',workerId,mode:'new',text:text+' progress.md'});
  const state=app=>app.sync.state().projects.find(p=>p.projectId===projectId);
  const refresh=app=>app.sync.action({action:'sync.refresh',projectId});
  const request=(app,mode)=>app.sync.action({action:'sync.request',projectId,mode,autoTake:true,autoResume:false});
  const progress=app=>readFileSync(join(app.store.sharedWorkspace(projectId),'progress.md'),'utf8');
  const status=(app,run)=>app.store.get('runs',run.id).status;
  const readOnly=app=>{
    assert.equal(state(app).readOnly,true);
    assert.throws(()=>start(app,'禁止旧设备继续派工'),{status:409});
  };
  const bound=await office.sync.action({action:'sync.bind',projectId,repo,deviceName:'公司'});
  assert.equal(bound.ok,true);
  assert.ok(bound.pairingKey);
  const joined=await home.sync.action({action:'sync.join',repo,deviceName:'家',pairingKey:bound.pairingKey});
  assert.equal(joined.projectId,projectId);
  assert.equal(state(home).phase,'remote');
  assert.equal(state(home).readOnly,true);
  assert.notEqual(office.sync.state().deviceId,home.sync.state().deviceId);

  const first=start(office,'整理工程');
  const second=start(office,'检查工程');
  await until(()=>firstSignal,'公司首轮未启动');
  await request(home,'wait');
  await refresh(office);
  assert.equal(state(office).phase,'draining');
  readOnly(office);
  assert.equal(firstSignal.aborted,false);
  assert.equal(status(office,second),'queued');
  await refresh(home);
  assert.equal(state(home).readOnly,true);
  finished.resolve();
  await until(office.studio.idle,'公司执行未收尾');
  assert.equal(status(office,first),'completed');
  assert.deepEqual(calls,['office']);
  await refresh(office);
  assert.equal(state(office).phase,'ready');
  await refresh(home);
  assert.equal(state(home).phase,'active');
  assert.equal(state(home).holdQueue,true);
  assert.equal(progress(home),'公司已交付');
  assert.equal(status(home,first),'completed');
  assert.equal(status(home,second),'queued');
  assert.deepEqual(calls,['office']);
  await refresh(office);
  readOnly(office);

  await home.sync.action({action:'sync.resume',projectId});
  await until(()=>secondSignal,'家里未能恢复等待的任务');
  const third=start(home,'完成后续工作');
  assert.equal(progress(home),'公司已交付');
  const draft=home.store.runDir(home.store.get('runs',second.id));
  assert.equal(readFileSync(join(draft,'progress.md'),'utf8'),'家里尚未交付的草稿');
  await request(office,'stop');
  await refresh(home);
  await until(home.studio.idle,'家里执行未停止');
  assert.equal(secondSignal.aborted,true);
  assert.equal(status(home,second),'interrupted');
  assert.equal(progress(home),'公司已交付');
  assert.equal(status(home,third),'queued');
  if(state(home).phase==='draining') await refresh(home);
  assert.equal(state(home).phase,'ready');
  readOnly(home);
  await refresh(office);
  assert.equal(state(office).phase,'active');
  assert.equal(state(office).holdQueue,true);
  assert.equal(progress(office),'公司已交付');
  assert.equal(status(office,second),'interrupted');
  assert.equal(status(office,third),'queued');
  assert.deepEqual(calls,['office','home']);
  await office.sync.action({action:'sync.resume',projectId});
  await until(()=>status(office,third)==='completed','公司未能恢复家里排队的任务');
  assert.equal(progress(office),'公司恢复排队任务');
  assert.deepEqual(calls,['office','home','office']);
});

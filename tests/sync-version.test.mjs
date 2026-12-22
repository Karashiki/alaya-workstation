import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHmac,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProjectSync} from '../project-sync.mjs';
import {createStore} from '../store.mjs';
import {createStudio} from '../studio.mjs';
import {HANDOFF_SCHEMA,syncMetadata} from '../version.mjs';
import {lead} from './team.mjs';

test('Git 版本门禁拦截未接入设备和不兼容的停止请求，保留本机执行与云端版本',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alaya-git-test-'));
  const repo='org/versions',remote=join(root,'versions.git'),devices=[];
  t.after(async()=>{
    for(const {store,studio,sync} of devices) {
      await sync.close();
      studio.shutdown();
      while(!studio.idle()) await new Promise(resolve=>setImmediate(resolve));
      store.close();
    }
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  const git=(args,input)=>execFileSync('git',[
    '-c','user.name=Compatibility Test','-c','user.email=compat@alaya.invalid',
    '-c','commit.gpgSign=false','--git-dir',remote,...args
  ],{cwd:root,encoding:'utf8',input,windowsHide:true}).trimEnd();
  try {git(['init','--bare','--quiet','--initial-branch=main']);}
  catch(error) {
    if(error.code==='ENOENT') return t.skip('运行版本联调测试需要安装 Git');
    throw error;
  }
  let running;
  function device(name) {
    const path=join(root,name),store=createStore(path);
    const sync=createProjectSync(store,path,{localRemotes:new Map([[repo,remote]]),pollMs:0});
    const studio=createStudio(store,{syncGate:sync.gate,availability:()=>({codex:true}),
      runAgent:async({signal})=>{
        running=signal;
        await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
        signal.throwIfAborted();
      }});
    sync.start(studio);
    const app={store,sync,studio};
    devices.push(app);
    return app;
  }
  const a=device('office'),b=device('home');
  const {id:projectId,pmId}=a.studio.action({action:'project.create',name:'项目',pm:lead});
  const bind=a.sync.action({action:'sync.bind',projectId,repo,deviceName:'公司'});
  assert.equal(a.sync.canUpdate(),false);
  const {pairingKey}=await bind;
  const joinHome=()=>b.sync.action({action:'sync.join',repo,pairingKey,deviceName:'家'});
  const refresh=()=>a.sync.action({action:'sync.refresh',projectId});
  const view=()=>a.sync.state().projects[0];
  const chat=()=>a.studio.action({action:'chat.send',mode:'chat',workerId:pmId,text:'勿中断'});
  assert.equal(a.sync.canUpdate(),true);
  a.sync.pauseUpdates(true);
  assert.throws(chat,{status:409});
  await assert.rejects(refresh(),/更新/);
  a.sync.pauseUpdates(false);
  const original=JSON.parse(git(['show','control:control.json'])).data;
  assert.equal(original.schema,HANDOFF_SCHEMA);
  for(const [key,value] of Object.entries(syncMetadata())) {
    assert.equal(original[key],value);
    assert.equal(view()[key],value);
  }

  // Simulate another release on the same private test repository. Its
  // records are authenticated, so failures must be compatibility errors.
  const tip=()=>git(['rev-parse','refs/heads/control']);
  let seq=original.seq;
  function publishFixture(changes) {
    const parent=tip();
    const data={...original,...changes,seq:++seq};
    const signature=createHmac('sha256',Buffer.from(pairingKey,'base64url')).update(JSON.stringify(data)).digest('hex');
    const blob=git(['hash-object','-w','--stdin'],JSON.stringify({data,signature})+'\n');
    const tree=git(['mktree'],'100644 blob '+blob+'\tcontrol.json\n');
    const next=git(['commit-tree',tree,'-p',parent,'-m','Simulated release']);
    git(['update-ref','refs/heads/control',next,parent]);
    return next;
  }
  const incompatible={code:'INCOMPATIBLE_VERSION',status:409};
  const future=publishFixture({schema:HANDOFF_SCHEMA+1,syncVersion:2});
  await assert.rejects(joinHome(),incompatible);
  assert.equal(b.sync.state().projects.length,0);
  await assert.rejects(refresh(),incompatible);
  assert.equal(view().syncVersion,2);
  assert.equal(view().incompatible,true);
  assert.equal(view().readOnly,true);
  await assert.rejects(a.sync.action({action:'sync.save',projectId}),incompatible);
  assert.equal(tip(),future);

  publishFixture({});
  await refresh();
  assert.equal(view().incompatible,false);
  const run=chat();
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(running);
  const request={id:randomUUID(),lease:original.lease,from:b.sync.state().deviceId,ownerId:original.owner.id,
    mode:'stop',accepted:false,expiresAt:new Date(Date.now()+60000).toISOString(),...syncMetadata(),
    studioVersion:'999.0.0',minimumStudioVersion:'999.0.0'};
  const before=publishFixture({request});
  await assert.rejects(refresh(),incompatible);
  assert.equal(view().minimumStudioVersion,'999.0.0');
  assert.match(view().compatibilityError,/999\.0\.0/);
  assert.equal(view().readOnly,true);
  assert.equal(running.aborted,false);
  assert.equal(a.store.get('runs',run.id).status,'running');
  assert.equal(tip(),before);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {archiveName,openSource,sha256,signingMessage,verifyAsset} from '../update-source.mjs';
import {createUpdates,programChanged} from '../updates.mjs';
import {VERSION} from '../version.mjs';

const repo='studio/program', api='https://api.github.com/repos/'+repo;
const token='synthetic-credential-for-tests';
const privateRepo={id:321,full_name:repo,private:true,visibility:'private'};
const binary=Buffer.from('Windows update fixture');
const signature=Buffer.from(Buffer.alloc(64).toString('base64'));
const asset=(id,name,data)=>({id,name,state:'uploaded',size:data.length,digest:'sha256:'+sha256(data)});
function release(version,overrides={}) {
  const name=archiveName(version);
  return {tag_name:'v'+version,body:'notes for '+version,
    assets:[asset(1,name,binary),asset(2,name+'.sig',signature)],...overrides};
}

// Neither Git credentials nor the network are used, even during a redirect.
function fixtureSource(responses,calls=[]) {
  return openSource(repo,'.',{
    credentials:async()=>token,
    fetcher:async(url,opts)=>{
      calls.push({url,redirect:opts.redirect,auth:new Headers(opts.headers).get('Authorization')});
      return responses.shift() || new Response(null,{status:500});
    }
  });
}

test('Alaya 新机包、更新包与发布签名域一致，发布草稿采用新名称',async()=>{
  const version='0.2.0';
  assert.equal(archiveName(version,true),'Alaya-Windows-0.2.0.zip');
  assert.equal(archiveName(version),'Alaya-Update-Windows-0.2.0.zip');
  assert.equal(JSON.parse(signingMessage(archiveName(version),binary))[0],'alaya');
  const apiCalls=[];
  const source=await openSource(repo,'.',{
    credentials:async()=>token,
    fetcher:async(url,opts)=>{
      assert.equal(opts.headers['User-Agent'],'Alaya');
      apiCalls.push([url,opts.method]);
      if(url===api) return Response.json({...privateRepo,permissions:{push:true}});
      if(url.endsWith('/git/ref/tags/v0.2.0')) return Response.json({ref:'refs/tags/v0.2.0'});
      if(url.endsWith('/releases')) {
        const draft=JSON.parse(opts.body);
        assert.equal(draft.name,'Alaya v0.2.0');
        assert.equal(draft.draft,true);
        return Response.json({id:25});
      }
      if(url.startsWith('https://uploads.github.com/')) {
        const name=new URL(url).searchParams.get('name');
        assert.ok(name.startsWith('Alaya-'));
        return Response.json(asset(1,name,opts.body),{status:201});
      }
      assert.equal(url,api+'/releases/25');
      assert.equal(JSON.parse(opts.body).draft,false);
      return Response.json({});
    }
  });
  const files=[false,true].flatMap(fresh=>[[archiveName(version,fresh),binary],[archiveName(version,fresh)+'.sig',signature]]);
  assert.equal(await source.publish(version,'测试',files),'v0.2.0');
  assert.deepEqual(apiCalls.map(call=>call[1]),['GET','GET','POST','POST','POST','POST','POST','PATCH']);
});

test('更新包签名绑定文件名和内容，拒绝篡改、损坏签名及其他发布者',()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const file=archiveName('0.3.1');
  const sig=sign(null,signingMessage(file,binary),privateKey).toString('base64');
  verifyAsset(file,binary,sig+'\r\n',publicKey);
  const altered=Buffer.from(binary);
  altered[0]^=1;
  assert.throws(()=>verifyAsset(file,altered,sig,publicKey),/签名/);
  assert.throws(()=>verifyAsset(archiveName('0.3.2'),binary,sig,publicKey),/签名/);
  assert.throws(()=>verifyAsset(archiveName('0.3.1',true),binary,sig,publicKey),/签名/);
  assert.throws(()=>verifyAsset(file,binary,sig.slice(1),publicKey),/签名/);
  assert.throws(()=>verifyAsset(file,binary,sig),/签名/);
});

test('只接受指定 GitHub 私库，访问失败不回显响应正文',async()=>{
  for(const fields of [{private:false},{visibility:'public'},{full_name:'another/program'}]) {
    await assert.rejects(fixtureSource([Response.json({...privateRepo,...fields})]),/私有程序仓库/);
  }
  await assert.rejects(fixtureSource([new Response(token,{status:403})]),err=>
    err.message.includes('GitHub') && !err.message.includes(token));
});

test('稳定与预览通道按语义版本排序，草稿与非法标签不展示，不完整附件不可安装',async()=>{
  const incomplete=release('0.2.21');
  incomplete.assets.pop();
  const oversized=release('0.2.20');
  oversized.assets[0].size=128*1024*1024+1;
  const feed=[release('0.2.9'),release('0.3.0-rc.2'),release('0.2.10'),release('0.3.0-rc.10'),
    release('0.4.0',{prerelease:true}),release('0.5.0',{draft:true}),release('0.03.0'),incomplete,oversized];
  const source=await fixtureSource([Response.json(privateRepo),Response.json(feed),Response.json(feed)]);
  const stable=await source.list('stable');
  assert.deepEqual(stable.map(r=>r.version),['0.2.21','0.2.20','0.2.10','0.2.9']);
  assert.deepEqual(stable.map(r=>r.downloadable),[false,false,true,true]);
  await assert.rejects(source.get(stable[0]),/可验证/);
  const preview=await source.list('preview');
  assert.deepEqual(preview.map(r=>r.version),['0.4.0','0.3.0-rc.10','0.3.0-rc.2',...stable.map(r=>r.version)]);
});

test('下载跳转仅向 GitHub API 传递凭据，附件摘要正确也必须验证签名',async()=>{
  const host='https://release-assets.githubusercontent.com/';
  const redirect=name=>new Response(null,{status:302,headers:{Location:host+name}});
  const calls=[];
  const source=await fixtureSource([Response.json(privateRepo),Response.json([release('0.3.0')]),
    redirect('signature'),new Response(signature),redirect('package'),new Response(binary)],calls);
  const [item]=await source.list('stable');
  await assert.rejects(source.get(item),/签名/);
  assert.deepEqual(calls.map(c=>c.url),[api,api+'/releases?per_page=100&page=1',
    api+'/releases/assets/2',host+'signature',api+'/releases/assets/1',host+'package']);
  for(const c of calls) {
    assert.equal(c.redirect,'manual');
    assert.equal(c.auth,c.url.startsWith(api)?'Bearer '+token:null);
  }
});

test('拒绝非受信跳转和错误摘要，提前停止下载',async()=>{
  for(const location of ['https://files.invalid/asset','http://release-assets.githubusercontent.com/asset']) {
    const calls=[];
    const source=await fixtureSource([Response.json(privateRepo),Response.json([release('0.3.0')]),
      new Response(null,{status:302,headers:{Location:location}})],calls);
    const [item]=await source.list('stable');
    await assert.rejects(source.get(item),/不受信任/);
    assert.equal(calls.length,3);
  }
  const source=await fixtureSource([Response.json(privateRepo),Response.json([release('0.3.0')]),
    new Response(signature),new Response(Buffer.alloc(binary.length))]);
  const [item]=await source.list('stable');
  await assert.rejects(source.get(item),/摘要/);
});

function installation(t,{development=false}={}) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-update-test-')));
  t.after(()=>{
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  const dataDir=join(root,'data'), settings=join(dataDir,'Updates','settings.json');
  mkdirSync(dataDir);
  const files={};
  mkdirSync(join(root,'public'));
  for(const key of ['server.mjs','update-worker.mjs','studio.mjs','public/alaya.png','public/alaya.ico']) {
    writeFileSync(join(root,key),key);
    files[key]=sha256(key);
  }
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'alaya',version:VERSION}));
  writeFileSync(join(root,'build-state.mjs'),'export default '+JSON.stringify({version:VERSION,files}));
  // Marker only in this disposable directory. No actual Git repository is created.
  if(development) mkdirSync(join(root,'.git'));
  const mock={id:321,calls:[],idle:true,syncIdle:true,queued:[],feed:[release('2.1.0'),release('2.2.0-beta.1')]};
  const create=()=>{
    const service=createUpdates({root,dataDir,platform:'win32',instance:'test',stop:()=>assert.fail('unexpected stop'),
      canClose:()=>true,studio:{idle:()=>mock.idle},store:{queuedRuns:()=>mock.queued,rows:()=>mock.approvals||[]},
      sync:{canUpdate:()=>mock.syncIdle,gate:()=>false,usesRepo:name=>name==='studio/game'},
      source:async name=>{
        assert.equal(name,repo);
        return fixtureSource([Response.json({...privateRepo,id:mock.id}),Response.json(mock.feed)],mock.calls);
      },
      launch:()=>assert.fail('unexpected install')});
    t.after(()=>service.close());
    return service;
  };
  const service=create();
  const act=(op,params={})=>service.action({action:'update.'+op,...params});
  const configure=(options={})=>act('configure',{repo,channel:'stable',...options});
  return {root,settings,mock,service,act,configure,create};
}

test('更新源设置校验、仓库分离与本机持久化，清空地址时关闭自动检查',async t=>{
  const {settings,mock,act,configure,create}=installation(t);
  await assert.rejects(act('check'),/先填写/);
  await assert.rejects(configure({repo:'https://github.com/STUDIO/Game.git'}),/项目交接仓库/);
  await assert.rejects(configure({repo:'https://'+token+'@github.com/'+repo}),/GitHub/);
  await assert.rejects(configure({channel:'nightly'}),/通道/);
  const saved=await configure({repo:'https://github.com/Studio/Program.git',autoCheck:true,channel:'preview'});
  assert.equal(saved.repo,repo);
  assert.equal(saved.channel,'preview');
  const restored=await create().state();
  assert.equal(restored.autoCheck,true);
  assert.equal(restored.repo,repo);
  assert.equal(restored.channel,'preview');
  const cleared=await configure({repo:'',autoCheck:true});
  assert.equal(cleared.autoCheck,false);
  assert.equal(JSON.parse(readFileSync(settings,'utf8')).repo,'');
  assert.equal(mock.calls.length,0);
});

test('版本状态仅返回展示字段，检查后绑定仓库身份，拒绝旧目标及仓库变化',async t=>{
  const {settings,mock,act,configure}=installation(t);
  await configure();
  const stable=await act('check');
  assert.equal(stable.latest,'2.1.0');
  assert.equal(stable.available,true);
  assert.equal(stable.version,VERSION);
  assert.ok(stable.lastChecked);
  assert.ok(!('zip' in stable.history[0]) && !('signature' in stable.history[0]));
  assert.equal(JSON.stringify(stable).includes(token),false);
  assert.equal(readFileSync(settings,'utf8').includes(token),false);
  await configure({channel:'preview'});
  assert.equal((await act('check')).latest,'2.2.0-beta.1');
  await assert.rejects(act('install',{version:'2.1.0',confirmed:true}),/已变化/);
  mock.id++;
  await assert.rejects(act('check'),/仓库身份/);
});

test('检查后本地程序被修改，安装和回退都必须重新核对',async t=>{
  const {root,mock,service,act}=installation(t);
  assert.equal((await service.state()).dirty,false);
  writeFileSync(join(root,'studio.mjs'),'user edit');
  assert.equal(await programChanged(root),true);
  for(const op of ['install','rollback'])
    await assert.rejects(act(op,{version:'2.1.0',confirmed:true}),/本地修改/);
  assert.equal(mock.calls.length,0);
  assert.equal(readFileSync(join(root,'studio.mjs'),'utf8'),'user edit');
});

test('开发目录可以检查更新但禁止原址安装',async t=>{
  const {configure,act,mock}=installation(t,{development:true});
  await configure();
  const checked=await act('check');
  assert.equal(checked.mode,'development');
  assert.equal(checked.available,true);
  const before=mock.calls.length;
  await assert.rejects(act('install',{version:checked.latest,confirmed:true}),/开发目录/);
  assert.equal(mock.calls.length,before);
});

test('没有安装确认、正在执行、交接中或队列未清空时都不得下载',async t=>{
  const {mock,act,configure}=installation(t);
  await configure();
  const install=(confirmed=true)=>act('install',{version:'2.1.0',confirmed});
  await assert.rejects(install(false),/确认目标版本/);
  mock.idle=false;
  await assert.rejects(install(),/当前任务/);
  mock.idle=true;
  mock.approvals=[{status:'pending',kind:'run'}];
  await assert.rejects(install(),/审批/);
  mock.approvals=[];
  mock.syncIdle=false;
  await assert.rejects(install(),/项目同步/);
  mock.syncIdle=true;
  mock.queued=[{projectId:'p'}];
  await assert.rejects(install(),/排队/);
  assert.equal(mock.calls.length,0);
});

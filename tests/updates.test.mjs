import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync,sign} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {OFFICIAL_REPO,OFFICIAL_REPO_ID,archiveName,openSource,sha256,signingMessage,verifyAsset} from '../update-source.mjs';
import {createUpdates,programChanged} from '../updates.mjs';
import {VERSION} from '../version.mjs';

const repo='studio/program', api='https://api.github.com/repos/'+repo;
const token='synthetic-credential-for-tests';
const privateRepo={id:321,full_name:repo,private:true,visibility:'private'};
const publicRepo={...privateRepo,private:false,visibility:'public'};
const official={...publicRepo,id:1506545119,full_name:'Karashiki/alaya-workstation'};
const binary=Buffer.from('Windows update fixture');
const signature=Buffer.from(Buffer.alloc(64).toString('base64'));
const asset=(id,name,data)=>({id,name,state:'uploaded',size:data.length,digest:'sha256:'+sha256(data)});
function release(version,overrides={}) {
  const name=archiveName(version);
  return {tag_name:'v'+version,body:'notes for '+version,
    assets:[asset(1,name,binary),asset(2,name+'.sig',signature)],...overrides};
}

// Neither Git credentials nor the network are used, even during a redirect.
function fixtureSource(responses,calls=[],name=repo,credentials=async()=>assert.fail('匿名检查不应读取 Git 登录信息')) {
  return openSource(name,'.',{
    credentials,
    fetcher:async(url,opts)=>{
      calls.push({url,redirect:opts.redirect,auth:new Headers(opts.headers).get('Authorization')});
      return responses.shift() || new Response(null,{status:500});
    }
  });
}

function privateSource(responses,calls=[]) {
  return fixtureSource([new Response(null,{status:404}),...responses],calls,repo,async()=>{
    assert.equal(calls.length,1,'仅在匿名请求返回 404 后读取凭据');
    return token;
  });
}

test('Alaya 新机包、更新包与发布签名域一致，发布草稿采用新名称',async()=>{
  const version='0.2.0';
  assert.equal(archiveName(version,true),'Alaya-Windows-0.2.0.zip');
  assert.equal(archiveName(version),'Alaya-Update-Windows-0.2.0.zip');
  assert.equal(JSON.parse(signingMessage(archiveName(version),binary))[0],'alaya');
  const apiCalls=[];
  const source=await openSource(repo,'.',{
    auth:'publish',
    credentials:async()=>token,
    fetcher:async(url,opts)=>{
      assert.equal(opts.headers['User-Agent'],'Alaya');
      assert.equal(new Headers(opts.headers).get('Authorization'),'Bearer '+token);
      apiCalls.push([url,opts.method]);
      if(url===api) return Response.json({...publicRepo,permissions:{push:true}});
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

test('默认读取模式即使获得私库推送权限也不能用于发布',async()=>{
  const calls=[];
  const source=await privateSource([Response.json({...privateRepo,permissions:{push:true}})],calls);
  if(source.publish) await assert.rejects(source.publish('0.3.0','notes',[]));
  assert.deepEqual(calls.map(c=>c.url),[api,api]);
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

test('官方公开源锁定仓库身份，查询和下载无需 Git 凭据且拒绝错误签名',async()=>{
  assert.equal(OFFICIAL_REPO,'karashiki/alaya-workstation');
  assert.equal(OFFICIAL_REPO_ID,'1506545119');
  const calls=[];
  const source=await fixtureSource([Response.json(official),Response.json([release('2.0.0')]),
    new Response(signature),new Response(binary)],calls,OFFICIAL_REPO);
  assert.equal(source.id,OFFICIAL_REPO_ID);
  assert.equal(source.visibility,'public');
  const [item]=await source.list('stable');
  await assert.rejects(source.get(item),/签名/);
  assert.equal(calls.length,4);
  assert.ok(calls.every(c=>c.auth===null));
  for(const fields of [{id:official.id+1},{private:true,visibility:'private'},{full_name:repo}]) {
    await assert.rejects(fixtureSource([Response.json({...official,...fields})],[],OFFICIAL_REPO));
  }
  await assert.rejects(fixtureSource([new Response(null,{status:404})],[],OFFICIAL_REPO),/GitHub/);
});

function publicFallback(status,id=official.id) {
  const calls=[],version='0.2.0',file=archiveName(version);
  const website='https://github.com/'+OFFICIAL_REPO;
  const prefix='/'+official.full_name+'/releases/';
  const download=website+'/releases/download/v'+version+'/';
  const feed='<feed xmlns="http://www.w3.org/2005/Atom"><entry>'+
    '<id>tag:github.com,2008:Repository/'+id+'/v'+version+'</id><title>Alaya</title>'+
    '<updated>2026-12-22T04:11:31Z</updated><content type="html">hello</content></entry></feed>';
  const assets=[file,file+'.sig'].map(name=>
    '<a href="'+prefix+'download/v'+version+'/'+name+'">'+name+'</a>').join('\n');
  const source=openSource(OFFICIAL_REPO,'.',{
    credentials:async()=>{calls.push({credentials:true});return token;},
    fetcher:async(url,opts)=>{
      calls.push({url,auth:new Headers(opts.headers).get('Authorization')});
      if(url==='https://api.github.com/repos/'+OFFICIAL_REPO) return new Response(null,{status});
      if(url===website+'/releases.atom') return new Response(feed,{headers:{'Content-Type':'application/atom+xml'}});
      if(url===website+'.git/info/refs?service=git-upload-pack') return new Response(
        '003d'+'a'.repeat(40)+' refs/tags/v0.2.1\n0040'+'b'.repeat(40)+' refs/tags/v0.2.1^{}\n0000');
      if(url===website+'/releases/latest') return new Response(null,{status:302,
        headers:{Location:'https://github.com'+prefix+'tag/v'+version}});
      if(url===website+'/releases/expanded_assets/v'+version) return new Response(assets);
      if(url===download+file+'.sig') return new Response(signature);
      if(url===download+file) return new Response(binary);
      return new Response(null,{status:404});
    }
  });
  return {calls,source,zip:download+file};
}

test('官方 GitHub API 被限流后匿名回退到发布页，备用下载仍须校验签名',async()=>{
  for(const status of [403,429]) {
    const {calls,source,zip}=publicFallback(status);
    const fallback=await source;
    const [item]=await fallback.list('stable');
    assert.deepEqual(await fallback.tags('stable'),['0.2.1']);
    assert.equal(item.version,'0.2.0');
    assert.equal(item.downloadable,true);
    await assert.rejects(fallback.get(item),/签名/);
    const urls=new Set(calls.map(c=>c.url));
    assert.ok(urls.has(zip) && urls.has(zip+'.sig'));
    assert.ok(calls.every(c=>!c.credentials && !c.auth));
  }
});

test('官方备用发布页的仓库编号不一致时拒绝采用该版本',async()=>{
  const {calls,source,zip}=publicFallback(403,official.id+1);
  await assert.rejects(async()=>{await (await source).list('stable');});
  assert.ok(calls.every(c=>!c.credentials && !c.auth && !c.url.startsWith(zip)));
});

test('自定义仓库的身份和可见性必须一致，访问失败不回显响应正文',async()=>{
  for(const fields of [{private:false},{visibility:'public'},{full_name:'another/program'}]) {
    await assert.rejects(privateSource([Response.json({...privateRepo,...fields})]),/仓库/);
  }
  await assert.rejects(fixtureSource([Response.json({...publicRepo,full_name:'another/program'})]),/仓库/);
  await assert.rejects(fixtureSource([new Response(token,{status:403})]),err=>
    err.message.includes('GitHub') && !err.message.includes(token));
});

test('公开 Git 标签按语义版本排序，过滤非法和非版本标签，测试通道独立纳入预发布',async()=>{
  const tags=['v2.1.9','v2.1.10','v2.2.0-rc.2','v2.2.0-rc.10','v2.01.8','latest','dev'].map(name=>({name}));
  const calls=[];
  const source=await fixtureSource([Response.json(publicRepo),Response.json(tags),Response.json(tags)],calls);
  assert.deepEqual(await source.tags('stable'),['2.1.10','2.1.9']);
  assert.deepEqual(await source.tags('preview'),['2.2.0-rc.10','2.2.0-rc.2','2.1.10','2.1.9']);
  assert.equal(calls[1].url,api+'/tags?per_page=100&page=1');
  assert.ok(calls.every(c=>c.auth===null));
});

test('Git 标签列表超过一页时不能把第一页最大版本误判为最新版本',async()=>{
  const first=Array.from({length:100},(_,i)=>({name:'v1.1.'+i}));
  const calls=[];
  const source=await fixtureSource([Response.json(publicRepo),Response.json(first),
    Response.json([{name:'v1.2.0'}])],calls);
  const tags=await source.tags('stable');
  assert.equal(tags[0],'1.2.0');
  assert.equal(calls[2].url,api+'/tags?per_page=100&page=2');
});

test('稳定与预览通道按语义版本排序，草稿与非法标签不展示，不完整附件不可安装',async()=>{
  const incomplete=release('0.2.21');
  incomplete.assets.pop();
  const oversized=release('0.2.20');
  oversized.assets[0].size=128*1024*1024+1;
  const feed=[release('0.2.9'),release('0.3.0-rc.2'),release('0.2.10'),release('0.3.0-rc.10'),
    release('0.4.0',{prerelease:true}),release('0.5.0',{draft:true}),release('0.03.0'),incomplete,oversized];
  const source=await fixtureSource([Response.json(publicRepo),Response.json(feed),Response.json(feed)]);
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
  const source=await privateSource([Response.json(privateRepo),Response.json([release('0.3.0')]),
    redirect('signature'),new Response(signature),redirect('package'),new Response(binary)],calls);
  assert.equal(source.visibility,'private');
  const [item]=await source.list('stable');
  await assert.rejects(source.get(item),/签名/);
  assert.deepEqual(calls.map(c=>c.url),[api,api,api+'/releases?per_page=100&page=1',
    api+'/releases/assets/2',host+'signature',api+'/releases/assets/1',host+'package']);
  for(const [i,c] of calls.entries()) {
    assert.equal(c.redirect,'manual');
    assert.equal(c.auth,i>0 && c.url.startsWith(api)?'Bearer '+token:null);
  }
});

test('拒绝非受信跳转和错误摘要，提前停止下载',async()=>{
  for(const location of ['https://files.invalid/asset','http://release-assets.githubusercontent.com/asset']) {
    const calls=[];
    const source=await fixtureSource([Response.json(publicRepo),Response.json([release('0.3.0')]),
      new Response(null,{status:302,headers:{Location:location}})],calls);
    const [item]=await source.list('stable');
    await assert.rejects(source.get(item),/不受信任/);
    assert.equal(calls.length,3);
  }
  const source=await fixtureSource([Response.json(publicRepo),Response.json([release('0.3.0')]),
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
  const mock={id:321,calls:[],idle:true,syncIdle:true,queued:[],feed:[release('2.1.0'),release('2.2.0-beta.1')],
    tags:[{name:'v2.1.0'},{name:'v2.2.0-beta.1'}]};
  const create=()=>{
    const service=createUpdates({root,dataDir,platform:'win32',instance:'test',stop:()=>assert.fail('unexpected stop'),
      canClose:()=>true,studio:{idle:()=>mock.idle},store:{queuedRuns:()=>mock.queued,rows:()=>mock.approvals||[]},
      sync:{canUpdate:()=>mock.syncIdle,gate:()=>false,usesRepo:name=>name==='studio/game'},
      source:async name=>openSource(name,root,{
        credentials:async()=>assert.fail('公开更新不需要凭据'),
        fetcher:async(url,opts)=>{
          mock.calls.push(url);
          assert.equal(new Headers(opts.headers).has('Authorization'),false);
          const suffix=new URL(url).pathname.slice(('/repos/'+name).length);
          if(!suffix) return Response.json(name===OFFICIAL_REPO?official:{...publicRepo,id:mock.id});
          if(suffix==='/releases') return Response.json(mock.feed);
          if(suffix==='/tags') return mock.tagError?new Response(token,{status:403}):Response.json(mock.tags);
          return new Response(null,{status:500});
        }
      }),
      launch:()=>assert.fail('unexpected install')});
    t.after(()=>service.close());
    return service;
  };
  const service=create();
  const act=(op,params={})=>service.action({action:'update.'+op,...params});
  const configure=(options={})=>act('configure',{repo,channel:'stable',...options});
  return {root,settings,mock,service,act,configure,create};
}

test('默认使用官方源，首次手动检查前不访问 GitHub，保留已经绑定的仓库身份',async t=>{
  const {settings,mock,act,service,create}=installation(t);
  const initial=await service.state();
  assert.equal(initial.repo,OFFICIAL_REPO);
  assert.equal(initial.officialRepo,OFFICIAL_REPO);
  assert.equal(initial.autoCheck,false);
  assert.equal(mock.calls.length,0);
  const state=await act('check');
  assert.equal(state.visibility,'public');
  assert.equal(state.latestTag,'2.1.0');
  assert.equal(state.latest,'2.1.0');
  assert.equal(state.installVersion,'2.1.0');
  assert.equal(JSON.parse(readFileSync(settings,'utf8')).repositoryId,OFFICIAL_REPO_ID);
  assert.equal((await create().state()).repo,OFFICIAL_REPO);
});

test('更新源设置校验、仓库分离与本机持久化，清空地址时关闭自动检查',async t=>{
  const {settings,mock,act,configure,create}=installation(t);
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
  assert.equal((await create().state()).repo,'');
  await assert.rejects(act('check'),/先填写|配置|更新源/);
  assert.equal(mock.calls.length,0);
});

test('最新 Git 标签、最新 Release 和可安装版本相互独立，不能安装裸标签或缺签名的版本',async t=>{
  const {mock,act}=installation(t);
  mock.tags=[{name:'v2.3.0'}];
  const missing=release('2.2.0');
  missing.assets.pop();
  mock.feed=[missing,release('2.1.0')];
  const checked=await act('check');
  assert.equal(checked.latestTag,'2.3.0');
  assert.equal(checked.latest,'2.2.0');
  assert.equal(checked.installVersion,'2.1.0');
  assert.equal(checked.available,true);
  for(const version of ['2.2.0','2.3.0']) {
    await assert.rejects(act('install',{version,confirmed:true}),/已变化|不可安装/);
  }
  for(const feed of [[missing],[]]) {
    mock.feed=feed;
    const state=await act('check');
    assert.equal(state.latestTag,'2.3.0');
    assert.equal(state.latest,feed.length?'2.2.0':null);
    assert.equal(state.installVersion,null);
    assert.equal(state.available,false);
  }
  assert.ok(!mock.calls.some(url=>url.includes('/releases/assets/')));
});

test('有更新的 Git 标签时，也不允许重复安装本机版本或借此降级',async t=>{
  const {mock,act,configure}=installation(t);
  // The stable channel intentionally omits the current release on preview builds.
  if(VERSION.includes('-')) await configure({channel:'preview'});
  mock.tags=[{name:'v2.3.0'}];
  for(const version of [VERSION,'0.1.0']) {
    mock.feed=[release(version)];
    const state=await act('check');
    assert.equal(state.latestTag,'2.3.0');
    assert.equal(state.latest,version);
    assert.equal(state.available,false);
    await assert.rejects(act('install',{version,confirmed:true}),/已变化|不可安装/);
  }
  assert.ok(!mock.calls.some(url=>url.includes('/releases/assets/')));
});

test('标签请求失败时仍可查询正式版，无效标签不会残留，切换来源清除旧信息',async t=>{
  const {mock,act,configure}=installation(t);
  assert.equal((await act('check')).latestTag,'2.1.0');
  mock.tagError=true;
  const partial=await act('check');
  assert.equal(partial.latestTag,null);
  assert.ok(partial.tagWarning);
  assert.ok(!partial.tagWarning.includes(token));
  assert.equal(partial.latest,'2.1.0');
  assert.equal(partial.available,true);
  const swapped=await configure();
  assert.equal(swapped.latest,null);
  assert.equal(swapped.latestTag,null);
  assert.equal(swapped.installVersion,null);
  assert.equal(swapped.tagWarning,'');
  assert.equal(swapped.available,false);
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
  const preview=await act('check');
  assert.equal(preview.latest,'2.2.0-beta.1');
  assert.equal(preview.latestTag,'2.2.0-beta.1');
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

test('开发目录的 Git 元数据无效时，不回退到发行包或接受网页指定的更新源',async t=>{
  const {act,mock,settings,service}=installation(t,{development:true});
  const state=await act('configure',{repo:'untrusted/source',channel:'preview',autoCheck:true});
  assert.equal(state.mode,'development');
  assert.ok(state.blockedReason);
  assert.equal(state.autoCheck,true);
  assert.equal(JSON.parse(readFileSync(settings,'utf8')).repo,OFFICIAL_REPO);
  await assert.rejects(act('check'),/Git|开发目录/);
  for(const op of ['install','rollback']) await assert.rejects(act(op,{version:'2.1.0',confirmed:true}),/开发目录/);
  assert.equal((await service.state()).available,false);
  assert.equal(mock.calls.length,0);
});

test('开发目录按已检查的提交确认，拒绝任务占用、目标变动、降级与项目交接仓库',async t=>{
  const {root,service,act,mock}=installation(t,{development:true});
  const remote=join(root,'data','upstream');
  const git=(cwd,...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],
    {cwd,windowsHide:true,encoding:'utf8',timeout:15000}).trim();
  git(root,'init','-q','-b','main');
  writeFileSync(join(root,'server.mjs'),'// /api/health');
  writeFileSync(join(root,'.gitignore'),'/data/\n');
  git(root,'add','.');
  git(root,'commit','-qm','base');
  git(root,'clone','-q','--no-local',root,remote);
  git(root,'remote','add','team',remote);
  git(root,'config','branch.main.remote','team');
  git(root,'config','branch.main.merge','refs/heads/main');
  git(remote,'commit','--allow-empty','-qm','new');
  const {git:plan,available,installVersion}=await act('check');
  assert.equal(available,true);
  assert.equal(installVersion,VERSION);
  assert.equal(plan.upstream,'team/main');
  assert.ok(!JSON.stringify(plan).includes('identity'));
  const install=fields=>act('install',{version:VERSION,head:plan.head,target:plan.target,confirmed:true,...fields});
  await assert.rejects(install({confirmed:false}),/确认/);
  await assert.rejects(install({target:plan.head}),/确认/);
  mock.idle=false;
  await assert.rejects(install(),/当前任务/);
  mock.idle=true;
  git(remote,'commit','--allow-empty','-qm','moved');
  await assert.rejects(install(),/已变化/);
  writeFileSync(join(remote,'package.json'),JSON.stringify({name:'alaya',version:'0.0.1'}));
  git(remote,'commit','-qam','older');
  const older=await act('check');
  assert.equal(older.available,false);
  assert.match(older.blockedReason,/降级/);
  git(root,'remote','set-url','team','https://github.com/Studio/Game.git');
  assert.ok(await service.usesRepo('studio/game'));
  await assert.rejects(act('check'),/项目交接仓库/);
  assert.equal(git(root,'rev-parse','HEAD'),plan.head);
  assert.equal(service.pending,false);
  assert.equal(mock.calls.length,0);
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

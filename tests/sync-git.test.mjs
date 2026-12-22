import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,rm,mkdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createGitTransport,repositoryName,requirePrivate} from '../sync-git.mjs';

test('校验 GitHub 返回的可见性、仓库身份和推送权限，拒绝公共仓库及只读权限',async t=>{
  const meta={id:25,private:true,visibility:'private',full_name:'Org/Game',archived:false,permissions:{push:true}};
  let response;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'https://api.github.com/repos/org/game');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'Bearer fixture');
    return {ok:true,json:async()=>response};
  });
  const run=async args=>{
    assert.deepEqual(args,['credential','fill']);
    return 'username=test\npassword=fixture';
  };
  for(const change of [{private:false},{visibility:'public'},{visibility:'internal'},{full_name:'org/other'},
    {permissions:{push:false}},{archived:true}]) {
    response={...meta,...change};
    await assert.rejects(requirePrivate(run,'org/game'),/私有仓库/);
  }
  response=meta;
  assert.equal(await requirePrivate(run,'org/game'),'25');
});

test('GitHub 地址不允许本地路径、凭据、自定义主机或命令行参数',()=>{
  assert.equal(repositoryName('https://github.com/Me/My-Game.git'),'me/my-game');
  for(const s of ['ssh://example.com/owner/r','--config=/tmp/x','https://user:pass@github.com/a/b','D:\\work','a/..','file:///tmp/x','//example.org/x','xx/xx#fragment']) assert.throws(()=>repositoryName(s));
});

test('两份独立 Git 缓存交换带 LFS 的签名快照，历史分叉不能抢占控制分支',async t=>{
  const root=await mkdtemp(join(tmpdir(),'alaya-git-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const bare=join(root,'bare repo.git'),repo='example/game',key=randomBytes(32).toString('base64url');
  const git=(...args)=>execFileSync('git',args,{windowsHide:true,cwd:root,encoding:'utf8'});
  git('init','--bare','--quiet',bare);
  const opts={localRemotes:new Map([[repo,bare]]),lfsThreshold:2048};
  const [a,b]=['A','B'].map(name=>createGitTransport(join(root,name),repo,opts));
  const repositoryId=await a.open();
  await b.open(repositoryId);
  await a.checkEmpty();
  const base=join(root,'stage');
  for(const dir of ['game/Assets','state/blobs']) await mkdir(join(base,dir),{recursive:true});
  const content=randomBytes(8192),name='Assets/月 亮 [1].png';
  await writeFile(join(base,'game',name),content);
  await writeFile(join(base,'game','.gitattributes'),'*.txt text eol=lf\n');
  await writeFile(join(base,'game','a.txt'),'exact\r\n');
  await writeFile(join(base,'state/blobs/1'),content);
  const index=JSON.stringify({records:{projects:[],imageNotes:Array.from({length:54},(_,id)=>({id,text:'稿件'.repeat(15000)}))},
    snapshots:[],files:[],dirs:['Shared']});
  await writeFile(join(base,'state/snapshot.json'),index);
  const snapshot=await a.stage(base,null,'digest');
  const data={schema:1,seq:1,projectId:randomUUID(),repo,repositoryId,snapshot};
  const first=await a.publish(key,null,data,true);
  assert.match(git('--git-dir',bare,'show','main:'+name),/^version https:\/\/git-lfs/);
  await assert.rejects(b.read('a'.repeat(43)),/配对/);
  const other=await b.read(key);
  assert.deepEqual(other,first);
  const dest=join(root,'receive');
  await b.materialize(dest,snapshot);
  assert.deepEqual(await readFile(join(dest,'game',name)),content);
  assert.equal(await readFile(join(dest,'game','a.txt'),'utf8'),'exact\r\n');
  assert.equal(await readFile(join(dest,'game','.gitattributes'),'utf8'),'*.txt text eol=lf\n');
  assert.deepEqual(await readFile(join(dest,'state/blobs/1')),content);
  assert.equal(await readFile(join(dest,'state/snapshot.json'),'utf8'),index);
  const next=await a.publish(key,first,{...data,seq:2,owner:'a'});
  await assert.rejects(b.publish(key,other,{...data,seq:2,owner:'b'}));
  assert.deepEqual(await b.read(key,other),next);
});

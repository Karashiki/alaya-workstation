import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {inspectGit,applyGit} from '../git-update.mjs';

function git(cwd,...args) {
  return execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Test',
    '-c','user.email=test@local.invalid','-c','commit.gpgSign=false',...args],
    {cwd,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
}
function write(root,name,text) {
  const file=join(root,name);
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,text);
}
function commit(root,name,text) {
  write(root,name,text);
  git(root,'add','-f','--',name);
  git(root,'commit','-m','test');
  return git(root,'rev-parse','HEAD');
}
function fixture(t) {
  const tmp=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-git-test-')));
  t.after(()=>{
    assert.equal(realpathSync.native(tmp),tmp);
    rmSync(tmp,{recursive:true,force:true,maxRetries:3});
  });
  const remote=join(tmp,'上游 remote'),root=join(tmp,'本地 checkout');
  git(tmp,'init','-b','dev',remote);
  write(remote,'.gitignore','.studio/\n.cache/\nprivate/\n');
  write(remote,'package.json',JSON.stringify({name:'alaya',version:'0.2.2'}));
  write(remote,'server.mjs','// /api/health');
  git(remote,'add','.');
  git(remote,'commit','-m','initial');
  git(tmp,'clone','--no-local','--origin','team',remote,root);
  return {tmp,root,remote,head:git(root,'rev-parse','HEAD'),check:opts=>inspectGit(root,{fetch:true,...opts})};
}

test('按当前跟踪分支检查并仅快进已确认的提交，同版本提交也可更新',async t=>{
  const {root,head,remote,check}=fixture(t);
  git(root,'branch','-m','local');
  const target=commit(remote,'new.mjs','// updated');
  write(root,'.studio/private','data');
  const before=await inspectGit(root);
  assert.equal(before.branch,'local');
  assert.equal(before.upstream,'team/dev');
  assert.equal(before.dirty,false);
  assert.equal(git(root,'rev-parse','team/dev'),head);
  await assert.rejects(check({beforeFetch:info=>{
    assert.equal(info.identity,before.identity);
    throw Error('项目交接仓库');
  }}),/交接仓库/);
  assert.equal(git(root,'rev-parse','team/dev'),head);
  const plan=await check();
  assert.equal(plan.head,head);
  assert.equal(plan.target,target);
  assert.equal(plan.version,'0.2.2');
  assert.equal(plan.behind,1);
  assert.equal(plan.ahead,0);
  assert.equal(plan.blockedReason,'');
  assert.equal(git(root,'rev-parse','HEAD'),head);
  assert.equal(git(root,'rev-parse','team/dev'),target);
  commit(remote,'new.mjs','// later commit');
  await applyGit(root,plan);
  assert.equal(git(root,'rev-parse','HEAD'),target);
  assert.equal(readFileSync(join(root,'.studio/private'),'utf8'),'data');
  assert.equal(readFileSync(join(root,'new.mjs'),'utf8'),'// updated');
  assert.equal(git(root,'status','--porcelain'),'');
  await assert.rejects(applyGit(root,plan),/已变化/);
});

test('即使 Git 开启自动暂存，也不会快进有本地修改、未跟踪文件或暂存内容的工作树',async t=>{
  const {root,remote,head,check}=fixture(t);
  git(root,'config','merge.autoStash','true');
  const target=commit(remote,'server.mjs','// /api/health updated');
  const plan=await check();
  write(root,'new-file','draft');
  const res=await check();
  assert.equal(res.dirty,true);
  assert.equal(res.target,target);
  await assert.rejects(applyGit(root,plan),/未提交/);
  git(root,'add','new-file');
  await assert.rejects(applyGit(root,plan),/未提交/);
  write(root,'server.mjs','// local');
  await assert.rejects(applyGit(root,plan),/未提交/);
  assert.equal(readFileSync(join(root,'server.mjs'),'utf8'),'// local');
  assert.equal(git(root,'show',':new-file'),'draft');
  assert.equal(git(root,'stash','list'),'');
  assert.equal(git(root,'rev-parse','HEAD'),head);
});

test('分支、远程地址或跟踪提交在确认后变化时停止更新，凭据不回显',async t=>{
  const {root,remote,head,check}=fixture(t);
  commit(remote,'new.mjs','v1');
  const plan=await check();
  git(root,'branch','-m','local');
  await assert.rejects(applyGit(root,plan),/已变化/);
  git(root,'branch','-m','dev');
  git(root,'remote','set-url','team','https://user:FAKE-SECRET@github.com/Owner/Repo.git');
  const state=await inspectGit(root);
  assert.equal(state.repo,'owner/repo');
  assert.ok(!JSON.stringify(state).includes('FAKE-SECRET'));
  await assert.rejects(applyGit(root,plan),/已变化/);
  git(root,'remote','set-url','team','ext::FAKE-SECRET');
  await assert.rejects(check(),err=>err.message.includes('拉取') && !err.message.includes('FAKE-SECRET'));
  git(root,'remote','set-url','team',remote);
  commit(remote,'new.mjs','v2');
  await check();
  await assert.rejects(applyGit(root,plan),/已变化/);
  assert.equal(git(root,'rev-parse','HEAD'),head);
});

test('识别工作树标记文件、未设置上游、正在变基和分离 HEAD，子目录不会借用父仓库',async t=>{
  const {tmp,root,check}=fixture(t);
  const linked=join(tmp,'linked');
  git(root,'worktree','add','-b','other',linked,'team/dev');
  git(linked,'branch','--set-upstream-to=team/dev');
  assert.equal((await inspectGit(linked)).upstream,'team/dev');
  const sub=join(root,'nested');
  mkdirSync(sub);
  await assert.rejects(inspectGit(sub),/仓库/);
  git(root,'branch','--unset-upstream');
  assert.match((await check()).blockedReason,/上游/);
  git(root,'switch','--detach');
  assert.match((await check()).blockedReason,/分离/);
  mkdirSync(join(root,'.git','rebase-merge'));
  assert.match((await check()).blockedReason,/正在进行/);
});

test('本地领先、历史分叉时拒绝合并或倒退',async t=>{
  const {root,remote,check}=fixture(t);
  const local=commit(root,'local','mine');
  const ahead=await check();
  assert.match(ahead.blockedReason,/领先/);
  assert.equal(ahead.ahead,1);
  await assert.rejects(applyGit(root,ahead),/领先/);
  commit(remote,'upstream','theirs');
  const split=await check();
  assert.match(split.blockedReason,/分叉/);
  assert.equal(split.behind,1);
  await assert.rejects(applyGit(root,split),/分叉/);
  assert.equal(git(root,'rev-parse','HEAD'),local);
});

test('阻止远程提交覆盖忽略文件、自定义数据目录、项目及默认工作站目录',async t=>{
  const {root,remote,head,check}=fixture(t);
  commit(remote,'.cache/item','remote');
  const plan=await check();
  write(root,'.cache/item','mine');
  await assert.rejects(applyGit(root,plan),/忽略文件/);
  assert.equal(readFileSync(join(root,'.cache/item'),'utf8'),'mine');
  git(remote,'rm','.cache/item');
  commit(remote,'private/db/future','data');
  await assert.rejects(check({dataDir:join(root,'private','db')}),/数据目录/);
  commit(remote,'Projects/game/notes','private');
  await assert.rejects(check(),/数据目录/);
  git(remote,'rm','Projects/game/notes');
  commit(remote,'.studio/Updates/settings.json','{}');
  await assert.rejects(check(),/数据目录/);
  assert.equal(git(root,'rev-parse','HEAD'),head);
});

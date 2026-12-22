// Also copied next to the detached update worker. Never load code from the
// target tree to decide whether it is suitable for a fast-forward.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,lstatSync} from 'node:fs';
import {isAbsolute,join,relative,sep} from 'node:path';

const ensure=(ok,message)=>{if(!ok) throw Error(message);};
const oid=value=>/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const changed='Git 分支、上游或提交已变化，请重新检查更新';
const invalid='无法读取开发目录，请检查 Git 仓库、分支和文件权限';
const unsafe='更新会改动本机数据目录、忽略文件或特殊文件，请使用 Git 手动核对';
const incomplete='上游提交缺少有效的 Alaya 程序或健康检查，无法在线更新';
const operations=['index.lock','MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply','rebase-merge','sequencer','BISECT_START'];

function git(root,args,reason=invalid) {
  const env={...process.env};
  for(const key of Object.keys(env)) if(/^(GIT_|GCM_|SSH_ASKPASS|GH_TOKEN|GITHUB_TOKEN)/i.test(key)) delete env[key];
  Object.assign(env,{GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never',SSH_ASKPASS_REQUIRE:'never',
    GIT_SSH_COMMAND:'ssh -o BatchMode=yes',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',
    GIT_ALLOW_PROTOCOL:'https:ssh:file'});
  const flags=['--no-optional-locks','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
    '-c','submodule.recurse=false','-c','gc.auto=0','-c','maintenance.auto=false'];
  return new Promise((resolve,reject)=>{
    const child=execFile('git',[...flags,...args],{cwd:root,env,windowsHide:true,maxBuffer:4*1024*1024,
      timeout:args[0]==='fetch'?60000:15000},(error,stdout)=>{
      // A remote URL, helper response or Git diagnostic may contain secrets.
      if(error) return reject(Error(error.code==='ENOENT'?'找不到 Git，请安装后重启工作站':
        error.killed?'Git 操作超时，请检查网络和仓库状态':reason));
      resolve(stdout.replace(/\r?\n$/,''));
    });
    child.stdin.on('error',()=>{});
    child.stdin.end();
  });
}

function githubRepo(url) {
  const path=/^(?:git@)?github\.com:(.+)$/i.exec(url)?.[1] ||
    /^(?:https|ssh):\/\/(?:[^/]*@)?(?:ssh\.)?github\.com(?::\d+)?\/(.+)$/i.exec(url)?.[1];
  const name=path?.replace(/\/?$/,'').replace(/\.git$/i,'');
  return /^[\w-]+\/[\w.-]+$/.test(name)?name.toLowerCase():'';
}

async function local(root) {
  const marker=lstatSync(join(root,'.git'),{throwIfNoEntry:false});
  ensure(marker?.isDirectory()||marker?.isFile(),invalid);
  const [where,status,refs]=await Promise.all([
    git(root,['rev-parse','--show-toplevel','--absolute-git-dir','HEAD']),
    git(root,['status','--porcelain','--untracked-files=normal','--ignore-submodules=none']),
    git(root,['for-each-ref','--format=%(HEAD)%09%(refname)%09%(objectname)%09%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(symref)',
      'refs/heads','refs/remotes'])
  ]);
  const [top,dir,head]=where.split(/\r?\n/);
  ensure(top && !relative(root,top) && isAbsolute(dir) && oid(head),invalid);
  const rows=refs.split(/\r?\n/).map(line=>line.split('\t'));
  const [,ref,commit,tracking,remote,source]=rows.find(([star])=>star==='*')||[];
  const info={branch:ref?.slice('refs/heads/'.length)||'',upstream:'',head,target:'',version:'',
    dirty:!!status,ahead:0,behind:0,blockedReason:'',identity:'',repo:''};
  if(operations.some(file=>existsSync(join(dir,file)))) info.blockedReason='请先完成正在进行的 Git 操作';
  if(!ref) {
    info.blockedReason||='当前为分离 HEAD，请先切换到有远程上游的 Git 分支';
    return {info};
  }
  ensure(commit===head,changed);
  if(!tracking || !source || remote==='.') {
    info.blockedReason||='当前分支未配置远程上游，请先在 Git 中设置跟踪分支';
    return {info};
  }
  const upstream=rows.find(([,name])=>name===tracking);
  ensure(/^[a-z0-9][a-z0-9._-]*$/i.test(remote) && tracking.startsWith('refs/remotes/'+remote+'/') &&
    source.startsWith('refs/heads/') && !/[\s:*?\\]/.test(source+tracking) && !upstream?.[6],
    '请检查 Git 远程名称和分支跟踪配置');
  const url=await git(root,['remote','get-url','--all','--',remote]);
  ensure(url && !/[\r\n]/.test(url),'当前上游需要一个明确的 Git 拉取地址');
  info.identity=createHash('sha256').update(JSON.stringify([remote,url,source,tracking])).digest('hex');
  info.repo=githubRepo(url);
  info.upstream=tracking.slice('refs/remotes/'.length);
  return {info,remote,source,tracking,target:upstream?.[2]};
}

// Git disregards ignored files when reporting a clean worktree. Keep private
// paths off limits even when the remote adds a previously nonexistent file.
function checkPaths(root,dataDir,diff) {
  const data=dataDir && relative(root,dataDir).split(sep).join('/').toLowerCase();
  ensure(!dataDir || data,unsafe);
  const fields=diff.split('\0');
  for(let i=0;i<fields.length-1;i+=2) {
    const header=fields[i],name=fields[i+1],path=name.toLowerCase();
    ensure(/^:(?:100[67]\d\d|000000) (?:100[67]\d\d|000000) /.test(header) &&
      !/[\\:]/.test(path) && !/^(?:\.studio(?:-[^/]*)?|projects|node_modules|dist|reports|\.env(?:\.[^/]*)?)(?:\/|$)/.test(path) &&
      !(data && (path===data || path.startsWith(data+'/') || data.startsWith(path+'/'))),unsafe);
    if(header.endsWith(' A')) ensure(!existsSync(join(root,name)),unsafe);
  }
}

async function compare(root,{info,target},dataDir) {
  ensure(oid(target),changed);
  info.target=target;
  const [counts,pkg,server]=await Promise.all([
    git(root,['rev-list','--left-right','--count',info.head+'...'+target]),
    git(root,['cat-file','blob',target+':package.json'],incomplete),
    git(root,['cat-file','blob',target+':server.mjs'],incomplete)
  ]);
  let manifest;
  try {manifest=JSON.parse(pkg);} catch {throw Error(incomplete);}
  ensure(manifest?.name==='alaya' && typeof manifest.version==='string' && server.includes('/api/health'),incomplete);
  info.version=manifest.version;
  [info.ahead,info.behind]=counts.split(/\s+/).map(Number);
  if(info.ahead) info.blockedReason=info.behind?'本地分支与上游已分叉，请在 Git 中手动处理':'本地分支领先上游，已保留本地提交';
  else if(info.behind) {
    const [diff,files]=await Promise.all([
      git(root,['diff','--raw','-z','--no-renames','--no-ext-diff','--no-textconv',info.head,target]),
      git(root,['ls-files','-v','-z'])
    ]);
    ensure(!files.split('\0').some(row=>/^[a-zS] /.test(row)),'工作树有跳过检查的文件，请通过 Git 手动更新');
    checkPaths(root,dataDir,diff);
  }
  return info;
}

const same=(a,b)=>['branch','upstream','head','identity'].every(key=>a[key]===b[key]);
export async function inspectGit(root,{fetch=false,dataDir,beforeFetch}={}) {
  const {info,remote,source,tracking}=await local(root);
  if(!fetch || info.blockedReason) return info;
  await beforeFetch?.(info);
  // Ignore configured wildcard refspecs and leave unrelated refs, tags,
  // FETCH_HEAD and the user's current branch alone.
  await git(root,['fetch','--no-tags','--no-recurse-submodules','--no-auto-gc','--no-write-fetch-head',
    '--no-prune','--no-prune-tags','--refmap=','--',remote,source+':'+tracking],
    '无法拉取 Git 上游，请检查网络、远程分支和本机 Git 登录');
  const next=await local(root);
  ensure(same(info,next.info),changed);
  if(next.info.blockedReason) return next.info;
  return compare(root,next,dataDir);
}

export async function applyGit(root,plan,{dataDir}={}) {
  const snapshot=await local(root);
  const {info,target}=snapshot;
  ensure(!info.blockedReason,info.blockedReason);
  ensure(!info.dirty,'开发目录有未提交的修改，请在 Git 中保存后重新检查');
  ensure(same(info,plan) && target===plan.target,changed);
  await compare(root,snapshot,dataDir);
  ensure(!info.blockedReason && info.behind>0 && info.version===plan.version,info.blockedReason||changed);
  await git(root,['merge','--ff-only','--no-autostash','--no-squash','--no-overwrite-ignore','--no-edit','--',target],
    'Git 快进失败，请检查本地文件、分支和 Git 状态');
  const after=await local(root);
  ensure(after.info.head===target && after.info.branch===plan.branch && !after.info.dirty,
    '快进后 Git 提交或工作树状态不符，请手动核对');
}

// The Git directory is always private to this installation. Never run Git inside
// a user project, execute its hooks or check out a branch selected by the remote.
import { execFile } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdir, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises';
import { assertCompatible, assertControl, syncMetadata } from './version.mjs';

const oid = value => typeof value==='string' && /^[0-9a-f]{40}$/.test(value);
const heads=['main','handoff','control'];
export function repositoryName(input) {
  const m=typeof input==='string' && /^(?:https:\/\/github\.com\/)?([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,100}?)\/?$/i.exec(input.trim());
  const name=m && m[2].replace(/\.git$/i,'');
  if(!name || /^\.+$/.test(name)) throw Error('请填写 GitHub 私有仓库 owner/repo 或 HTTPS 地址，不要附带访问令牌');
  return (m[1]+'/'+name).toLowerCase();
}

function gitExec(cwd,args,{input='',extra={},timeout=90_000}={}) {
  const env={...process.env};
  for(const k of Object.keys(env)) if(/^(GIT_|GCM_|DEEPSEEK_|GH_TOKEN|GITHUB_TOKEN)/i.test(k)) delete env[k];
  Object.assign(env,{GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never',GIT_LFS_SKIP_SMUDGE:'0',...extra});
  return new Promise((done,fail)=>{
    const child=execFile('git',['-c','core.hooksPath='+join(cwd,'disabled-hooks'),'-c','core.autocrlf=false',
      '-c','core.longpaths=true','-c','commit.gpgSign=false','-c','user.name=Alaya',
      '-c','user.email=sync@alaya.invalid','-c','protocol.ext.allow=never','-c','http.followRedirects=false',
      '-c','filter.lfs.process=git-lfs filter-process','-c','filter.lfs.required=true',...args],
      {cwd,env,timeout,maxBuffer:8*1024*1024,windowsHide:true},(err,out,stderr)=>{
        if(!err) return done(out.trimEnd());
        // No command lines, credential helper responses, local paths or remote
        // diagnostic strings go to the browser or the persisted control record.
        let why='Git 操作失败，请检查网络、私库权限和本机 Git HTTPS 登录';
        if(err.code==='ENOENT') why='找不到 Git，请安装 Git 并重新启动工作站';
        else if(err.killed) why='Git 操作超时，连接恢复后请重新检查远端状态';
        else if(/non-fast-forward|fetch first|stale info|cannot lock ref|failed to update ref/i.test(stderr))
          why='交接状态已变化，请刷新后重试。已保留本机版本';
        else if(/lfs|smudge filter/i.test(stderr) || args[0]==='lfs')
          why='大文件传输失败，请检查 Git LFS 安装、权限和用量额度';
        else if(args[0]==='credential') why='请先使用 Git 凭据管理器登录 GitHub HTTPS，并授予私库读写权限';
        else if(/large files|exceeds|too large/i.test(stderr)) why='超过仓库大小限制，请减少本次同步的大文件';
        fail(Error(why));
      });
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
  });
}

// GitHub REST metadata is verified separately from access to Git objects. A
// public repository with write access would also pass a normal git push.
export async function requirePrivate(run,repo) {
  const answer=await run(['credential','fill'],{input:'protocol=https\nhost=github.com\npath='+repo+'.git\n\n',timeout:15000});
  const token=/^password=(.+)$/m.exec(answer)?.[1]?.trim();
  if(!token) throw Error('无法读取 GitHub HTTPS 凭据');
  let info;
  try {
    const res=await fetch('https://api.github.com/repos/'+repo,{redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'User-Agent':'Alaya'}});
    if(res.ok) info=await res.json();
  } catch {}
  if(!info) throw Error('无法向 GitHub 确认仓库权限，请检查网络、API 额度和本机登录');
  if(!info.private || info.visibility!=='private' || info.full_name?.toLowerCase()!==repo ||
      info.archived || info.permissions?.push!==true) throw Error('仅支持当前账号可写、未归档的 GitHub 私有仓库');
  return String(info.id);
}

function mac(key,data) {
  return createHmac('sha256',Buffer.from(key,'base64url')).update(JSON.stringify(data)).digest();
}
function unpack(key,raw,repo) {
  let data,signature;
  try { ({data,signature}=JSON.parse(raw)); } catch {}
  if(!data || typeof signature!=='string' || !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(mac(key,data),Buffer.from(signature,'hex'))) throw Error('配对密钥不正确，或远端交接记录校验失败');
  assertControl(data);
  if(data.repo!==repo || !/^[a-f0-9-]{36}$/.test(data.projectId) ||
      !Number.isSafeInteger(data.seq) || !oid(data.snapshot?.main) || !oid(data.snapshot?.handoff))
    throw Error('交接数据格式或仓库不匹配，请检查工作站版本');
  return data;
}

const attrs='* -text -ident -filter -working-tree-encoding\n';
function lfsRules(paths) {
  return paths.map(name=>JSON.stringify('/'+name.replace(/([*?[\]\\])/g,'\\$1'))+
    ' filter=lfs diff=lfs merge=lfs -text\n').join('');
}
async function largeFiles(root,threshold,prefix='') {
  const paths=[];
  for(const item of await readdir(join(root,prefix),{withFileTypes:true})) {
    const name=prefix+item.name;
    if(/^\.github\/workflows(?:\/|$)/i.test(name) || /^\.lfsconfig$/i.test(name))
      throw Error('项目含 GitHub 工作流或自定义 LFS 配置，请先移出项目交接范围');
    if(item.isDirectory()) paths.push(...await largeFiles(root,threshold,name+'/'));
    else if(!item.isFile()) throw Error('同步目录存在不支持的文件类型');
    else if((await stat(join(root,name))).size>threshold) paths.push(name);
  }
  return paths.sort();
}

// Avoid an ever-growing LFS object for every small database change. Keep
// ordinary rows in bounded, diffable JSON files. The signed digest covers the
// exact reassembled document, including field order, before it is installed.
async function separateHistory(dir) {
  const path=join(dir,'state','snapshot.json');
  let info;
  try {info=await stat(path);} catch(error) {if(error.code==='ENOENT') return false;throw error;}
  const index=JSON.parse(await readFile(path,'utf8'));
  assertCompatible(index,index.version);
  if(info.size<=4*1024*1024) return false;
  const folder=join(dir,'state','history');
  await mkdir(folder);
  async function split(type,items) {
    if(!/^[a-zA-Z]+$/.test(type) || !Array.isArray(items)) throw Error('历史记录分组无效');
    const names=[];
    let batch=[],size=0;
    async function flush() {
      const name=type+'-'+String(names.length).padStart(5,'0')+'.json';
      await writeFile(join(folder,name),'[\n'+batch.join(',\n')+'\n]');
      names.push(name);
      batch=[];size=0;
    }
    for(const row of items) {
      const text=JSON.stringify(row);
      const bytes=Buffer.byteLength(text)+2;
      if(batch.length && size+bytes>4*1024*1024) await flush();
      batch.push(text);size+=bytes;
    }
    if(batch.length) await flush();
    return names;
  }
  for(const type of Object.keys(index.records)) index.records[type]=await split(type,index.records[type]);
  for(const type of ['snapshots','files','dirs']) index[type]=await split(type,index[type]);
  await writeFile(path,JSON.stringify(index));
  return true;
}
async function combineHistory(dir) {
  const path=join(dir,'state','snapshot.json');
  const index=JSON.parse(await readFile(path,'utf8'));
  assertCompatible(index,index.version);
  async function combine(names) {
    const rows=[];
    for(const name of names) {
      if(!/^[a-zA-Z]+-\d+\.json$/.test(name)) throw Error('交接历史文件名无效');
      for(const row of JSON.parse(await readFile(join(dir,'state','history',name),'utf8'))) rows.push(row);
    }
    return rows;
  }
  for(const type of Object.keys(index.records)) index.records[type]=await combine(index.records[type]);
  for(const type of ['snapshots','files','dirs']) index[type]=await combine(index[type]);
  await writeFile(path,JSON.stringify(index));
}

// localRemotes is constructor injection for isolated tests. No HTTP field or
// environment variable can select file:// transport in the running service.
export function createGitTransport(root,repo,{localRemotes,lfsThreshold=8*1024*1024}={}) {
  const local=localRemotes?.get(repo);
  const url=local ? resolve(local) : 'https://github.com/'+repo+'.git';
  const cwd=join(root,'repos',createHash('sha256').update(repo).digest('hex'));
  const gitDir=join(cwd,'.git');
  const run=(args,options)=>gitExec(cwd,args,options);
  let opened=false,verifiedId,checked=0;
  async function open(expectedId,refresh=false) {
    if(!opened) {
      await mkdir(cwd,{recursive:true});
      await run(['init','--quiet','--initial-branch=main','--object-format=sha1']);
      await run(['config','remote.origin.url',url]);
      await run(['config','remote.origin.fetch','+refs/heads/*:refs/remotes/origin/*']);
      for(const flags of [[],['--push']]) {
        if(await run(['remote','get-url',...flags,'--all','origin'])!==url)
          throw Error('检测到 Git 仓库地址重写，已停止同步');
      }
      if(!local) await run(['config','lfs.url',url+'/info/lfs']);
      opened=true;
    }
    if(!verifiedId || refresh || Date.now()-checked>300_000) {
      verifiedId=local ? 'local:'+repo : await requirePrivate(run,repo);
      checked=Date.now();
    }
    if(expectedId && verifiedId!==expectedId) throw Error('远端仓库身份已变化，已停止同步');
    return verifiedId;
  }
  async function read(key,last) {
    const tip=(await run(['ls-remote','--heads','origin','refs/heads/control'])).split(/\s/)[0];
    if(!oid(tip)) throw Error('未找到交接记录，请在来源设备绑定空仓库并完成首次保存');
    if(tip===last?.tip) {
      assertControl(last.data);
      return last;
    }
    await run(['fetch','--quiet','--no-tags','origin','refs/heads/control']);
    const hash=await run(['rev-parse','FETCH_HEAD']);
    const data=unpack(key,await run(['show',hash+':control.json']),repo);
    if(last && hash!==last.tip && data.seq<=last.data.seq) throw Error('远程交接记录发生回退，已停止接管');
    return {tip:hash,data};
  }
  async function commit(tree,parent,message) {
    if(parent && await run(['rev-parse',parent+'^{tree}'])===tree) return parent;
    return run(['commit-tree',tree,...(parent?['-p',parent]:[]),'-m',message]);
  }
  async function publish(key,previous,data,withFiles=false) {
    if(previous) assertControl(previous.data);
    assertControl(data);
    await open(data.repositoryId,withFiles || !!data.request);
    const record=JSON.stringify({data,signature:mac(key,data).toString('hex')})+'\n';
    const blob=await run(['hash-object','-w','--stdin'],{input:record});
    const tree=await run(['mktree'],{input:'100644 blob '+blob+'\tcontrol.json\n'});
    const tip=await commit(tree,previous?.tip,'Project handoff '+data.seq);
    // Publish the control record and its two snapshots together. Both
    // candidates use the same parent, so only one can fast-forward.
    const changes=withFiles ? heads : ['control'];
    const args=changes.map(name=>(name==='control'?tip:data.snapshot[name])+':refs/heads/'+name);
    await run(['push','--atomic','--quiet','origin',...args],{timeout:600_000});
    return {tip,data};
  }
  async function index(dir,branch,paths,fn) {
    const idx=join(gitDir,'sync-index-'+branch);
    await rm(idx,{force:true});
    await writeFile(join(gitDir,'info','attributes'),attrs+lfsRules(paths));
    const extra={GIT_DIR:gitDir,GIT_WORK_TREE:dir,GIT_INDEX_FILE:idx};
    const work=(args,options)=>run(['-C',dir,...args],{...options,extra});
    try {return await fn(work);}
    finally {await rm(idx,{force:true});}
  }
  async function stage(dir,previous,digest) {
    if(previous) assertCompatible(previous);
    await open(verifiedId,true);
    const transport={...syncMetadata(),split:await separateHistory(dir)};
    const result={...syncMetadata(),digest};
    for(const [branch,folder] of [['main','game'],['handoff','state']]) {
      const workDir=join(dir,folder);
      await mkdir(workDir,{recursive:true});
      const paths=await largeFiles(workDir,lfsThreshold);
      const attribute=join(workDir,'.gitattributes');
      let original=null;
      if(paths.length) {
        try {original=(await readFile(attribute)).toString('base64');} catch(e) {if(e.code!=='ENOENT') throw e;}
        if(paths.includes('.gitattributes')) throw Error('项目 .gitattributes 文件过大');
        await writeFile(attribute,Buffer.concat([Buffer.from(original||'','base64'),Buffer.from('\n# Alaya Git LFS\n'+lfsRules(paths))]));
      }
      transport[branch]={paths,original};
      if(branch==='handoff') await writeFile(join(workDir,'transport.json'),JSON.stringify(transport));
      result[branch]=await index(workDir,branch,paths,async work=>{
        await work(['add','-f','--all','--','.'],{timeout:600_000});
        return commit(await work(['write-tree']),previous?.[branch],'Alaya '+branch+' snapshot');
      });
      await run(['update-ref','refs/heads/prepared-'+branch,result[branch]]);
      if(paths.length && previous?.[branch]!==result[branch])
        await run(['lfs','push','origin','prepared-'+branch],{timeout:900_000});
    }
    return result;
  }
  async function materialize(dir,snapshot) {
    assertCompatible(snapshot);
    await run(['fetch','--no-tags','--quiet','origin','refs/heads/main','refs/heads/handoff'],{timeout:600_000});
    const transport=JSON.parse(await run(['show',snapshot.handoff+':transport.json']));
    assertCompatible(transport);
    for(const [branch,folder] of [['main','game'],['handoff','state']]) {
      const {paths,original}=transport[branch];
      const dest=join(dir,folder);
      await mkdir(dest,{recursive:true});
      const files=await run(['ls-tree','-r',snapshot[branch]]);
      if(files && files.split('\n').some(line=>!/^100(?:644|755) blob /.test(line))) throw Error('交接版本包含链接或子模块，拒绝接管');
      await index(dest,branch,paths,async work=>{
        await work(['read-tree',snapshot[branch]]);
        await work(['checkout-index','--all'],{timeout:900_000});
      });
      if(paths.length) {
        if(original===null) await rm(join(dest,'.gitattributes'));
        else await writeFile(join(dest,'.gitattributes'),Buffer.from(original,'base64'));
      }
    }
    if(transport.split) await combineHistory(dir);
    await rm(join(dir,'state','transport.json'));
  }
  return {open,read,publish,stage,materialize,async checkEmpty() {
    if(await run(['ls-remote','--heads','--tags','origin'])) throw Error('请使用全新的空私有仓库，不要初始化 README、许可证或分支');
  }};
}


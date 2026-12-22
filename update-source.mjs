// GitHub Release transport. HTTPS credentials never enter preferences, URLs,
// logs, error responses or the redirected object-storage request.
import {execFile} from 'node:child_process';
import {createHash, verify} from 'node:crypto';
import {PUBLISHER_KEY} from './update-key.mjs';
import {compareVersions,isVersion} from './version.mjs';

export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export const signer=sha256(PUBLISHER_KEY).slice(0,16);
export const archiveName=(version,fresh=false)=>'Alaya-'+(fresh?'':'Update-')+'Windows-'+version+'.zip';
export const signingMessage=(filename,bytes)=>Buffer.from(JSON.stringify(['alaya',1,filename,bytes.length,sha256(bytes)]));
export const releaseVersion=v=>typeof v==='string' && v.length<=70 && !v.includes('+') && isVersion(v);
const maxBytes=128*1024*1024;
const requireValue=(ok,msg)=>{if(!ok) throw Error(msg);};
export function verifyAsset(name,bytes,signature,publicKey=PUBLISHER_KEY) {
  const text=Buffer.from(signature).toString('ascii').trim();
  requireValue(/^[A-Za-z0-9+/]{86}==$/.test(text) &&
    verify(null,signingMessage(name,bytes),publicKey,Buffer.from(text,'base64')),
    '发布者签名校验失败，已拒绝安装');
}
export function credential(repo,cwd) {
  const env={...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'};
  for(const name of Object.keys(env)) if(/^(GIT_TRACE|GCM_TRACE|GIT_CURL_VERBOSE|DEEPSEEK_|GH_TOKEN|GITHUB_TOKEN)/i.test(name)) delete env[name];
  return new Promise((resolve,reject)=>{
    const child=execFile('git',['credential','fill'],{cwd,env,timeout:15000,maxBuffer:128*1024,windowsHide:true},(err,out)=>{
      const token=!err && /^password=(.+)$/m.exec(out)?.[1]?.trim();
      if(token) resolve(token);
      else reject(Error('请在此电脑使用 Git 凭据管理器登录 GitHub HTTPS，确认有权限读取程序私库'));
    });
    child.stdin.on('error',()=>{});
    child.stdin.end('protocol=https\nhost=github.com\npath='+repo+'.git\n\n');
  });
}
async function receive(response,max) {
  const chunks=[];
  let size=0;
  requireValue(Number(response.headers.get('content-length')||0)<=max,'发布文件超过允许大小');
  for await (const bytes of response.body) {
    size+=bytes.length;
    requireValue(size<=max,'发布文件超过允许大小');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}
async function github(url,options,fetcher) {
  let response;
  try {response=await fetcher(url,{redirect:'manual',signal:AbortSignal.timeout(90_000),...options});}
  catch {throw Error('无法连接 GitHub，请检查网络后重试');}
  if([401,403,404].includes(response.status)) throw Error('GitHub 无法访问此发布源，请检查程序仓库、登录权限和 API 限额');
  if(!response.ok && response.status!==302) throw Error('GitHub 返回 HTTP '+response.status+'，操作未完成');
  return response;
}
export async function openSource(repo,cwd,{fetcher=fetch,credentials=credential}={}) {
  requireValue(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/.test(repo) &&
    !/\/\.+$/.test(repo),'GitHub 仓库地址无效');
  const token=await credentials(repo,cwd);
  const origin='https://api.github.com/repos/'+repo;
  const headers={Authorization:'Bearer '+token,'User-Agent':'Alaya',Accept:'application/vnd.github+json'};
  async function json(path,method='GET',payload) {
    const res=await github(origin+path,{headers:{...headers,'Content-Type':'application/json'},method,
      ...(payload?{body:JSON.stringify(payload)}:{})},fetcher);
    requireValue(res.ok,'仓库地址已变化，请重新核对工作站更新源');
    try {return JSON.parse(await receive(res,8*1024*1024));}
    catch {throw Error('GitHub 发布信息格式无效或内容过大');}
  }
  const meta=await json('');
  requireValue(meta?.private===true && meta.visibility==='private' && meta.full_name?.toLowerCase()===repo &&
    Number.isSafeInteger(meta.id),'更新源必须是指定的 GitHub 私有程序仓库');
  const assetId=asset=>{
    requireValue(Number.isSafeInteger(asset?.id) && asset.id>0,'发布附件编号无效');
    return asset.id;
  };
  async function download(asset,max) {
    const path=origin+'/releases/assets/'+assetId(asset);
    let response=await github(path,{headers:{...headers,Accept:'application/octet-stream'}},fetcher);
    if(response.status===302) {
      let url;
      try {url=new URL(response.headers.get('location'));} catch {}
      requireValue(url?.protocol==='https:' && !url.username && !url.password && !url.port &&
        (url.hostname==='github.com'||url.hostname.endsWith('.githubusercontent.com')),
        '更新文件跳转到了不受信任的地址');
      response=await github(url.href,{headers:{Accept:'application/octet-stream'}},fetcher);
    }
    requireValue(response.status===200,'GitHub 未返回完整发布文件');
    let bytes;
    try {bytes=await receive(response,max);} catch {throw Error('更新文件下载中断或超过允许大小');}
    requireValue(bytes.length===asset.size && (!asset.digest || asset.digest==='sha256:'+sha256(bytes)),
      '下载文件大小或摘要不匹配，请重试');
    return bytes;
  }
  return {
    id:String(meta.id),
    async list(channel) {
      const history=[];
      for(let page=1;page<=5;page++) {
        const releases=await json('/releases?per_page=100&page='+page);
        requireValue(Array.isArray(releases),'无效的发布列表');
        for(const r of releases) {
          const version=r.tag_name?.replace(/^v/,'');
          if(r.draft || !releaseVersion(version)) continue;
          const prerelease=!!r.prerelease||version.includes('-');
          if(prerelease && channel!=='preview') continue;
          const name=archiveName(version),assets=Array.isArray(r.assets)?r.assets:[];
          const find=name=>assets.find(a=>a.name===name && a.state==='uploaded');
          const zip=find(name),signature=find(name+'.sig');
          const downloadable=!!(zip?.size>0 && zip.size<=maxBytes && signature?.size>0 && signature.size<=1024);
          history.push({version,title:String(r.name||r.tag_name).slice(0,200),notes:String(r.body||'').slice(0,12000),
            publishedAt:r.published_at,prerelease,downloadable,size:zip?.size||0,zip,signature});
        }
        if(releases.length<100) break;
      }
      return history.sort((a,b)=>compareVersions(b.version,a.version));
    },
    async get(release) {
      requireValue(release.downloadable,'此版本没有可验证的更新包');
      const sig=await download(release.signature,1024);
      const bytes=await download(release.zip,maxBytes);
      verifyAsset(archiveName(release.version),bytes,sig);
      return bytes;
    },
    async publish(version,notes,assets) {
      requireValue(meta.permissions?.push && !meta.archived,'需要程序私库的发布权限');
      requireValue(releaseVersion(version),'发布版本无效');
      const tag='v'+version;
      const matching=await json('/git/ref/tags/'+tag);
      requireValue(matching?.ref==='refs/tags/'+tag,'请先推送对应的版本标签');
      const draft=await json('/releases','POST',{tag_name:tag,name:'Alaya '+tag,
        body:notes,draft:true,prerelease:version.includes('-')});
      requireValue(Number.isSafeInteger(draft.id),'无法识别发布草稿');
      for(const [name,bytes] of assets) {
        const url='https://uploads.github.com/repos/'+repo+'/releases/'+draft.id+'/assets?name='+encodeURIComponent(name);
        const result=await github(url,{method:'POST',headers:{...headers,'Content-Type':'application/octet-stream'},body:bytes},fetcher);
        requireValue(result.status===201,'发布附件上传失败，请检查 GitHub 草稿');
        const entry=JSON.parse(await receive(result,1024*1024));
        requireValue(entry.name===name && entry.size===bytes.length && (!entry.digest || entry.digest==='sha256:'+sha256(bytes)),
          '上传附件校验失败，已保留草稿');
      }
      await json('/releases/'+draft.id,'PATCH',{draft:false});
      return tag;
    }
  };
}

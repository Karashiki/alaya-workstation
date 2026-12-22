// GitHub Release transport. HTTPS credentials never enter preferences, URLs,
// logs, error responses or the redirected object-storage request.
import {execFile} from 'node:child_process';
import {createHash, verify} from 'node:crypto';
import {PUBLISHER_KEY} from './update-key.mjs';
import {compareVersions,isVersion} from './version.mjs';

export const OFFICIAL_REPO='karashiki/alaya-workstation';
export const OFFICIAL_REPO_ID='1506545119';
const website='https://github.com/'+OFFICIAL_REPO;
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
      else reject(Error('请在此电脑使用 Git 凭据管理器登录 GitHub HTTPS，确认有权限访问程序仓库'));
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
  if([401,403,404,429].includes(response.status)) throw Object.assign(
    Error('GitHub 无法访问此发布源，请检查程序仓库、登录权限和 API 限额'),{status:response.status});
  if(!response.ok && response.status!==302) throw Error('GitHub 返回 HTTP '+response.status+'，操作未完成');
  return response;
}
function tagVersions(names,channel) {
  const versions=names.filter(name=>typeof name==='string').map(name=>name.replace(/^v/,''))
    .filter(v=>releaseVersion(v) && (channel==='preview'||!v.includes('-')));
  return [...new Set(versions)].sort((a,b)=>compareVersions(b,a));
}
// Only the pinned public repository may use the anonymous web endpoints when
// GitHub's REST quota runs out. Never fetch a URL supplied by feed content.
async function publicText(path,fetcher) {
  const response=await github(website+path,{},fetcher);
  requireValue(response.ok,'GitHub 公开发布源地址已变化');
  return (await receive(response,4*1024*1024)).toString('utf8');
}
async function publicTags(channel,fetcher) {
  const refs=await publicText('.git/info/refs?service=git-upload-pack',fetcher);
  return tagVersions(Array.from(refs.matchAll(/[0-9a-f]{40} refs\/tags\/([^\0\r\n ]+)/g),m=>m[1]),channel);
}
function feedText(text='') {
  return text.replaceAll('&lt;','<').replaceAll('&gt;','>').replace(/<\/(?:li|p|div)>/gi,'\n')
    .replace(/<[^>]*>/g,'').replaceAll('&quot;','"').replaceAll('&amp;','&').trim();
}
async function publicReleases(channel,fetcher) {
  const feed=await publicText('/releases.atom',fetcher);
  const entries=Array.from(feed.matchAll(/<entry>([\s\S]*?)<\/entry>/g),m=>m[1]);
  requireValue(entries.length && entries.every(entry=>entry.includes('<id>tag:github.com,2008:Repository/'+OFFICIAL_REPO_ID+'/')),
    '无法确认 GitHub 发布订阅的仓库身份');
  let stable;
  if(channel!=='preview') {
    const latest=await github(website+'/releases/latest',{},fetcher);
    const link=latest.headers.get('location')||'',prefix=website+'/releases/tag/';
    stable=link.slice(prefix.length).replace(/^v/,'');
    requireValue(latest.status===302 && link.toLowerCase().startsWith(prefix) && releaseVersion(stable) && !stable.includes('-'),
      '无法确认 GitHub 最新稳定版');
  }
  const history=[];
  for(const entry of entries) {
    const tag=/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/.exec(entry)?.[1];
    const version=tag?.replace(/^v/,'');
    if(!releaseVersion(version) || (stable && (version.includes('-')||compareVersions(version,stable)>0))) continue;
    const title=feedText(/<title[^>]*>([\s\S]*?)<\/title>/.exec(entry)?.[1])||tag;
    const notes=feedText(/<content[^>]*>([\s\S]*?)<\/content>/.exec(entry)?.[1]);
    history.push({version,title:title.slice(0,200),notes:notes.slice(0,12000),
      publishedAt:/<updated>([^<]+)<\/updated>/.exec(entry)?.[1],prerelease:version.includes('-'),
      downloadable:null,size:0,zip:{webTag:tag},signature:{webTag:tag}});
  }
  if(stable) requireValue(history.some(r=>r.version===stable),'GitHub 发布订阅尚未同步最新稳定版，请稍后重试');
  history.sort((a,b)=>compareVersions(b.version,a.version));
  // Atom does not expose GitHub's prerelease flag. In stable mode only
  // /releases/latest is confirmed stable. Leave older assets unclassified.
  for(const item of history) {
    const tag=item.zip.webTag;
    const html=(await publicText('/releases/expanded_assets/'+tag,fetcher)).toLowerCase();
    const href=('href="/'+OFFICIAL_REPO+'/releases/download/'+tag+'/'+archiveName(item.version)).toLowerCase();
    item.downloadable=['"','.sig"'].every(suffix=>html.includes(href+suffix));
    if(stable || item.downloadable) break;
  }
  return history;
}
export async function openSource(repo,cwd,{fetcher=fetch,credentials=credential,auth='read'}={}) {
  requireValue(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/.test(repo) &&
    !/\/\.+$/.test(repo),'GitHub 仓库地址无效');
  const origin='https://api.github.com/repos/'+repo;
  const headers={'User-Agent':'Alaya',Accept:'application/vnd.github+json'};
  const publish=auth==='publish',official=repo===OFFICIAL_REPO;
  const limited=err=>official && !publish && [403,429].includes(err.status);
  const authenticate=async()=>{headers.Authorization='Bearer '+await credentials(repo,cwd);};
  if(publish) await authenticate();
  async function json(path,method='GET',payload) {
    const res=await github(origin+path,{headers:{...headers,'Content-Type':'application/json'},method,
      ...(payload?{body:JSON.stringify(payload)}:{})},fetcher);
    requireValue(res.ok,'仓库地址已变化，请重新核对工作站更新源');
    try {return JSON.parse(await receive(res,8*1024*1024));}
    catch {throw Error('GitHub 发布信息格式无效或内容过大');}
  }
  let meta,webOnly=false;
  try {meta=await json('');}
  catch(err) {
    if(limited(err)) {
      webOnly=true;
      meta={full_name:repo,id:Number(OFFICIAL_REPO_ID),private:false,visibility:'public'};
    } else if(!official && !publish && err.status===404) {
      await authenticate();
      meta=await json('');
    } else throw err;
  }
  const isPublic=meta?.private===false && meta.visibility==='public';
  const isPrivate=meta?.private===true && meta.visibility==='private' && headers.Authorization;
  requireValue((isPublic||isPrivate) && meta.full_name?.toLowerCase()===repo && Number.isSafeInteger(meta.id) && meta.id>0 &&
    (!official || (isPublic && String(meta.id)===OFFICIAL_REPO_ID)),'更新源仓库身份或可见性不匹配');
  async function pages(path) {
    const items=[];
    for(let page=1;page<=5;page++) {
      const batch=await json(path+'?per_page=100&page='+page);
      requireValue(Array.isArray(batch),'无效的 GitHub 版本列表');
      items.push(...batch);
      if(batch.length<100) break;
    }
    return items;
  }
  const assetId=asset=>{
    requireValue(Number.isSafeInteger(asset?.id) && asset.id>0,'发布附件编号无效');
    return asset.id;
  };
  async function download(asset,max,tag,name) {
    const accept={Accept:'application/octet-stream'};
    let response;
    if(!asset?.webTag) {
      try {response=await github(origin+'/releases/assets/'+assetId(asset),{headers:{...headers,...accept}},fetcher);}
      catch(err) {if(!limited(err)) throw err;}
    }
    if(!response) {
      requireValue(official && !publish && releaseVersion(tag?.replace(/^v/,'')),'无效的公开发布地址');
      response=await github(website+'/releases/download/'+tag+'/'+name,{headers:accept},fetcher);
    }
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
    requireValue((asset.webTag || bytes.length===asset.size) && (!asset.digest || asset.digest==='sha256:'+sha256(bytes)),
      '下载文件大小或摘要不匹配，请重试');
    return bytes;
  }
  return {
    id:String(meta.id),visibility:meta.visibility,
    async tags(channel) {
      if(webOnly) return publicTags(channel,fetcher);
      try {return tagVersions((await pages('/tags')).map(t=>t?.name),channel);}
      catch(err) {if(limited(err)) return publicTags(channel,fetcher);throw err;}
    },
    async list(channel) {
      if(webOnly) return publicReleases(channel,fetcher);
      let releases;
      try {releases=await pages('/releases');}
      catch(err) {
        if(!limited(err)) throw err;
        webOnly=true;
        return publicReleases(channel,fetcher);
      }
      const history=[];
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
          publishedAt:r.published_at,prerelease,downloadable,size:zip?.size||0,
          zip:zip&&{...zip,tag:r.tag_name},signature});
      }
      return history.sort((a,b)=>compareVersions(b.version,a.version));
    },
    async get(release) {
      requireValue(release.downloadable,'此版本没有可验证的更新包');
      requireValue(releaseVersion(release.version),'更新版本无效');
      const name=archiveName(release.version),tag=release.zip.webTag||release.zip.tag;
      const sig=await download(release.signature,1024,tag,name+'.sig');
      const bytes=await download(release.zip,maxBytes,tag,name);
      verifyAsset(archiveName(release.version),bytes,sig);
      return bytes;
    },
    async publish(version,notes,assets) {
      requireValue(publish && meta.permissions?.push && !meta.archived,'需要程序仓库的发布权限');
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

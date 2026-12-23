import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStore } from './store.mjs';
import { createStudio, InputError } from './studio.mjs';
import { createProjectSync } from './project-sync.mjs';
import { createUpdates } from './updates.mjs';
import { VERSION } from './version.mjs';
import { repositoryName } from './sync-git.mjs';
import { runAgent, agentAvailability } from './agents.mjs';
import { modelCatalog } from './models.mjs';
import { streamZip } from './zip.mjs';
import { loadRuntimeConfig, runWorkstation } from './lifecycle.mjs';
import * as desktop from './folders.mjs';
import { measureMeeting, usageCsv, childUsageCsv } from './meeting-usage.mjs';
import { analyzeUsage, usageMarkdown } from './usage-report.mjs';

const root = fileURLToPath(new URL('.',import.meta.url));
const publicFiles = new Set(['/index.html','/brand.svg','/style.css','/app.js','/attachments.js','/people.js','/people.css','/conversations.js','/conversations.css','/usage.js','/usage.css','/library.js','/library.css','/albums.js','/image-tags.js','/image-tags.css','/room-thread.js','/room-thread.css','/room-lists.js','/room-lists.css']);
publicFiles.add('/task-tree.js');
publicFiles.add('/sync.js');
publicFiles.add('/sync.css');
publicFiles.add('/updates.js');
publicFiles.add('/updates.css');
publicFiles.add('/alaya.ico');
publicFiles.add('/alaya.png');
const mime = {'.html':'text/html; charset=utf-8','.htm':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.ico':'image/x-icon','.png':'image/png','.jpeg':'image/jpeg','.jpg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.avif':'image/avif','.bmp':'image/bmp','.mp4':'video/mp4','.webm':'video/webm','.mp3':'audio/mpeg','.wav':'audio/wav','.ogg':'audio/ogg','.pdf':'application/pdf','.woff2':'font/woff2','.woff':'font/woff'};
const snapshotPolicy="sandbox; default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const workspacePolicy="sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
function workspaceType(name,kind) {
  if (kind==='text' || kind==='html') return 'text/plain; charset=utf-8';
  if (['image','audio','video'].includes(kind)) {
    const ext=extname(name).toLowerCase();
    if (ext==='.mov') return 'video/quicktime';
    if (ext==='.m4a') return 'audio/mp4';
    if (mime[ext]) return mime[ext];
  }
  return 'application/octet-stream';
}
const appPolicy="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const json = (res,status,data) => {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(data));
};
async function getBody(req) {
  if(req.headers['content-type']?.split(';')[0].toLowerCase()!=='application/json') throw new InputError('请使用 JSON 请求',415);
  const parts=[]; let length=0;
  for await (const part of req) {
    length+=part.length;
    if(length>17*1024*1024) throw new InputError('请求内容过大',413);
    parts.push(part);
  }
  try {
    const data=JSON.parse(Buffer.concat(parts).toString());
    if(data && typeof data.action==='string') return data;
  } catch {}
  throw new InputError('请求格式无效');
}
function disposition(type,name) {
  return type + "; filename*=UTF-8''" + encodeURIComponent(basename(name)).replace(/'/g,'%27');
}
async function sendFile(req,res,file,name,contentType,download=false) {
  const handle=typeof file==='string' ? null : file;
  const {size}=handle ? await handle.stat() : statSync(file);
  let start=0,end=size-1,code=200;
  const range=req.headers.range;
  if(range) {
    const m=/^bytes=(\d*)-(\d*)$/.exec(range);
    if(m && (m[1] || m[2])) {
      if(!m[1]) start=Math.max(size-Number(m[2]),0);
      else { start=Number(m[1]); if(m[2]) end=Math.min(Number(m[2]),end); }
    }
    if(!m || (!m[1] && !m[2]) || start>end || !Number.isSafeInteger(start)) {
      res.writeHead(416,{'Content-Range':'bytes */'+size}); res.end(); return;
    }
    code=206; res.setHeader('Content-Range',`bytes ${start}-${end}/${size}`);
  }
  res.writeHead(code,{'Content-Type':contentType,'Content-Disposition':disposition(download?'attachment':'inline',name),'Accept-Ranges':'bytes','Content-Length':Math.max(0,end-start+1)});
  if(!size || req.method==='HEAD') return res.end();
  await pipeline(handle ? handle.createReadStream({start,end,autoClose:false}) : createReadStream(file,{start,end}),res);
}
export function createUsageReader(store,measure=measureMeeting) {
  const pending=new Map();
  return async id=>{
    const room=store.get('meetings',id);
    if(!room || room.mode!=='collaboration') throw new InputError('找不到协作会议',404);
    if(!['review','completed'].includes(room.status)) throw new InputError('本次会议尚未交付，请在交付后生成用量报告。',409);
    const key=[id,room.revision,room.status].join('/');
    if(pending.has(key)) return pending.get(key);
    // Snapshot only this room. Neither the client nor a file download can supply
    // log paths, workspace names, employee IDs or a time range.
    const project=store.get('projects',room.projectId);
    const workers=store.rows('workers').filter(w=>w.projectId===room.projectId);
    const runs=store.rows('runs').filter(r=>r.roomId===id && r.projectId===room.projectId);
    if(!project) throw new InputError('找不到会议所属项目',404);
    const job=(async()=>{
      let raw;
      try { raw=await measure({room,project,workers,runs}); }
      catch { throw new InputError('用量记录暂时无法读取，请检查本地会话日志后重试。',500); }
      const latest=store.get('meetings',id);
      if(!latest || latest.status!==room.status || latest.revision!==room.revision || raw.inProgress) {
        throw new InputError('会议状态已更新，请在交付后重新生成报告。',409);
      }
      const report=analyzeUsage(raw);
      return {report,markdown:usageMarkdown(report),csv:usageCsv(raw),
        ...(report.children.length?{childCsv:childUsageCsv(raw)}:{})};
    })();
    pending.set(key,job);
    try {return await job;} finally {pending.delete(key);}
  };
}

// Only tokens issued by this server can omit data. An old or unknown client
// gets a complete desktop snapshot without needing another round trip.
function desktopCollections(store) {
  const names=['artifacts','messages','meetings','imageNotes'];
  const issued=new Map();
  let latest;
  return (token,catalogHash)=>{
    const versions=[...names.map(name=>store.collectionRevision(name)),catalogHash];
    if(!latest || versions.some((v,i)=>latest.versions[i]!==v)) {
      latest={token:randomUUID(),versions};
      issued.set(latest.token,versions);
      if(issued.size>128) issued.delete(issued.keys().next().value);
    }
    const previous=issued.get(token);
    const reused=previous ? names.filter((name,i)=>previous[i]===versions[i]) : [];
    return {token:latest.token,reused,reuseCatalog:previous?.at(-1)===catalogHash};
  };
}

export function createServer({dataDir=process.env.ALAYA_DATA_DIR || process.env.SWORLD_DATA_DIR || join(root,'.studio'),agent=runAgent,availability=agentAvailability,
  pickFolder=desktop.pickFolder,openFolder=desktop.openFolder,syncOptions,updateOptions,onUpdateStop}={}) {
  const store=createStore(resolve(dataDir));
  let sync, studio;
  try {
    sync=createProjectSync(store,resolve(dataDir),syncOptions);
    studio=createStudio(store,{runAgent:agent,availability,syncGate:sync.gate});
    sync.start(studio);
  } catch(error) {store.close(); throw error;}
  const readUsage=createUsageReader(store);
  const collections=desktopCollections(store);
  const instance=randomUUID();
  let picker,downloads=0;
  const updates=createUpdates({root,dataDir,instance,studio,store,sync,port:()=>server.address()?.port,
    stop:onUpdateStop,canClose:()=>!picker && !downloads,...updateOptions});
  const server=http.createServer(async(req,res)=>{
    try {
      const host=req.headers.host || '';
      const port=server.address()?.port;
      if(!['127.0.0.1','localhost'].some(h=>host===h+':'+port || (port===80&&host===h))) throw new InputError('仅允许本机访问',403);
      const url=new URL(req.url,'http://'+host);
      res.setHeader('Cache-Control','no-store');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Content-Security-Policy',appPolicy);
      if(req.method==='GET' && url.pathname==='/api/health') return json(res,200,{version:VERSION,pid:process.pid});
      if(req.method==='POST' && url.pathname==='/api/action') {
        if(req.headers.origin && req.headers.origin!=='http://'+host) throw new InputError('不允许跨站操作',403);
        const data=await getBody(req);
        if(updates.pending) throw new InputError('工作站准备重启，请稍候',409);
        if(data.action.startsWith('update.')) return json(res,200,await updates.action(data));
        if(['sync.bind','sync.join'].includes(data.action)) {
          if(await updates.usesRepo(repositoryName(data.repo))) throw new InputError('工作站程序仓库不能用于项目交接',409);
          if(updates.pending) throw new InputError('工作站准备重启，请稍候',409);
        }
        if(data.action.startsWith('sync.')) return json(res,200,await sync.action(data));
        if(data.action==='folder.pick') {
          if(picker) throw new InputError('请先完成当前的目录选择',409);
          const controller=picker=new AbortController();
          res.once('close',()=>controller.abort());
          try { return json(res,200,{path:await pickFolder({signal:controller.signal})}); }
          finally { picker=null; }
        }
        if(data.action==='folder.open') {
          // Resolve IDs from the local store. Never accept an executable or path from a request.
          if(typeof data.projectId!=='string' || (data.workerId!==undefined && typeof data.workerId!=='string') ||
            data.path!==undefined) throw new InputError('请指定要打开的项目或员工');
          try {
            const directory=data.workerId===undefined ? store.projectDir(data.projectId)
              : store.workerDir(data.projectId,data.workerId);
            await openFolder(directory);
          } catch(error) { throw new InputError(error.message); }
          return json(res,200,{ok:true});
        }
        // A probe uses unsaved form inputs, outside the synchronous write transaction.
        if(data.action==='deepseek.test') return json(res,200,await studio.testConnection(data));
        const key=data.requestId || req.headers['idempotency-key'];
        if(key && (typeof key!=='string' || !/^[A-Za-z0-9_-]{1,100}$/.test(key))) throw new InputError('请求标识无效');
        // Resolve ambiguous input without holding a write transaction across a CLI call.
        const plan=data.action==='chat.send' && !(key && store.get('requests',key)) ? await studio.classify(data) : undefined;
        if(!key) return json(res,200,studio.action(data,plan));
        const hash=createHash('sha256').update(JSON.stringify(data)).digest('hex');
        const result=store.tx(()=>{
          const receipt=store.get('requests',key);
          if(receipt) {
            if(receipt.hash!==hash) throw new InputError('同一请求标识对应了不同操作',409);
            return receipt.result;
          }
          const result=studio.action(data,plan);
          store.add('requests',{id:key,hash,result});
          return result;
        });
        return json(res,200,result);
      }
      if(!['GET','HEAD'].includes(req.method)) throw new InputError('请求方式无效',405);
      if(url.pathname==='/api/updates') return json(res,200,await updates.state());
      if(/\.zip$|^\/api\/(artifacts|preview)\//.test(url.pathname) || url.pathname.endsWith('/workspace/file')) {
        if(updates.pending) throw new InputError('工作站准备重启，请稍候',409);
        downloads++;
        res.once('close',()=>{downloads--;});
      }
      if(url.pathname==='/api/sync') return json(res,200,sync.state());
      if(url.pathname==='/api/state') {
        const drivers=availability();
        const catalog=modelCatalog();
        const catalogHash=createHash('sha256').update(JSON.stringify([catalog,drivers])).digest('base64url');
        // An already-open tab can keep polling across the first Alaya restart.
        const legacy=!req.headers['x-alaya-view'] && req.headers['x-sworld-view']==='desktop';
        const desktopView=legacy || req.headers['x-alaya-view']==='desktop';
        const token=req.headers[legacy?'x-sworld-collections':'x-alaya-collections'];
        const view=desktopView ? collections(token,catalogHash) : null;
        const version=desktopView ? store.collectionRevision() : store.revision();
        // Desktop payloads can omit different fields for the same logical state.
        const tag=(desktopView?'W/"desktop-':'"')+[instance,version,catalogHash].join('-')+'"';
        res.setHeader('Vary','X-Alaya-View, X-Alaya-Collections, X-Sworld-View, X-Sworld-Collections');
        if(view) res.setHeader(legacy?'X-Sworld-Collections':'X-Alaya-Collections',view.token);
        res.setHeader('ETag',tag);
        if(req.headers['if-none-match']===tag && (!view || token===view.token)) {res.writeHead(304);return res.end();}
        const state=studio.state(catalog,{desktop:desktopView,reused:view?.reused,ready:drivers});
        if(view?.reuseCatalog && !legacy) {
          state.reuseCatalog=true;
          delete state.providers;
          delete state.modelCatalog;
        }
        return json(res,200,state);
      }
      const path=url.pathname==='/'?'/index.html':url.pathname==='/favicon.ico'?'/alaya.ico':url.pathname;
      const usage=/^\/api\/meetings\/([\w-]+)\/usage$/.exec(path);
      if(usage) return json(res,200,await readUsage(usage[1]));
      if(publicFiles.has(path)) return await sendFile(req,res,join(root,'public',path.slice(1)),path,mime[extname(path)]);
      const asset=/^\/api\/artifacts\/([\w-]+)$/.exec(path);
      const preview=/^\/api\/preview\/([\w-]+)\/(.+)$/.exec(path);
      if(asset || preview) {
        const id=(asset||preview)[1],a=store.get('artifacts',id);
        if(!a) throw new InputError('找不到这份交付',404);
        const download=url.searchParams.get('download')==='1';
        if(asset && a.kind==='html' && !download) {
          res.writeHead(302,{Location:'/api/preview/'+id+'/'+a.name.split('/').map(encodeURIComponent).join('/')}); return res.end();
        }
        const name=preview?decodeURIComponent(preview[2]):a.name;
        let file;
        try { file=preview ? store.preview(id,name) : store.file(id); }
        catch {throw new InputError('当前快照中没有这份文件',404);}
        res.setHeader('Content-Security-Policy',snapshotPolicy);
        const type=mime[extname(name).toLowerCase()] || (a.kind==='text' && !preview?'text/plain; charset=utf-8':'application/octet-stream');
        return await sendFile(req,res,file,name,type,download || type==='application/octet-stream');
      }
      const browser=/^\/api\/projects\/([\w-]+)\/workspace(?:\/(file|images))?$/.exec(path);
      if(browser) {
        const [,projectId,view]=browser;
        const name=url.searchParams.get('path') || '';
        try {
          if(view==='images') {
            const controller=new AbortController();
            res.once('close',()=>controller.abort());
            const images=await store.workspaceImages(projectId,{allHashes:url.searchParams.get('hash')==='1',signal:controller.signal});
            return json(res,200,{images});
          }
          if(!view) return json(res,200,store.workspaceFolder(projectId,name));
          const {file,kind}=await store.openWorkspaceFile(projectId,name);
          try {
            res.setHeader('Content-Security-Policy',workspacePolicy);
            res.setHeader('Cross-Origin-Resource-Policy','same-origin');
            const type=workspaceType(name,kind);
            return await sendFile(req,res,file,name,type,url.searchParams.get('download')==='1' || type==='application/octet-stream');
          } finally {
            await file.close();
          }
        } catch {
          // Do not expose local paths or filesystem errors to browser clients.
          throw new InputError('工作区文件或目录不可用',404);
        }
      }
      const progress=/^\/api\/projects\/([\w-]+)\/progress\/([\w-]+)\.zip$/.exec(path);
      if(progress) {
        const run=store.get('runs',progress[2]);
        if(!run || run.projectId!==progress[1]) throw new InputError('找不到该项目的执行记录',404);
        const files=store.progressFiles(run);
        if(!files.length) throw new InputError('这次超时没有可下载的阶段文件',404);
        res.setHeader('Content-Disposition',disposition('attachment','阶段成果-'+run.id+'.zip'));
        res.setHeader('Content-Type','application/zip');
        if(req.method==='HEAD') return res.end();
        return await streamZip(res,files);
      }
      const workspace=/^\/api\/projects\/([\w-]+)\/workspace\.zip$/.exec(path);
      if(workspace) return await studio.downloadWorkspace(workspace[1],(project,files)=>{
        res.setHeader('Content-Disposition',disposition('attachment',project.name+'-Workspace.zip'));
        res.setHeader('Content-Type','application/zip');
        if(req.method==='HEAD') return res.end();
        return streamZip(res,files,{workspaceRoot:store.sharedWorkspace(project.id)});
      });
      const archive=/^\/api\/projects\/([\w-]+)\/export\.zip$/.exec(path);
      if(archive) {
        const p=store.get('projects',archive[1]);
        if(!p) throw new InputError('找不到项目',404);
        const taskId=url.searchParams.get('taskId'), files=new Map();
        const numbers=new Map(store.rows('workers').filter(w=>w.projectId===p.id).map(w=>[w.id,w.employeeNo]));
        for(const a of store.rows('artifacts').filter(a=>a.projectId===p.id && (!taskId || a.taskId===taskId))) {
          const key=(a.shared?'Shared/Workspace':numbers.get(a.workerId))+'/'+a.name;
          if(a.deleted) files.delete(key);
          else files.set(key,{name:key,path:store.file(a.id)});
        }
        if(!files.size) throw new InputError('还没有可打包的文件',404);
        res.setHeader('Content-Disposition',disposition('attachment',p.name+'.zip'));
        return await streamZip(res,[...files.values()]);
      }
      throw new InputError('页面不存在',404);
    } catch(err) {
      if(res.headersSent || res.destroyed) { if(!res.destroyed) res.destroy(); return; }
      json(res,err.status || 500,{error:String(err.message || '操作失败'),
        ...(err.code==='INCOMPATIBLE_VERSION'?{code:err.code}:{})});
    }
  });
  const close=async()=>{
    updates.close();
    picker?.abort();
    const stopping=sync.close();
    studio.shutdown();
    await stopping;
    await new Promise(resolve=>server.close(resolve));
    while(!studio.idle()) await new Promise(r=>setTimeout(r,25));
    store.close();
  };
  server.once('listening',updates.start);
  return {server,close,store,studio,sync,updates};
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const {dataDir,port}=loadRuntimeConfig(root);
  try {
    await runWorkstation({dir:resolve(dataDir), port,
      stopOnly:process.argv.includes('--stop'), launcher:process.argv.includes('--launcher'), open:createServer});
  } catch (error) {console.error('工作站：'+error.message);process.exitCode=1;}
}

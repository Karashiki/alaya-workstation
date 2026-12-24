import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {toolWriteName} from './store.mjs';
import {cliEnvironment,stopProcessTree} from './provider-cli.mjs';

function validCommand(command) {
  const {id,program,args}=command || {};
  const safe=v=>typeof v==='string' && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(v);
  return safe(id) && /^[a-z][a-z0-9-]{0,47}$/.test(id) && safe(program) && isAbsolute(program) &&
    (process.platform!=='win32' || /^[a-z]:[\\/].*\.exe$/i.test(program)) &&
    Array.isArray(args) && args.every(safe);
}

export async function executeToolCommand({program,args},cwd,signal) {
  signal.throwIfAborted();
  const child=spawn(program,args,{cwd,env:cliEnvironment(),shell:false,windowsHide:true,
    detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='',failure='';
  const cancel=message=>{
    if(failure) return;
    failure=message;
    stopProcessTree(child);
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const abort=()=>cancel('工具命令已取消');
  const timer=setTimeout(()=>cancel('工具命令超过 5 分钟'),300000);
  signal.addEventListener('abort',abort,{once:true});
  try {
    return await new Promise((resolve,reject)=>{
      for(const stream of [child.stdout,child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('error',()=>cancel('无法读取命令输出'));
        stream.on('data',chunk=>{
          if(stdout.length+stderr.length+chunk.length>512*1024) return cancel('工具命令输出过多');
          if(stream===child.stdout) stdout+=chunk;
          else stderr+=chunk;
        });
      }
      child.on('error',()=>{failure='无法启动命令，请检查程序路径和权限';});
      child.once('close',code=>{
        if(failure || code===null) reject(new Error(failure || '工具命令异常终止'));
        else resolve({code,stdout,stderr});
      });
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort',abort);
  }
}

const basicInstructions='用户要求制作可复用的项目工具时，在当前工作目录 ProjectTools/ 下新建独立 UTF-8 HTML 文件（英文小写字母开头，文件名仅小写字母、数字、连字符，主名最多48字符，最大2 MiB）。首行写 <!-- alaya-tool {"name":"工具名","icon":"⚙","description":"功能说明","workspace":false} -->，随后写完整页面，内联 CSS 和 JS，禁止外链、联网、调用模型或工作站接口。页面在隔离面板内运行，支持本地文件选择和 Blob 下载。确需读取共享工程才设 workspace 为 true，用户授权后 await alaya.list("相对目录") 返回 {name,directory,size?} 数组，根目录传空串，await alaya.read("相对文件路径") 返回 ArrayBuffer（单文件最多32 MiB），路径用 /。需要写入或运行命令时，首行 JSON 加入可选字段 "writes":["输出/结果.txt"],"commands":[{"id":"check","program":"可执行程序的绝对路径","args":["固定参数"]}]。授权后 await alaya.write("输出/结果.txt",文本或ArrayBuffer) 创建或覆盖指定共享工程文件，最多32 MiB，自动建目录。await alaya.run("check") 在共享工程根目录执行声明的固定命令，返回 {code,stdout,stderr}，检查退出码并展示结果。按顺序 await 每步，捕获异常。最小化权限，禁止后台进程、动态拼命令和传递密钥。仅用户明确需要时声明命令或写入；列明影响与依赖。检查首行 JSON 和功能，告知用户在项目工具面板点击图标。更新沿用原文件，勿覆盖别的工具。';

export const toolInstructions=basicInstructions+
  '首行最多 2048 字节。Unity 一键构建并下载时首行 JSON 加 "unityBuild":true,"downloadZip":true，无需 commands、writes 或 workspace。页面加载即执行 async 流程，示例：try { const r=await alaya.buildUnityWindows({onProgress:s=>document.body.textContent=s.message}); await alaya.downloadZip(r.output); document.body.textContent=r.executable+" 已发送"; } catch(e){document.body.textContent=e.message}。构建默认等到成功返回 {taskId,status,ok,output,executable,sourceHash,summary,exitCode}，失败抛错。也可传 {wait:false} 立即取得 taskId，用 await alaya.getBuildStatus(taskId) 查询本次打开的最近构建，status 为 running/succeeded/failed，含 message、elapsedMs，失败含 error。downloadZip 接受共享工程内可浏览的非空相对目录，流式压缩交给浏览器，等待传输结束。请提示运行时保持面板打开。';

class DeclarationError extends Error {}
export function toolError(err) {
  if(err instanceof DeclarationError || /^工具(不存在|文件不可用或超过 2 MiB|文件已变更)$/.test(err.message)) return err.message;
  return '无法读取工具文件，请检查文件权限或链接';
}

function metadata(source) {
  const line=source.split(/\r?\n/,1)[0];
  const match=/^<!-- alaya-tool (\{.*\}) -->\s*$/.exec(line);
  const bytes=Buffer.byteLength(line);
  if(bytes>2048) throw new DeclarationError('首行超过 2048 字节，请缩短声明');
  if(!match) throw new DeclarationError('首行应为 <!-- alaya-tool {…} -->');
  let data;
  try { data=JSON.parse(match[1]); }
  catch(err) {
    const pos=/position (\d+)/.exec(err.message);
    throw new DeclarationError('首行 JSON 格式错误'+(pos?'，约在第 '+(line.indexOf('{')+Number(pos[1])+1)+' 列':''));
  }
  const {name,icon,description,workspace=false,writes=[],commands=[],unityBuild=false,downloadZip=false}=data;
  for(const [field,max] of Object.entries({name:40,icon:12,description:180})) {
    if(typeof data[field]!=='string' || !data[field].trim() || data[field].length>max)
      throw new DeclarationError(field+' 应为非空字符串，最长 '+max+' 个字符');
  }
  for(const [field,v] of Object.entries({workspace,unityBuild,downloadZip})) {
    if(typeof v!=='boolean') throw new DeclarationError(field+' 必须为 true 或 false');
  }
  if(!Array.isArray(writes) || !Array.isArray(commands)) throw new DeclarationError('writes 和 commands 必须是数组');
  writes.forEach((v,i)=>{if(!toolWriteName(v)) throw new DeclarationError('writes['+i+'] 不是允许写入的工程相对路径');});
  commands.forEach((v,i)=>{
    if(!validCommand(v)) throw new DeclarationError('commands['+i+'] 请检查小写 id、program 绝对路径（Windows 需 .exe）及 args 字符串数组');
  });
  if(new Set(commands.map(c=>c.id)).size!==commands.length) throw new DeclarationError('commands 中的 id 重复');
  return {name,icon,description,workspace,unityBuild,downloadZip,writes,commands:commands.map(({id,program,args})=>({id,program,args}))};
}

export async function discoverTools(store,id) {
  const tools=[],errors=[];
  const owners=['shared',...store.rows('workers').filter(w=>w.projectId===id).map(w=>w.id)];
  for(const owner of owners) {
    const origin=owner==='shared'?'共享工程':store.get('workers',owner).name;
    let names;
    try { names=store.toolNames(id,owner); }
    catch { errors.push(origin+' 的工具目录不可用'); continue; }
    if(names.length>64) errors.push(origin+' 仅显示前 64 个工具文件');
    for(const file of names.slice(0,64)) {
      try {
        const saved=store.toolPermissions.get(id,owner,file);
        if(saved) {
          const tool=await loadTool(store,id,owner,file);
          tools.push({owner,origin,file,...tool.info,saved:true,authorized:saved===tool.fingerprint});
        } else {
          const source=await store.readProjectTool(id,owner,file,true);
          tools.push({owner,origin,file,...metadata(source)});
        }
      } catch(err) { errors.push(origin+' / '+file+' 无法加载 · '+toolError(err)); }
    }
  }
  return {tools,errors};
}

// Only the isolated frame gets the sending port. A later navigation cannot inherit it.
function installAPI() {
  const channel=new MessageChannel(),pending=new Map();
  let seq=0;
  channel.port1.onmessage=({data})=>{
    const request=pending.get(data.id);
    if(!request) return;
    pending.delete(data.id);
    if(data.error) request.reject(new Error(data.error));
    else request.resolve(data.value);
  };
  function call(method,path,content) {
    return new Promise((resolve,reject)=>{
      const id=++seq;
      pending.set(id,{resolve,reject});
      channel.port1.postMessage({id,method,path,content});
    });
  }
  window.alaya={list:(path='')=>call('list',path),read:path=>call('read',path),
    write:(path,content)=>call('write',path,content),run:id=>call('run',id),
    getBuildStatus:id=>call('status',id),downloadZip:path=>call('zip',path),
    async buildUnityWindows({wait=true,onProgress}={}) {
      let state=await call('build','');
      if(!wait) return state;
      while(state.status==='running') {
        onProgress?.(state);
        await new Promise(resolve=>setTimeout(resolve,750));
        state=await call('status',state.taskId);
      }
      onProgress?.(state);
      if(!state.ok) throw new Error(state.error);
      return state;
    }};
  parent.postMessage('alaya-tool-ready','*',[channel.port2]);
}

export async function loadTool(store,id,owner,file) {
  const source=await store.readProjectTool(id,owner,file);
  const info=metadata(source);
  const version=createHash('sha256').update(source).digest('hex');
  // Never execute the display metadata. Only the body and effective privileges
  // determine whether a previous approval can be reused.
  const body=source.slice(source.split('\n',1)[0].length).replace(/^\n/,'');
  const fingerprint=createHash('sha256').update(JSON.stringify([
    body,info.workspace,[...new Set(info.writes)].sort(),
    [...info.commands].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0),
    ...(info.unityBuild || info.downloadZip?[info.unityBuild,info.downloadZip]:[])
  ])).digest('hex');
  const sdk=info.unityBuild || info.downloadZip || info.workspace || info.commands.length || info.writes.length?'<script>('+installAPI.toString()+')()</script>':'';
  return {info,version,fingerprint,html:'<!doctype html><meta charset="utf-8">'+sdk+body};
}

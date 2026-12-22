import childProcess from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,rename,writeFile} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const installErrors={
  INVALID_VERSION:'Unity 工程版本格式无效，请检查 ProjectSettings/ProjectVersion.txt。',
  EDITOR_NOT_FOUND:'未找到工程指定版本的 Unity 编辑器。请通过 Unity Hub 安装该版本，或在工作站环境中设置 ALAYA_UNITY_EDITOR。',
  EDITOR_UNTRUSTED:'无法验证本机 Unity 编辑器的安装位置或数字签名，请检查 Unity Hub 安装和 Windows 签名验证。',
  EDITOR_VERSION_MISMATCH:'Unity 编辑器与工程指定的精确版本不符，请核对 Unity Hub 和 ALAYA_UNITY_EDITOR。'
};
export class UnityEditorError extends Error {
  constructor(code) {
    super(installErrors[code]);
    this.code=code;
  }
}
const versionPattern=/^\d{1,4}\.\d{1,3}\.\d{1,4}[abfp]\d{1,3}(?:c\d{1,3})?$/;
const hostDir=dirname(fileURLToPath(import.meta.url));
const local=p=>typeof p==='string' && isAbsolute(p) && !p.includes('\0') &&
  (process.platform!=='win32' || /^[a-z]:[\\/][^:]*$/i.test(p));
function inside(folder,file) {
  const p=relative(folder,file);
  return p!=='..' && !p.startsWith('..'+sep) && !isAbsolute(p);
}
async function safe(file,dir=false) {
  const stat=await lstat(file);
  if((dir?!stat.isDirectory():!stat.isFile() || stat.nlink!==1) || relative(file,await realpath(file))) throw new Error();
  return stat;
}

// Only host settings supply editor locations. Never search PATH or a project.
async function hubConfig(name) {
  try {
    if(!local(process.env.APPDATA)) return;
    const file=join(process.env.APPDATA,'UnityHub',name);
    if((await safe(file)).size>2*1024*1024) return;
    return JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
  } catch { /* The Hub creates these files only when needed. */ }
}
async function candidates(version) {
  const explicit=process.env.ALAYA_UNITY_EDITOR?.trim() || process.env.SWORLD_UNITY_EDITOR?.trim();
  if(explicit) return new Map([[explicit,false]]);
  const paths=new Map();
  const install=root=>{
    if(local(root)) paths.set(join(root,version,'Editor','Unity.exe'),true);
  };
  for(const base of [process.env.ProgramFiles,process.env.ProgramW6432]) {
    if(local(base)) install(join(base,'Unity','Hub','Editor'));
  }
  const extra=await hubConfig('secondaryInstallPath.json');
  install(typeof extra==='string'?extra:extra?.path);
  const config=await hubConfig('editors-v2.json');
  for(const entry of Array.isArray(config?.data)?config.data:[]) {
    const record=Array.isArray(entry)?entry[1]:entry;
    const label=record?.version ?? record?.versionString ?? (Array.isArray(entry)?entry[0]:undefined);
    if(!record || label!==version) continue;
    const locations=record.location ?? record.path;
    for(const p of Array.isArray(locations)?locations:[locations]) {
      if(local(p)) paths.set(basename(p).toLowerCase()==='unity.exe'?p:join(p,'Unity.exe'),true);
    }
  }
  return paths;
}
function desktopEnv() {
  const env={};
  for(const name of ['SystemRoot','WINDIR','SystemDrive','TEMP','TMP','ProgramData','ProgramFiles','ProgramFiles(x86)',
    'ProgramW6432','CommonProgramFiles','CommonProgramFiles(x86)','APPDATA','LOCALAPPDATA','USERPROFILE','USERNAME',
    'COMPUTERNAME','USERDOMAIN','HOMEDRIVE','HOMEPATH','ALLUSERSPROFILE','PUBLIC','CommonProgramW6432',
    'NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE','OS','PATHEXT']) {
    if(process.env[name]) env[name]=process.env[name];
  }
  if(!local(env.SystemRoot)) throw new Error();
  const system=join(env.SystemRoot,'System32');
  env.ComSpec=join(system,'cmd.exe');
  env.PATH=[system,env.SystemRoot,join(system,'Wbem'),join(system,'WindowsPowerShell','v1.0'),
    ...(local(env.ProgramFiles)?[join(env.ProgramFiles,'Git','cmd'),join(env.ProgramFiles,'dotnet')]:[])].join(';');
  return env;
}

// A registered path alone is insufficient. Query the signed PE without starting Unity.
const checkSignature=String.raw`
$ErrorActionPreference = 'Stop'
$file = $env:ALAYA_CHECK_UNITY
$signature = Get-AuthenticodeSignature -LiteralPath $file
if ($signature.Status -ne 'Valid') { exit 1 }
$publisher = $signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
if ($publisher -notmatch '^Unity Technologies( ApS| SF| Inc\.?)?$') { exit 2 }
$info = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($file)
[Console]::Out.Write($info.ProductVersion + ' ' + $info.FileVersion)
`;
async function inspect(editor,version,registered) {
  if(!local(editor) || basename(editor).toLowerCase()!=='unity.exe' || inside(hostDir,editor) ||
    editor.split(/[\\/]/).some(part=>part.toLowerCase()==='workspace')) throw new Error();
  await safe(editor);
  await safe(join(dirname(editor),'Data','Managed','UnityEditor.dll'));
  const env=desktopEnv();
  const info=await new Promise((done,fail)=>{
    childProcess.execFile(join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-NoLogo','-Command',checkSignature],{
        env:{...env,ALAYA_CHECK_UNITY:editor},cwd:env.SystemRoot,windowsHide:true,shell:false,timeout:15000,maxBuffer:4096
      },(err,out)=>err?fail(new Error()):done(out));
  });
  const exact=info.match(/\b\d{1,4}\.\d+\.\d+[abfp]\d+(?:c\d+)?(?![a-z0-9])/i);
  // Some signed builds expose a numeric Windows file version. Require the exact
  // Hub registration/directory too, and recheck Application.unityVersion in Editor.
  const numbers=info.match(/\b\d{1,4}\.\d+\.\d+/);
  const labelled=registered || basename(dirname(dirname(editor)))===version;
  if(exact ? exact[0]!==version : !labelled || numbers?.[0]!==version.split(/[abfp]/)[0]) {
    throw new UnityEditorError('EDITOR_VERSION_MISMATCH');
  }
}
export async function resolveUnityEditor(version) {
  if(typeof version!=='string' || !versionPattern.test(version)) throw new UnityEditorError('INVALID_VERSION');
  let code='EDITOR_NOT_FOUND';
  try {
    for(const [editor,registered] of await candidates(version)) {
      try {
        await inspect(editor,version,registered);
        return resolve(editor);
      } catch(error) {
        if(error instanceof UnityEditorError) code=error.code;
        else if(error.code!=='ENOENT') code='EDITOR_UNTRUSTED';
      }
    }
  } catch { code='EDITOR_UNTRUSTED'; }
  throw new UnityEditorError(code);
}

const safeProduct=/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;
const reserved=/^(?:CON|PRN|AUX|NUL|COM\d|LPT\d|UnityCrashHandler64)$/i;
// Only a host-generated hexadecimal nonce varies. No project strings become code.
function buildScript(name) {
  return `using System;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEngine;

public static class ${name} {
    public static void Build() {
        string status = "failed";
        if (Application.unityVersion != Environment.GetEnvironmentVariable("ALAYA_BUILD_VERSION")) {
            status = "wrong-version";
        } else {
            var scenes = EditorBuildSettings.scenes.Where(s => s.enabled).Select(s => s.path).ToArray();
            if (scenes.Length == 0) {
                status = "no-scenes";
            } else {
                string product = (PlayerSettings.productName ?? "").Trim();
                if (!Regex.IsMatch(product, @"${safeProduct.source}") ||
                    Regex.IsMatch(product, @"${reserved.source}", RegexOptions.IgnoreCase)) product = "Game";
                string exe = product + ".exe";
                var options = new BuildPlayerOptions {
                    scenes = scenes,
                    targetGroup = BuildTargetGroup.Standalone,
                    target = BuildTarget.StandaloneWindows64,
                    locationPathName = Path.Combine(Environment.GetEnvironmentVariable("ALAYA_BUILD_OUTPUT"), exe),
                    options = BuildOptions.None
                };
                var report = BuildPipeline.BuildPlayer(options);
                if (report.summary.result == BuildResult.Succeeded) status = "ok:" + exe;
            }
        }
        using (var stream = new FileStream(Environment.GetEnvironmentVariable("ALAYA_BUILD_RESULT"), FileMode.CreateNew))
        using (var writer = new StreamWriter(stream)) writer.Write("${name}:" + status);
        if (!status.StartsWith("ok:", StringComparison.Ordinal)) EditorApplication.Exit(1);
    }
}
`;
}

function execute(editor,args,env,signal) {
  const child=childProcess.spawn(editor,args,{cwd:dirname(editor),env,windowsHide:true,shell:false,stdio:'ignore'});
  return new Promise((done,fail)=>{
    let reason;
    function cancel(message) {
      if(reason) return;
      reason=message;
      // Kill only the process represented by this native child handle. Never
      // enumerate editors by name or touch another user's already-open session.
      child.kill('SIGKILL');
    }
    const abort=()=>cancel('Unity 构建已取消。');
    const deadline=setTimeout(()=>cancel('Unity 构建超过 45 分钟，已停止本轮编辑器。'),45*60_000);
    function cleanup() {
      clearTimeout(deadline);
      signal?.removeEventListener('abort',abort);
    }
    child.once('error',()=>{cleanup();fail(new Error());});
    child.once('close',exitCode=>{cleanup();done({exitCode,reason});});
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted) abort();
  });
}
async function logSummary(file,exitCode) {
  if(exitCode===199) return 'Unity 与本机授权客户端通信失败（退出码 199）。请在同一 Windows 用户会话中检查 Unity Hub 登录和授权服务后重试。';
  let log='';
  try {
    const {size}=await safe(file);
    const reader=await open(file,'r');
    try {
      const buffer=Buffer.alloc(Math.min(size,192*1024));
      await reader.read(buffer,0,buffer.length,size-buffer.length);
      log=buffer.toString();
    } finally { await reader.close(); }
  } catch { /* Unity can exit before opening its log. */ }
  // Return only known categories and compiler codes, never fragments from the log.
  if(/no valid unity (?:editor )?licen[cs]e|licen[cs]e is not active|no valid entitlement/i.test(log)) {
    return '未检测到有效的 Unity 编辑器许可，请在同一 Windows 用户的 Unity Hub 中检查许可。';
  }
  if(/build target .+ not supported|windows build support|no valid .*toolchain/i.test(log)) return '请检查 Unity Hub 中该版本的 Windows 构建模块和本机编译工具。';
  const code=log.match(/\berror (CS\d{4})\b/i);
  if(code || /scripts have compiler errors|compilation failed/i.test(log)) return 'Unity 脚本编译失败'+(code?'（'+code[1].toUpperCase()+'）':'')+'，请先修复项目编译错误。';
  if(/error while resolving packages|failed to resolve packages|package manager server.*failed/i.test(log)) return 'Unity 无法解析项目包，请检查包依赖和本机包管理器。';
  if(/(?:licensing(?:client|::client)|licensing client).{0,80}(?:failed to connect|communication error|timed out)/i.test(log)) {
    return 'Unity 编辑器未能与本机授权客户端正常通信，请检查 Unity Hub 登录和授权服务。';
  }
  return 'Unity 未完成 Windows x64 构建，请检查项目设置和本机编译环境。';
}
async function validPlayer(dir,exe) {
  if(!exe.endsWith('.exe')) return false;
  const name=exe.slice(0,-4);
  if(!safeProduct.test(name) || reserved.test(name)) return false;
  try {
    const player=join(dir,exe), data=join(dir,name+'_Data');
    await safe(dir,true);
    const {size}=await safe(player);
    await safe(data,true);
    if(!(await readdir(data)).length || !(await safe(join(dir,'UnityPlayer.dll'))).size) return false;
    const handle=await open(player,'r');
    try {
      const dos=Buffer.alloc(64), pe=Buffer.alloc(6);
      await handle.read(dos,0,dos.length,0);
      const start=dos.readUInt32LE(60);
      if(dos.readUInt16LE()!==0x5a4d || start<64 || start+pe.length>size) return false;
      await handle.read(pe,0,pe.length,start);
      return pe.readUInt32LE()===0x4550 && pe.readUInt16LE(4)===0x8664;
    } finally { await handle.close(); }
  } catch { return false; }
}

const debugFiles=/(?:[_.](?:BackUpThisFolder_ButDontShipItWithYourGame|BurstDebugInformation_DoNotShip)|\.(?:dSYM|pdb|mdb|dbg|log))$/i;
async function movePlayer(src,dest,signal,streaming=false) {
  await mkdir(dest);
  for(const file of await readdir(src,{withFileTypes:true})) {
    signal?.throwIfAborted();
    if(!streaming && debugFiles.test(file.name)) continue;
    const from=join(src,file.name), to=join(dest,file.name);
    await safe(from,file.isDirectory());
    if(file.isDirectory()) await movePlayer(from,to,signal,streaming || file.name==='StreamingAssets');
    else await rename(from,to);
  }
}

// The caller owns a private per-build staging root and discards it on exit.
// Only outputDir may be published, and only after a successful return.
export async function runUnityEditor({editor,projectDir,outputDir,signal,onEvent}) {
  const failure=error=>({ok:false,error});
  const cancelled='Unity 构建已取消。';
  if(signal?.aborted) return failure(cancelled);
  let error='无法验证隔离工程或输出位置，请重新准备构建。';
  try {
    if(!local(projectDir) || !local(outputDir) || !local(editor) || dirname(outputDir)!==dirname(projectDir) ||
      !relative(projectDir,outputDir) || inside(dirname(projectDir),editor)) return failure(error);
    const root=dirname(projectDir);
    await safe(root,true);
    await safe(projectDir,true);
    const assets=join(projectDir,'Assets');
    await safe(assets,true);
    const file=join(projectDir,'ProjectSettings','ProjectVersion.txt');
    if((await safe(file)).size>8192) return failure(installErrors.INVALID_VERSION);
    const version=(await readFile(file,'utf8')).match(/^\s*m_EditorVersion:\s*(\S+)/m)?.[1];
    const trusted=await resolveUnityEditor(version);
    if(relative(trusted,editor)) return failure(installErrors.EDITOR_UNTRUSTED);
    if(signal?.aborted) return failure(cancelled);

    // A separate Editor-only assembly avoids existing script names and root asmdefs.
    const name='AlayaBuild'+randomUUID().replaceAll('-','');
    const source=join(assets,name,'Editor');
    await mkdir(dirname(source));
    await mkdir(source);
    await writeFile(join(source,name+'.asmdef'),JSON.stringify({name,includePlatforms:['Editor'],autoReferenced:false}),{flag:'wx'});
    await writeFile(join(source,name+'.cs'),buildScript(name),{flag:'wx'});
    const control=await mkdtemp(join(root,'unity-host-'));
    const raw=join(control,'Build'), result=join(control,'result'), log=join(control,'Editor.log');
    await mkdir(raw);
    const env={...desktopEnv(),ALAYA_BUILD_VERSION:version,ALAYA_BUILD_OUTPUT:raw,ALAYA_BUILD_RESULT:result};
    const args=['-batchmode','-quit','-projectPath',projectDir,'-buildTarget','Win64','-executeMethod',name+'.Build','-logFile',log];
    error='无法启动 Unity 编辑器，请核对桌面会话和安装权限。';
    onEvent?.('正在启动 Unity 编辑器，导入隔离工程并构建 Windows x64 版本。');
    if(signal?.aborted) return failure(cancelled);
    const {reason,exitCode}=await execute(trusted,args,env,signal);
    if(reason || signal?.aborted) return {ok:false,error:reason || cancelled,exitCode};
    let status='';
    try {
      if((await safe(result)).size<=256) {
        const text=(await readFile(result,'utf8')).replace(/^\uFEFF/,'');
        if(text.startsWith(name+':')) status=text.slice(name.length+1);
      }
    } catch { /* Missing or invalid completion marker cannot authorize delivery. */ }
    if(status==='no-scenes') return {ok:false,exitCode,error:'Unity 工程没有已启用的构建场景，请先在 Build Settings 中启用场景。'};
    if(status==='wrong-version') return {ok:false,exitCode,error:installErrors.EDITOR_VERSION_MISMATCH};
    if(exitCode!==0 || status==='failed') return {ok:false,exitCode,error:await logSummary(log,exitCode)};
    if(!status.startsWith('ok:')) return {ok:false,exitCode,error:'未收到本轮 Unity 构建成功标识，未发布文件。'};
    const executable=status.slice(3);
    error='Unity 产物缺失或不符合 Windows x64 播放器结构，未发布文件。';
    if(!await validPlayer(raw,executable)) return {ok:false,exitCode,error};
    onEvent?.('正在核验 Windows x64 构建产物。');
    await movePlayer(raw,outputDir,signal);
    if(!await validPlayer(outputDir,executable)) return {ok:false,exitCode,error};
    return {ok:true,executable,exitCode,summary:'Unity 已完成 Windows x64 构建并核验程序和数据目录。'};
  } catch(cause) {
    return failure(signal?.aborted?cancelled:cause instanceof UnityEditorError?cause.message:error);
  }
}

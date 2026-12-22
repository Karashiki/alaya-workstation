import childProcess from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const pickerError = '无法打开系统文件夹选择器，请手动填写文件夹的绝对路径。';
const openError = '无法打开文件管理器，请复制路径后手动打开。';

// Both scripts are constant. A directory from the browser is never code.
const windowsPicker = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.Application]::EnableVisualStyles()
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $owner = New-Object System.Windows.Forms.Form
  try {
    $owner.ShowInTaskbar = $false
    $owner.TopMost = $true
    $owner.Opacity = 0
    $owner.Show()
    $dialog.Description = '请选择文件夹'
    if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
      [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath)))
    }
  } finally {
    $dialog.Dispose()
    $owner.Dispose()
  }
`;
const macPicker = `
  try
    return POSIX path of (choose folder with prompt "请选择文件夹")
  on error number -128
    return ""
  end try
`;

function desktopOptions() {
  // Forward only desktop session variables, never service credentials or CLI settings.
  const names = windows
    ? ['SystemRoot','WINDIR','SystemDrive','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','ProgramData']
    : ['HOME','USER','LOGNAME','LANG','LC_ALL','TMPDIR','DISPLAY','WAYLAND_DISPLAY','XAUTHORITY',
       'XDG_RUNTIME_DIR','XDG_CURRENT_DESKTOP','XDG_SESSION_TYPE','DBUS_SESSION_BUS_ADDRESS'];
  const env = {};
  for (const key of names) if (process.env[key]) env[key] = process.env[key];
  if (!windows) env.PATH = '/usr/bin:/bin';
  return { env, cwd:windows ? env.SystemRoot : '/', shell:false };
}

function run(exe, args, options) {
  return new Promise((resolve,reject)=>{
    childProcess.execFile(exe,args,{...desktopOptions(),windowsHide:true,encoding:'utf8',maxBuffer:256*1024,...options},
      (error,stdout,stderr)=>{
        if (!error) resolve(stdout);
        else if (exe==='/usr/bin/zenity' && error.code===1 && !stderr.trim()) resolve('');
        else reject(error);
      });
  });
}

async function directory(value) {
  if (typeof value!=='string' || !isAbsolute(value) || value.includes('\0')) throw new Error('请填写文件夹的绝对路径。');
  try {
    const path = await realpath(value);
    if ((await stat(path)).isDirectory()) return path;
  } catch { /* Hide filesystem diagnostics. */ }
  throw new Error('找不到文件夹，请检查路径和访问权限。');
}

export async function pickFolder({signal}={}) {
  if (signal?.aborted) return '';
  const options = {signal,timeout:10*60_000};
  let value;
  try {
    if (windows) {
      // Encode both directions to avoid the active Windows console code page.
      const exe = join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
      const output = await run(exe,['-NoLogo','-NoProfile','-NonInteractive','-STA','-EncodedCommand',
        Buffer.from(windowsPicker,'utf16le').toString('base64')],options);
      const bytes = Buffer.from(output,'base64');
      if (bytes.toString('base64')!==output) throw new Error();
      value = bytes.toString('utf8');
    } else {
      const output = mac ? await run('/usr/bin/osascript',['-e',macPicker],options)
        : await run('/usr/bin/zenity',['--file-selection','--directory','--title=请选择文件夹'],options);
      value = output.replace(/\r?\n$/,'');
    }
  } catch {
    if (signal?.aborted) return '';
    throw new Error(pickerError);
  }
  return value ? directory(value) : '';
}

export async function openFolder(path) {
  const folder = await directory(path);
  try {
    if (windows) {
      // Explorer may hand off to an existing window or keep running indefinitely.
      // Wait for successful launch, without tying the desktop process to the server.
      await new Promise((resolve,reject)=>{
        const child = childProcess.spawn(join(process.env.SystemRoot,'explorer.exe'),[folder],{
          ...desktopOptions(),stdio:'ignore'
        });
        child.once('error',reject);
        child.once('spawn',()=>{child.unref();resolve();});
      });
    } else if (mac) {
      await run('/usr/bin/open',['-a','Finder',folder],{timeout:15000});
    } else {
      await run('/usr/bin/xdg-open',[folder],{timeout:15000});
    }
  } catch { throw new Error(openError); }
}

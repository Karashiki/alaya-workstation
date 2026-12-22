import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { openFolder, pickFolder } from '../folders.mjs';

const windows = process.platform==='win32';
const encode = path=>windows ? Buffer.from(path).toString('base64') : path+'\n';

async function desktop(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(),'Alaya & $(test) %TEMP% 一个目录-')));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  process.env.ALAYA_FOLDER_TEST_SECRET='never-forward-this';
  t.after(()=>{delete process.env.ALAYA_FOLDER_TEST_SECRET;});
  const calls = [], replies = [];
  // Neither the folder chooser nor the file manager should launch in a test.
  t.mock.method(childProcess,'execFile',(exe,args,options,callback)=>{
    calls.push({exe,args,options});
    const next = replies.shift() ?? '';
    queueMicrotask(()=>next instanceof Error ? callback(next,'','') : callback(null,next,''));
  });
  t.mock.method(childProcess,'spawn',(exe,args,options)=>{
    const child = new EventEmitter();
    const call = {exe,args,options};
    calls.push(call);
    child.unref=()=>{call.unref=true;};
    const next = replies.shift();
    queueMicrotask(()=>next instanceof Error ? child.emit('error',next) : child.emit('spawn'));
    return child;
  });
  return {folder,calls,replies};
}

function isolated({options}) {
  assert.equal(options.shell,false);
  assert.ok(options.env);
  assert.equal(options.env.ALAYA_FOLDER_TEST_SECRET,undefined);
  assert.equal(options.env.DEEPSEEK_API_KEY,undefined);
  assert.equal(options.env.CODEX_HOME,undefined);
  assert.equal(options.env.NODE_OPTIONS,undefined);
}

test('文件夹选择器支持中文路径与取消，不把服务端环境传给桌面程序',async t=>{
  const {folder,calls,replies}=await desktop(t);
  replies.push(encode(folder),encode(''));
  assert.equal(await pickFolder(),folder);
  assert.equal(await pickFolder(),'');
  assert.equal(calls.length,2);
  const first=calls[0];
  isolated(first);
  assert.ok(first.options.timeout>0);
  assert.equal(first.options.windowsHide,true);
  if(windows) {
    assert.equal(basename(first.exe),'powershell.exe');
    for(const arg of ['-STA','-NoProfile','-NonInteractive','-EncodedCommand']) assert.ok(first.args.includes(arg));
    const script=Buffer.from(first.args.at(-1),'base64').toString('utf16le');
    assert.match(script,/FolderBrowserDialog/);
    assert.match(script,/请选择文件夹/);
  } else if(process.platform==='darwin') {
    assert.equal(first.exe,'/usr/bin/osascript');
  } else {
    assert.equal(first.exe,'/usr/bin/zenity');
    assert.ok(first.args.includes('--directory'));
  }
});

test('选择器缺失、返回异常或被中止时给出安全提示或返回取消',async t=>{
  const {calls,replies}=await desktop(t);
  replies.push(new Error('sensitive diagnostic'),encode('relative'),new Error('aborted'));
  await assert.rejects(pickFolder(),error=>error.message.includes('手动填写') && !error.message.includes('sensitive'));
  await assert.rejects(pickFolder(),/绝对路径/);
  assert.equal(await pickFolder({signal:AbortSignal.abort()}),'');
  assert.equal(calls.length,2);
  const controller=new AbortController();
  const pending=pickFolder({signal:controller.signal});
  assert.equal(calls.at(-1).options.signal,controller.signal);
  controller.abort();
  assert.equal(await pending,'');
  if(!windows && process.platform!=='darwin') {
    replies.push(Object.assign(new Error('cancelled'),{code:1}));
    assert.equal(await pickFolder(),'');
  }
});

test('打开目录只把绝对路径作为独立参数，启动失败时不暴露诊断信息',async t=>{
  const {folder,calls,replies}=await desktop(t);
  await openFolder(folder);
  assert.equal(calls.length,1);
  const call=calls[0];
  isolated(call);
  assert.equal(basename(call.exe),windows?'explorer.exe':process.platform==='darwin'?'open':'xdg-open');
  assert.deepEqual(call.args,process.platform==='darwin'?['-a','Finder',folder]:[folder]);
  if(windows) assert.equal(call.unref,true);
  replies.push(new Error('sensitive diagnostic'));
  await assert.rejects(openFolder(folder),error=>error.message.includes('文件管理器') && !error.message.includes('sensitive'));
});

test('拒绝把文件、相对路径或不存在的目录交给系统执行',async t=>{
  const {folder,calls}=await desktop(t);
  const file=join(folder,'绝不执行.cmd');
  await writeFile(file,'');
  for(const path of [file,'../relative','',null,join(folder,'不存在')]) {
    await assert.rejects(openFolder(path),/路径|文件夹/);
  }
  assert.deepEqual(calls,[]);
});

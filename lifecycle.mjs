import { createHash } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { existsSync, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isStoreInUse } from './store.mjs';

// Shell overrides take precedence over .env, including on older installations.
// Resolve the two aliases identically for launch, stop and reset.
export function loadRuntimeConfig(root) {
  const dataDir=process.env.ALAYA_DATA_DIR || process.env.SWORLD_DATA_DIR;
  const port=process.env.ALAYA_PORT || process.env.SWORLD_PORT;
  const config=join(root,'.env');
  if(existsSync(config)) process.loadEnvFile(config);
  return {
    dataDir:dataDir || process.env.ALAYA_DATA_DIR || process.env.SWORLD_DATA_DIR || join(root,'.studio'),
    port:Number(port || process.env.ALAYA_PORT || process.env.SWORLD_PORT || 4317)
  };
}

function endpoint(dir) {
  const canonical = realpathSync.native(dir);
  if (process.platform !== 'win32') return join(canonical, 'control.sock');
  // Keep the per-directory IPC endpoint stable so a new launcher can stop
  // a running pre-rename installation without starting a second instance.
  const id = createHash('sha256').update(canonical.toLowerCase()).digest('hex');
  return '\\\\.\\pipe\\sworld-studio-' + id;
}

function listen(server, ...args) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(...args, () => { server.off('error', reject); resolve(); });
  });
}

// Local IPC selects the data directory even when the configured HTTP port changes.
function request(dir, command) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint(dir));
    let reply = '';
    socket.setEncoding('utf8');
    socket.setTimeout(command === 'stop' ? 60000 : 3000, () => socket.destroy(new Error('等待工作站响应超时')));
    socket.once('connect', () => socket.write(command + '\n'));
    socket.on('data', part => { reply += part; });
    socket.once('error', reject);
    socket.once('end', () => { try { resolve(JSON.parse(reply)); } catch { reject(new Error('工作站控制响应不完整')); } });
  });
}

async function contactOwner(dir, command) {
  // A second launcher can see the SQLite lock before the first one finishes binding.
  for (let attempt = 0; attempt < 30; attempt++) {
    try { return await request(dir, command); }
    catch (error) {
      if (!['ENOENT','ECONNREFUSED','EBUSY'].includes(error.code)) throw error;
      if (!isStoreInUse(dir)) return null;
      await delay(100);
    }
  }
  throw new Error('工作站占用该数据目录，管理通道尚未就绪。如果运行的是旧版，请在原启动窗口按 Ctrl+C 退出一次。');
}

export async function runWorkstation({dir, port, stopOnly, launcher, open}) {
  if (stopOnly) {
    const result = existsSync(dir) && await contactOwner(dir, 'stop');
    console.log(result ? '工作站已停止。' : '工作站已处于停止状态。');
    return;
  }
  let app;
  try { app = open({dataDir:dir,onUpdateStop:stop}); }
  catch (error) {
    if (error.code !== 'STUDIO_RUNNING') throw error;
    const result = await contactOwner(dir, 'status');
    if (!result) throw new Error('上一实例刚刚停止，请再次启动工作站。');
    console.log('工作站已在运行。\n访问地址：' + result.url);
    if (launcher) process.exitCode = 10;
    return;
  }

  let url, closing;
  const pipe = endpoint(dir);
  const control = createServer(socket => {
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let buffer = '';
    const receive = part => {
      buffer += part;
      if (buffer.length > 32) return socket.destroy();
      if (!buffer.endsWith('\n')) return;
      socket.off('data', receive);
      if (buffer === 'status\n') return socket.end(JSON.stringify({url}));
      if (buffer !== 'stop\n') return socket.destroy();
      void stop().then(() => socket.end('{"stopped":true}'), () => socket.destroy());
    };
    socket.on('data', receive);
    socket.setTimeout(60000, () => socket.destroy());
  });
  function stop() {
    if (!closing) {
      if (control.listening) control.close();
      closing = app.close().then(() => console.log('工作站已停止。'));
    }
    return closing;
  }
  try {
    await listen(app.server, port, '127.0.0.1');
    url = 'http://localhost:' + app.server.address().port + '/';
    // Only the SQLite lock owner may clear a socket left behind by a hard exit.
    if (process.platform !== 'win32' && lstatSync(pipe, {throwIfNoEntry:false})?.isSocket()) unlinkSync(pipe);
    await listen(control, pipe);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (process.send) process.on('message',message=>{
      if((message?.alaya??message?.sworld)!=='stop-after-failed-update') return;
      void stop().finally(()=>{ if(process.connected) process.disconnect(); });
    });
    console.log('Alaya 工作站已启动。\n访问地址：' + url);
  } catch (error) { await stop(); throw error; }
}

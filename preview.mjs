// Separate entry point so neither the checkout's .env nor legacy overrides
// can select the primary workstation's database, control pipe or HTTP port.
import {existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {runWorkstation} from './lifecycle.mjs';
import {VERSION} from './version.mjs';

function previewDirectory(stopOnly) {
  const local=process.env.LOCALAPPDATA;
  if (!local || !isAbsolute(local)) throw Error('无法定位当前用户的 LOCALAPPDATA。');
  const parent=join(realpathSync.native(local),'Alaya');
  const dir=join(parent,'Preview-2.0');
  for (const path of [parent,dir,join(dir,'Projects')]) {
    const info=lstatSync(path,{throwIfNoEntry:false});
    if (info && !info.isDirectory()) throw Error('试用目录不能是文件或链接，请检查 '+path);
  }
  // Never start against an existing foreign database or send its owner a stop.
  const marker=join(dir,'.alaya-preview');
  if (existsSync(dir) && !existsSync(marker) && readdirSync(dir).length)
    throw Error('目录已有其他数据，请核对 '+dir);
  if (!stopOnly && !existsSync(marker)) {
    mkdirSync(dir,{recursive:true});
    writeFileSync(marker,'Alaya 2.0\n',{flag:'wx'});
  }
  return dir;
}

try {
  const stopOnly=process.argv.includes('--stop');
  const port=Number(process.env.ALAYA_PREVIEW_PORT || 4327);
  if (!stopOnly && (!Number.isInteger(port) || port<1 || port>65535))
    throw Error('ALAYA_PREVIEW_PORT 应为 1 至 65535 之间的端口号。');
  const dir=previewDirectory(stopOnly);
  console.log('Alaya v'+VERSION+' · 独立试用目录 '+dir);
  // Stop remains available while preview server modules are being replaced.
  const {createServer}=stopOnly ? {} : await import('./server.mjs');
  await runWorkstation({
    dir,port,stopOnly,launcher:process.argv.includes('--launcher'),
    // The preview shares program files with this checkout. Do not let the
    // preview install an update over it or restart via the normal launcher.
    open:({dataDir})=>createServer({dataDir})
  });
} catch (error) {
  console.error('Alaya 独立试用启动器 · '+(error.code==='EADDRINUSE'
    ? '端口已占用，请设置其他 ALAYA_PREVIEW_PORT 后重试。'
    : error.message));
  process.exitCode=1;
}

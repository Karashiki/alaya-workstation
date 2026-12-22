// node tests/upgrade-guards.mjs <unpacked release>/program
// All writes, old app instances, lock contention and failures are in disposable fixtures.
import assert from 'node:assert/strict';
import {spawn,spawnSync,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync,rmSync,cpSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';

const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-guard-')));
const app=join(root,'Sworld-Studio'),data=join(root,'旧数据 & 记录');
const bundle=dirname(resolve(process.argv[2])),update=join(bundle,'update.mjs');
const env={...process.env,CODEX_HOME:root,CODEX_BIN:join(root,'disabled'),AGY_BIN:join(root,'disabled')};
delete env.ALAYA_DATA_DIR;
delete env.SWORLD_DATA_DIR;
delete env.DEEPSEEK_API_KEY;
const hash=f=>existsSync(f)?createHash('sha256').update(readFileSync(f)).digest('hex'):null;
const source=dirname(import.meta.dirname);
const run=(tool=update)=>spawnSync(process.execPath,[tool,app],{env,cwd:root,windowsHide:true,encoding:'utf8',timeout:30000});
function refused(r,pattern) {
  assert.equal(r.status,1,r.stdout+r.stderr);
  assert.match(r.stderr,pattern);
}
// 0.2.0 shipped under two names. A same-version manual migration must
// replace the package identity once without rewriting local settings or data.
async function migrateLegacyVersion(version) {
  const base=join(root,'legacy-0.2.0');
  mkdirSync(base);
  execFileSync('tar.exe',['-xf',join(source,'dist','Sworld-Studio-Windows-0.2.0.zip'),'-C',base],{windowsHide:true});
  const target=join(base,'Sworld-Studio'),dir=join(target,'.studio'),file=join(target,'package.json');
  const pkg=JSON.parse(readFileSync(file,'utf8'));
  assert.equal(pkg.version,'0.2.0');
  assert.equal(pkg.name,'sworld-studio');
  pkg.localField='preserve';
  pkg.scripts.test='node --test';
  writeFileSync(file,JSON.stringify(pkg));
  const {createStore}=await import(pathToFileURL(join(target,'store.mjs')));
  const db=createStore(dir);
  try {db.tx(()=>db.createProject('更新前的项目'));} finally {db.close();}
  const settings=join(dir,'Updates','settings.json');
  mkdirSync(dirname(settings));
  writeFileSync(settings,JSON.stringify({repo:'example/private',channel:'stable',autoCheck:false}));
  const files=[join(dir,'studio.sqlite'),settings,join(target,'update-key.mjs')];
  const before=files.map(hash);
  writeFileSync(join(target,'.env'),'ALAYA_DATA_DIR=missing\r\n');
  const migrate=overrides=>spawnSync(process.execPath,[update,target],{env:{...env,...overrides},
    cwd:root,windowsHide:true,encoding:'utf8',timeout:30000});
  const first=migrate({SWORLD_DATA_DIR:dir});
  assert.equal(first.status,0,first.stdout+first.stderr);
  assert.match(first.stdout,/覆盖更新完成/);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{...pkg,name:'alaya',version});
  assert.deepEqual(files.map(hash),before);
  const {programChanged}=await import(pathToFileURL(join(target,'updates.mjs')));
  assert.equal(await programChanged(target),false);
  const again=migrate({ALAYA_DATA_DIR:dir,SWORLD_DATA_DIR:'missing'});
  assert.equal(again.status,0,again.stdout+again.stderr);
  assert.match(again.stdout,/已是此版本/);
  assert.deepEqual(files.map(hash),before);
  assert.equal(readdirSync(join(target,'.studio-backups')).length,1);
  console.log('PASS legacy 0.2.0 to Alaya '+version+', unchanged key, projects, settings and repeat install');
}
try {
  execFileSync('tar.exe',['-xf',join(source,'dist','Sworld-Studio-0.1.0-Windows-20261218.zip'),'-C',root],{windowsHide:true});
  writeFileSync(join(app,'.env'),'SWORLD_DATA_DIR="../旧数据 & 记录"\r\nSWORLD_PORT=45321\r\n');
  writeFileSync(join(app,'start.cmd'),'\r\nrem my local preference\r\n',{flag:'a'});
  const packageFile=join(app,'package.json');
  const originalPackage=JSON.parse(readFileSync(packageFile,'utf8'));
  originalPackage.scripts.test='node --test';
  originalPackage.localPreference=true;
  writeFileSync(packageFile,JSON.stringify(originalPackage,null,2));
  const newVersion=JSON.parse(readFileSync(join(bundle,'program','package.json'),'utf8')).version;
  writeFileSync(join(app,'public','extra.txt'),'site-specific content');
  mkdirSync(join(app,'.studio-backups'));
  writeFileSync(join(app,'.studio-backups','keep.txt'),'keep');
  const {createStore}=await import(pathToFileURL(join(app,'store.mjs')));
  const store=createStore(data);
  let artifact;
  try {
    const proj=store.tx(()=>store.createProject('历史项目'));
    artifact=join(proj.workspace,'Shared','Workspace','history.txt');
    writeFileSync(artifact,'original');
    store.add('runs',{id:'work',status:'queued',projectId:proj.id});
    refused(run(),/仍在运行/);
    console.log('PASS instance lock');
  } finally {store.close();}
  const manifest=JSON.parse(readFileSync(join(bundle,'manifest.json')));
  const programState=()=>Object.keys(manifest.files).map(key=>[key,hash(join(app,key))]);
  const before=programState();
  refused(run(),/排队/);
  assert.deepEqual(programState(),before);
  const opened=createStore(data);
  opened.patch('runs','work',{status:'completed'});
  opened.close();
  const preserved=[artifact,join(data,'studio.sqlite'),...['.env','stop.bat','start.cmd','public/extra.txt','.studio-backups/keep.txt'].map(s=>join(app,s))];
  const snapshot=preserved.map(hash);
  const verifyData=()=>{
    assert.deepEqual(preserved.map(hash),snapshot);
    assert.ok(!existsSync(join(app,'.studio')));
  };
  const broken=join(root,'corrupt');
  cpSync(bundle,broken,{recursive:true});
  writeFileSync(join(broken,'program','room.mjs'),'incomplete');
  refused(run(join(broken,'update.mjs')),/程序文件校验失败/);
  writeFileSync(join(broken,'manifest.json'),'{}');
  refused(run(join(broken,'update.mjs')),/清单损坏/);
  assert.deepEqual(programState(),before);
  assert.deepEqual(readdirSync(join(app,'.studio-backups')),['keep.txt']);
  verifyData();
  console.log('PASS queued task and damaged archive guards');
  // Share reads but not deletes. Earlier renames succeed, the late one fails.
  const blocked=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',[
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
    '$file=[IO.File]::Open($env:BLOCKED,"Open","Read","Read")',
    'try { & $env:NODE_PATH_TEST $env:UPDATE_TEST $env:OLD_TEST; $result=$LASTEXITCODE } finally { $file.Dispose() }',
    'exit $result'
  ].join(';')],{cwd:root,windowsHide:true,timeout:30000,encoding:'utf8',env:{...env,
    NODE_PATH_TEST:process.execPath,UPDATE_TEST:update,OLD_TEST:app,BLOCKED:join(app,'public','app.js')}});
  assert.equal(blocked.status,1,blocked.stdout+blocked.stderr);
  assert.match(blocked.stdout+blocked.stderr,/已还原|EPERM|EBUSY/);
  assert.deepEqual(programState(),before);
  const previous=readdirSync(join(app,'.studio-backups')).find(n=>n.startsWith('update-'));
  assert.ok(previous);
  const failedBackup=join(app,'.studio-backups',previous);
  assert.ok(existsSync(join(failedBackup,'previous','public','app.js')));
  assert.ok(!existsSync(join(failedBackup,'SUCCESS.txt')));
  assert.ok(!existsSync(join(failedBackup,'staged','agents.mjs')));
  verifyData();
  console.log('PASS real Windows locked file and automatic rollback');
  // Exercise the interactive batch file, including quotes and spaces, without a visible desktop.
  const proc=spawn(process.env.ComSpec,['/d','/c','update.cmd'],{cwd:bundle,env,windowsHide:true,timeout:30000});
  let transcript='',answered=false;
  proc.stderr.on('data',chunk=>transcript+=chunk);
  proc.stdout.setEncoding('utf8').on('data',chunk=>{
    transcript+=chunk;
    if(!answered && transcript.includes('输入 Y')) {answered=true;proc.stdin.write('Y\r\n');}
    if(transcript.includes('覆盖更新完成') || transcript.includes('更新未完成')) proc.stdin.end('\r\n');
  });
  proc.stdin.on('error',()=>{});
  proc.stdin.write('"'+app+'"\r\n');
  const [code]=await once(proc,'exit');
  assert.equal(code,0,transcript);
  assert.ok(answered && transcript.includes('覆盖更新完成'),transcript);
  assert.deepEqual(JSON.parse(readFileSync(packageFile,'utf8')),{...originalPackage,name:'alaya',version:newVersion});
  verifyData();
  const after=programState();
  for(const [name,digest] of after) if(!['start.cmd','stop.bat','package.json'].includes(name)) assert.equal(digest,manifest.files[name],name);
  const backups=join(app,'.studio-backups');
  const successful=readdirSync(backups).filter(name=>existsSync(join(backups,name,'SUCCESS.txt')));
  assert.equal(successful.length,1);
  const saved=new DatabaseSync(join(backups,successful[0],'studio.sqlite'),{readOnly:true});
  try {
    assert.equal(saved.prepare('PRAGMA quick_check').get().quick_check,'ok');
    assert.equal(saved.prepare("SELECT count(*) n FROM records WHERE collection='projects'").get().n,1);
  } finally {saved.close();}
  const repeat=run();
  assert.equal(repeat.status,0,repeat.stderr);
  assert.match(repeat.stdout,/已是此版本/);
  assert.deepEqual(programState(),after);
  assert.equal(readdirSync(backups).length,3);
  verifyData();
  console.log('PASS interactive update.cmd, .env external data, backup, unchanged DB, existing files and re-run');
  await migrateLegacyVersion(newVersion);
} finally {
  assert.equal(realpathSync.native(root),root);
  rmSync(root,{recursive:true,force:true,maxRetries:3});
}

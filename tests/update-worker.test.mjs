import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:net';
import {
  copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync
} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createStore} from '../store.mjs';

const home=dirname(import.meta.dirname);
const sha=value=>createHash('sha256').update(value).digest('hex');
const read=file=>readFileSync(file,'utf8');
const json=file=>JSON.parse(read(file));
const server=[
  "import {runWorkstation} from './lifecycle.mjs';",
  "import {createStore} from './store.mjs';",
  "import {readFileSync} from 'node:fs';",
  "import {createServer} from 'node:http';",
  "import {pathToFileURL} from 'node:url';",
  "if(import.meta.url===pathToFileURL(process.argv[1]).href) {",
  "  const version=JSON.parse(readFileSync('package.json')).version;",
  "  await runWorkstation({dir:process.env.ALAYA_DATA_DIR,port:Number(process.env.ALAYA_PORT),",
  "    stopOnly:process.argv.includes('--stop'),open({dataDir}) {",
  "      const db=createStore(dataDir);",
  "      const server=createServer((req,res)=>{",
  "        if(req.url==='/api/health') res.end(JSON.stringify({pid:process.pid,version}));",
  "        else res.end('ok');",
  "      });",
  "      return {server,async close(){await new Promise(resolve=>server.close(resolve));db.close();}};",
  "    }});",
  "}"
].join('\n');

async function fixture(t,{badHealth=false,nextFormat=1,from='0.2.0',to='0.3.1'}={}) {
  const tmp=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-worker-')));
  const root=join(tmp,'原工作站 & 用户设置'),dataDir=join(tmp,'用户数据');
  const jobDir=join(tmp,'alaya-online-123abc'),bundle=join(jobDir,'Alaya-Update-Windows-'+to),source=join(bundle,'program');
  const resultPath=join(dataDir,'Updates','result.json');
  const portFinder=createServer();
  portFinder.listen(0,'127.0.0.1');
  await once(portFinder,'listening');
  const {port}=portFinder.address();
  await new Promise(resolve=>portFinder.close(resolve));
  const env={...process.env,TEMP:tmp,TMP:tmp,TMPDIR:tmp,ALAYA_DATA_DIR:dataDir,ALAYA_PORT:String(port)};
  const stop=()=>{
    const r=spawnSync(process.execPath,[join(root,'server.mjs'),'--stop'],{env,cwd:root,windowsHide:true,encoding:'utf8',timeout:15000});
    assert.equal(r.status,0,r.stderr);
  };
  t.after(()=>{
    if(existsSync(join(root,'server.mjs'))) stop();
    assert.equal(realpathSync.native(tmp),tmp);
    rmSync(tmp,{recursive:true,force:true,maxRetries:3});
  });
  mkdirSync(dirname(resultPath),{recursive:true});
  const store=createStore(dataDir);
  const project=store.createProject('原项目');
  const queued=store.add('runs',{projectId:project.id,status:'queued'});
  store.close();
  // Model the tables present on the old installation before the new store opens.
  function changeFixture(sql) {
    const sqlite=new DatabaseSync(join(dataDir,'studio.sqlite'));
    try { sqlite.exec(sql); } finally { sqlite.close(); }
  }
  if(from==='0.2.0') changeFixture('DROP TABLE local_tool_permissions');
  changeFixture('DROP TABLE local_explorations');
  mkdirSync(join(dataDir,'GitSync'));
  writeFileSync(join(dataDir,'GitSync','bindings.json'),JSON.stringify({projects:[
    {projectId:project.id,holdQueue:true,last:{data:{projectId:project.id}}}
  ]}));
  const files={};
  for(const folder of [root,source]) {
    mkdirSync(join(folder,'public'),{recursive:true});
    const next=folder===source;
    const contents={
      'package.json':JSON.stringify({name:'alaya',version:next?to:from,type:'module',
        ...(next?{}:{scripts:{test:'keep-me'},local:true})}),
      'public/index.html':next?'new UI':'old UI',
      'public/brand.svg':'<svg/>',
      'public/alaya.ico':Buffer.from([0,0,1,0,next?1:2]),
      'public/alaya.png':Buffer.from([137,80,78,71,next?2:1]),
      'server.mjs':next && badHealth?server.replace('pid:process.pid,version','pid:process.pid,version:"wrong"'):server,
      'lifecycle.mjs':read(join(home,'lifecycle.mjs')), 'store.mjs':read(join(home,'store.mjs')),
      'versions.mjs':read(join(home,'versions.mjs')), 'explorations.mjs':read(join(home,'explorations.mjs')),
      'undo-history.mjs':read(join(home,'undo-history.mjs')),
      'studio.mjs':'export const createStudio=store=>({shutdown(){},state:()=>({projects:store.rows("projects"),workers:[],meetings:[]})});',
      'unity-editor.mjs':'','unity-stage.mjs':'',
      'version.mjs':'export const DATA_VERSION='+(next?nextFormat:1)+';',
      'start.cmd':next?'release':'custom launcher','stop.bat':'fixture',
      ...(next?{'additional.mjs':'export const n=1;'}:{})
    };
    for(const [name,text] of Object.entries(contents)) {
      writeFileSync(join(folder,name),text);
      if(next) files[name]=sha(text);
    }
  }
  const manifest=JSON.stringify({release:to,files});
  const updater=read(join(home,'release','update.mjs')).replace('__MANIFEST_SHA256__',sha(manifest));
  writeFileSync(join(bundle,'manifest.json'),manifest);
  writeFileSync(join(bundle,'update.mjs'),updater);
  writeFileSync(join(bundle,'update.cmd'),'fixture');
  writeFileSync(join(bundle,'README.txt'),'fixture');
  writeFileSync(join(jobDir,'package.zip'),'fixture');
  const worker=join(jobDir,'update-worker.mjs'),jobPath=join(jobDir,'job.json');
  async function run(receipt,ok=true) {
    mkdirSync(jobDir,{recursive:true});
    copyFileSync(join(home,'update-worker.mjs'),worker);
    const parent=spawn(process.execPath,['-e','setTimeout(()=>{},160)'],{windowsHide:true,stdio:'ignore'});
    const job={root,dataDir,port,parentPid:parent.pid,resultPath,...(receipt?{
      action:'rollback',fromVersion:to,toVersion:from,backupDir:receipt.backupDir,backupSha256:receipt.backupSha256
    }:{action:'install',fromVersion:from,toVersion:to,bundle,updaterSha256:sha(updater)})};
    writeFileSync(jobPath,JSON.stringify(job));
    const child=spawn(process.execPath,[worker,jobPath],{cwd:jobDir,env,windowsHide:true});
    let log='';
    for (const stream of [child.stdout,child.stderr]) stream.on('data',part=>{log+=part;});
    const [code]=await once(child,'close');
    assert.ok(existsSync(resultPath),log);
    const receiptData=json(resultPath);
    assert.equal(code,ok?0:1,log+JSON.stringify(receiptData));
    assert.equal(receiptData.ok,ok,log+JSON.stringify(receiptData));
    if(ok) assert.ok(!existsSync(jobDir),'成功后清理独立工作目录');
    const live=await fetch('http://127.0.0.1:'+port+'/api/health',{signal:AbortSignal.timeout(2000)});
    assert.equal((await live.json()).version,ok?job.toVersion:job.fromVersion);
    stop();
    return receiptData;
  }
  return {run,root,dataDir,bundle,project,queued,changeFixture};
}

test('独立更新进程支持外部数据、冻结排队和原址回退，保留升级后的项目进度',async t=>{
  const {run,root,dataDir,project,queued,changeFixture}=await fixture(t);
  const receipt=await run();
  assert.equal(read(join(root,'public/index.html')),'new UI');
  assert.equal(readFileSync(join(root,'public/alaya.ico')).at(-1),1);
  assert.equal(readFileSync(join(root,'public/alaya.png')).at(-1),2);
  assert.equal(read(join(root,'start.cmd')),'custom launcher');
  const pkg=json(join(root,'package.json'));
  assert.equal(pkg.version,'0.3.1');
  assert.equal(pkg.scripts.test,'keep-me');
  assert.equal(pkg.local,true);
  assert.ok(existsSync(join(receipt.backupDir,'studio.sqlite')));
  assert.equal(sha(read(join(receipt.backupDir,'files.json'))),receipt.backupSha256);
  const db=createStore(dataDir);
  db.patch('projects',project.id,{name:'升级后更改'});
  db.close();
  assert.match((await run({...receipt,backupSha256:'0'.repeat(64)},false)).error,/清单已变更/);
  changeFixture('CREATE TABLE unrelated_change (id INTEGER)');
  assert.match((await run(receipt,false)).error,/数据库结构/);
  changeFixture('DROP TABLE unrelated_change');
  const rollback=await run(receipt);
  assert.ok(existsSync(join(rollback.backupDir,'studio.sqlite')));
  assert.equal(read(join(root,'public/index.html')),'old UI');
  assert.equal(readFileSync(join(root,'public/alaya.ico')).at(-1),2);
  assert.equal(readFileSync(join(root,'public/alaya.png')).at(-1),1);
  assert.equal(json(join(root,'package.json')).version,'0.2.0');
  assert.ok(!existsSync(join(root,'additional.mjs')));
  const check=createStore(dataDir);
  try {
    assert.equal(check.get('projects',project.id).name,'升级后更改');
    assert.equal(check.get('runs',queued.id).status,'queued');
  } finally {check.close();}
});
test('0.4.2 升级至 0.5.0 后仅新增结构一致的空探索表时可以回退',async t=>{
  const {run,changeFixture,dataDir}=await fixture(t,{from:'0.4.2',to:'0.5.0'});
  const receipt=await run();
  changeFixture("INSERT INTO local_explorations VALUES ('id','project','{}',NULL,'{}')");
  assert.match((await run(receipt,false)).error,/数据库结构/);
  const db=new DatabaseSync(join(dataDir,'studio.sqlite'),{readOnly:true});
  try {assert.equal(db.prepare('SELECT count(*) AS n FROM local_explorations').get().n,1);}
  finally {db.close();}
  changeFixture('DELETE FROM local_explorations; ALTER TABLE local_explorations ADD COLUMN unknown TEXT');
  assert.match((await run(receipt,false)).error,/数据库结构/);
  changeFixture('ALTER TABLE local_explorations DROP COLUMN unknown');
  await run(receipt);
});
test('新版启动但健康检查错误时只关闭本次子进程，恢复并重新启动原程序',async t=>{
  const {run,root}=await fixture(t,{badHealth:true});
  const result=await run(null,false);
  assert.match(result.error,/健康检查.*已恢复原版本/);
  assert.equal(read(join(root,'public/index.html')),'old UI');
  assert.ok(!existsSync(join(root,'additional.mjs')));
});
test('拒绝执行校验后遭到替换的更新脚本',async t=>{
  const {run,bundle}=await fixture(t);
  writeFileSync(join(bundle,'update.mjs'),"import {writeFileSync} from 'node:fs';writeFileSync(new URL('./ran',import.meta.url),'no');");
  assert.match((await run(null,false)).error,/更新程序发生变化/);
  assert.ok(!existsSync(join(bundle,'ran')));
});
test('数据版本跨代后禁止手动回退',async t=>{
  const {run}=await fixture(t,{nextFormat:2});
  const receipt=await run();
  assert.match((await run(receipt,false)).error,/项目数据格式/);
});


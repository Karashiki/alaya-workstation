// Run with node tests/git-updates-check.mjs. Both repositories, the service,
// project data and Git configuration are private to this Windows smoke test.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {appendFileSync,copyFileSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {VERSION} from '../version.mjs';
import {lead} from './team.mjs';

const base=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-git-e2e-')));
const source=dirname(import.meta.dirname),upstream=join(base,'upstream'),root=join(base,'开发 副本');
const data=join(root,'.studio'),server=join(root,'server.mjs');
const env={...process.env};
for(const key of Object.keys(env)) if(/^GIT_/i.test(key)) delete env[key];
Object.assign(env,{HOME:base,XDG_CONFIG_HOME:base,GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'file',
  ALAYA_PORT:'0',ALAYA_DATA_DIR:data,CODEX_HOME:base,CODEX_BIN:join(base,'no-codex'),AGY_BIN:join(base,'no-agy')});
const options={env,windowsHide:true,cwd:root};
const git=(cwd,...args)=>execFileSync('git',args,{...options,cwd,encoding:'utf8',timeout:30000}).trim();
const commit=message=>{
  git(upstream,'add','.');
  git(upstream,'-c','user.email=test@example.invalid','-c','user.name=Alaya Test','commit','-qm',message);
  return git(upstream,'rev-parse','HEAD');
};
const read=file=>readFileSync(file,'utf8');
let child,origin;
async function api(path,body,status=200) {
  const request=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
  const res=await fetch(origin+'/api/'+path,{...request,signal:AbortSignal.timeout(30000)});
  const value=await res.json();
  assert.equal(res.status,status,value.error);
  return value;
}
async function waitForRestart(target) {
  const record=join(data,'Updates','result.json');
  const until=Date.now()+90000;
  while(Date.now()<until) {
    if(existsSync(record)) {
      const result=JSON.parse(read(record));
      assert.ok(result.ok,result.error);
      if(result.toCommit===target) return result.backupDir;
    }
    await delay(200);
  }
  assert.fail('更新助手未在时限内完成重启和健康检查');
}
try {
  mkdirSync(upstream);
  for(const name of [...readdirSync(source).filter(name=>name.endsWith('.mjs')),
    'package.json','.gitignore','.gitattributes','start.cmd','stop.bat'])
    copyFileSync(join(source,name),join(upstream,name));
  cpSync(join(source,'public'),join(upstream,'public'),{recursive:true});
  git(upstream,'init','-q','-b','dev');
  let head=commit('initial');
  git(base,'clone','-q','--no-local','-o','team',upstream,root);
  const local=join(root,'.env');
  writeFileSync(local,'ALAYA_TEST_MARKER=local');
  child=spawn(process.execPath,[server],{...options,stdio:['ignore','pipe','inherit']});
  origin=await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('工作站启动超时')),30000);
    let output='';
    child.stdout.setEncoding('utf8').on('data',part=>{
      output+=part;
      const port=output.match(/localhost:(\d+)/)?.[1];
      if(port) {clearTimeout(timeout);resolve('http://127.0.0.1:'+port);}
    });
    child.once('error',reject);
    child.once('exit',()=>{clearTimeout(timeout);reject(Error('工作站启动失败'));});
  });
  const project=await api('action',{action:'project.create',name:'升级前的项目',pm:lead});
  const file=join(root,'Projects',project.id,'Shared','Workspace','test.txt');
  writeFileSync(file,'工作文件');
  assert.ok((await api('updates')).git,'服务尚未识别开发版 Git 更新');
  const pkg=join(upstream,'package.json');
  const [major,minor,patch]=VERSION.split(/[-+]/,1)[0].split('.');
  const version=[major,minor,Number(patch)+1].join('.');
  for(const sameVersion of [false,true]) {
    const before=await api('health');
    if(sameVersion) {
      appendFileSync(join(upstream,'server.mjs'),'\n// Same-version change\n');
      await api('action',{action:'update.configure',autoCheck:true});
    } else writeFileSync(pkg,JSON.stringify({...JSON.parse(read(pkg)),version}));
    const target=commit(sameVersion?'follow-up':'new version');
    const check=()=>api('action',{action:'update.check'});
    const plan=await check();
    assert.equal(plan.mode,'development');
    assert.equal(plan.git.branch,'dev');
    assert.equal(plan.git.upstream,'team/dev');
    assert.equal(plan.git.head,head);
    assert.equal(plan.git.target,target);
    assert.equal(plan.available,true,plan.blockedReason);
    assert.equal(plan.installVersion,version);
    const install={action:'update.install',version,confirmed:true,head,target};
    if(!sameVersion) {
      const previous=read(server);
      appendFileSync(server,'\n// Local edit\n');
      await api('action',install,409);
      assert.equal((await api('updates')).dirty,true);
      assert.match(read(server),/Local edit/);
      assert.equal(git(root,'rev-parse','HEAD'),head);
      assert.deepEqual(await api('health'),before);
      writeFileSync(server,previous);
      await check();
    }
    assert.ok((await api('action',install)).restarting);
    const backup=await waitForRestart(target);
    // Startup can race our first status request while Git is still fetching.
    let status=await api('updates');
    if(sameVersion) {
      const deadline=Date.now()+60000;
      while(!status.lastChecked && !status.error && Date.now()<deadline) {
        await delay(250);
        status=await api('updates');
      }
      assert.ok(status.autoCheck && status.lastChecked,status.error);
      assert.equal(status.available,false);
      assert.equal(status.git.target,target);
    }
    const after=await api('health');
    assert.notEqual(after.pid,before.pid);
    assert.equal(after.version,version);
    assert.equal(status.result.action,'git');
    assert.equal(status.result.fromCommit,head);
    assert.equal(status.result.toCommit,target);
    assert.equal(status.git.head,target,status.blockedReason);
    assert.equal(git(root,'rev-parse','HEAD'),target);
    assert.equal(git(root,'status','--porcelain'),'');
    assert.equal(dirname(backup),join(data,'Updates'));
    assert.match(basename(backup),/^git-[0-9a-f-]{36}$/);
    assert.deepEqual(JSON.parse(read(join(backup,'commits.json'))),{from:head,to:target});
    const db=new DatabaseSync(join(backup,'studio.sqlite'),{readOnly:true});
    try {assert.ok(db.prepare("SELECT 1 FROM records WHERE collection='projects' AND id=?").get(project.id));}
    finally {db.close();}
    assert.equal((await api('state')).projects[0].id,project.id);
    assert.equal(read(file),'工作文件');
    assert.equal(read(local),'ALAYA_TEST_MARKER=local');
    console.log('Git 拉取和重启通过',before.version,head.slice(0,8),'→',after.version,target.slice(0,8));
    head=target;
  }
  console.log('启动自动检查通过，项目、工作文件和本机配置已保留。');
} finally {
  if(child) execFileSync(process.execPath,[server,'--stop'],{...options,timeout:60000});
  assert.equal(realpathSync.native(base),base);
  rmSync(base,{recursive:true,maxRetries:6});
}

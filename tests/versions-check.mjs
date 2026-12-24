import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,realpath,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from '../server.mjs';
const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const root=await mkdtemp(join(await realpath(tmpdir()),'alaya-versions-'));
const release=Promise.withResolvers(),errors=[];
const app=createServer({dataDir:join(root,'.studio'),availability:()=>({codex:true}),agent:async({cwd,checkout,readOnly})=>{
  if(readOnly) return {text:JSON.stringify({action:'merge',content:'同时交付的版本 + 员工版'})};
  checkout({edit:['main.cs']});
  await writeFile(join(cwd,'main.cs'),'员工版');
  await release.promise;
  return {text:'完成'};
}});
let browser;
try {
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const act=(action,fields)=>app.studio.action({action,...fields});
  const p=act('project.create',{name:'测试工程',settings:{sharedWorkspace:true},pm:{name:'主持',engine:'codex'}});
  const w=act('worker.create',{projectId:p.id,name:'龙娘',role:'开发',engine:'codex'});
  const file=join(app.store.sharedWorkspace(p.id),'main.cs');
  await writeFile(file,'原版');
  const r=act('chat.send',{workerId:w.id,mode:'new',text:'更新代码'});
  browser=await chromium.launch({executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true,timeout:15000});
  const page=await browser.newPage({baseURL:'http://127.0.0.1:'+app.server.address().port,viewport:{width:1420,height:880}});
  page.setDefaultTimeout(8000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+app.server.address().port);
  await page.waitForSelector('#nav [data-id="tools"]');
  assert.equal(await page.locator('[data-id="versions"],[data-action^="version-"]').count(),0);
  assert.equal((await page.request.get('/versions.js')).status(),404);
  assert.equal((await page.request.get('/api/projects/'+p.id+'/versions')).status(),404);
  await writeFile(file,'同时交付的版本');
  release.resolve();
  for(let i=0;i<300 && app.store.get('runs',r.id).status==='running';i++) await delay(10);
  assert.equal(app.store.get('runs',r.id).status,'completed');
  assert.equal(await readFile(file,'utf8'),'同时交付的版本 + 员工版');
  await page.reload();
  await page.waitForSelector('#nav [data-id="tools"]');
  assert.equal(await page.getByText('版本管理',{exact:true}).count(),0);
  assert.deepEqual(errors,[]);
  console.log('已验证内部合并和隐藏入口');
} finally {
  release.resolve();
  try { await browser?.close(); }
  finally { await app.close(); }
  assert.equal(await realpath(root),root);
  await rm(root,{recursive:true,force:true});
}

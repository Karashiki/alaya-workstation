// Optional Playwright acceptance test. Only loopback servers and an empty bare Git repository.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from '../server.mjs';
import {lead} from './team.mjs';
const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH||'playwright');
const base=await mkdtemp(join(tmpdir(),'alaya-ui-sync-')), remote=join(base,'repo.git');
const repo='example/private',errors=[],apps=[];
const auto=process.argv.includes('--auto');
let stopped=false;
let browser;
async function device(name,source) {
  const app=createServer({dataDir:join(base,name),availability:()=>({codex:true}),agent:async({signal})=>{
    if(auto && source) {
      await new Promise(done=>signal.addEventListener('abort',done,{once:true}));
      stopped=true;
      signal.throwIfAborted();
    }
    return {text:'完成'};
  },syncOptions:{localRemotes:new Map([[repo,remote]]),pollMs:auto?4000:0}});
  apps.push(app);
  if(source) app.studio.action({action:'project.create',name:'山海记',pm:lead});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const page=await browser.newPage({viewport:{width:1366,height:870}});
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(90000);
  await page.goto('http://127.0.0.1:'+app.server.address().port);
  await page.locator('#workspace[aria-busy=false]').waitFor();
  const click=action=>page.locator('#dialog [data-action=sync-'+action+']').first().click();
  const field=name=>page.locator('#dialog [name='+name+']');
  const submit=async()=>{
    const response=page.waitForResponse(r=>r.url().endsWith('/api/action'));
    await page.locator('#sync-root button[type=submit]').click();
    const result=await response;
    if(!result.ok()) throw Error((await result.json()).error);
  };
  await page.locator('#project-sync').click();
  await click(source?'bind':'join');
  await field('repo').fill(repo);
  await field('deviceName').fill(name);
  return {app,page,click,field,submit};
}
try {
  execFileSync('git',['init','--quiet','--bare',remote],{windowsHide:true});
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const a=await device('公司',true);
  await a.field('confirmed').check();
  await a.submit();
  const key=await a.page.locator('#sync-key').inputValue();
  assert.equal(key.length,43);
  await a.click('open');
  if(auto) a.app.studio.action({action:'chat.send',workerId:a.app.store.rows('workers')[0].id,mode:'chat',text:'等候远程交接'});
  const b=await device('家里',false);
  await b.field('pairingKey').fill(key);
  await b.submit();
  await b.click('request');
  assert.equal(await b.field('mode').count(),3);
  assert.ok(await b.page.locator('input[value=wait]').isChecked());
  await b.page.locator('input[value=stop]').check();
  assert.ok(await b.field('confirmStop').isVisible());
  assert.ok(await b.field('confirmStop').evaluate(el=>el.required));
  if(process.env.ALAYA_SYNC_PREVIEW) await b.page.screenshot({path:process.env.ALAYA_SYNC_PREVIEW});
  if(auto) {
    await b.page.locator('input[value=wait]').check();
    await b.submit();
    await b.page.locator('#sync-overview').getByText(/使用设备已响应/).waitFor();
    assert.equal(stopped,false);
    await b.click('stop');
    await b.field('confirmStop').check();
    await b.submit();
  } else {
    await b.page.locator('input[value=queue]').check();
    await b.submit();
    await b.page.locator('#sync-controls [data-action=sync-cancel]').waitFor();
    await b.click('cancel');
    await b.click('request');
    await b.submit();
    await b.page.locator('#sync-controls [data-action=sync-cancel]').waitFor();
    await a.click('refresh');
    await a.page.locator('#sync-controls [data-action=sync-take]').waitFor();
    await b.click('refresh');
  }
  await b.page.locator('#sync-controls [data-action=sync-resume]').waitFor();
  if(auto) assert.equal(stopped,true);
  assert.equal(b.app.store.rows('projects')[0].name,'山海记');
  assert.equal(b.app.sync.state().projects[0].phase,'active');
  assert.equal(a.app.sync.state().projects[0].readOnly,true);
  await b.click('resume');
  await b.page.locator('#sync-controls [data-action=sync-resume]').waitFor({state:'detached'});
  assert.equal(b.app.sync.state().projects[0].holdQueue,false);
  assert.deepEqual(errors,[]);
  console.log('Browser sync round trip passed');
} catch(err) {
  if(errors.length) console.error(errors);
  throw err;
} finally {
  await browser?.close();
  await Promise.all(apps.map(a=>a.close()));
  await rm(base,{recursive:true,force:true,maxRetries:3});
}


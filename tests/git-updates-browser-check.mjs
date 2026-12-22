// Optional Playwright UI regression. The browser only sees local assets and
// mocked responses. The real Git / restart flow lives in git-updates-check.mjs.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {VERSION as version} from '../version.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const browser=await chromium.launch({headless:true,chromiumSandbox:true,executablePath:process.env.ALAYA_BROWSER});
try {
  const page=await browser.newPage({viewport:{width:360,height:760}});
  page.setDefaultTimeout(10000);
  const errors=[],actions=[],head='a'.repeat(40),target='b'.repeat(40);
  page.on('pageerror',err=>errors.push(err.message));
  const state={version,history:[],instance:'one',mode:'development',autoCheck:false,
    git:{branch:'dev',upstream:'origin/<script>dev</script>',head,target:''}};
  let polls=0, pollsAtReload, stale=true;
  await page.route('**/*',route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(path==='/api/updates') {
      if(state.instance==='two' && ++polls===3) {
        state.git={...state.git,head:target,target:''};
        state.result={action:'git',ok:true,toVersion:version,fromCommit:head,toCommit:target,finishedAt:new Date().toISOString()};
      }
      return route.fulfill({json:state});
    }
    if(path==='/api/action') {
      const data=req.postDataJSON();
      actions.push(data);
      if(data.action==='update.configure') state.autoCheck=data.autoCheck;
      if(data.action==='update.check') {
        Object.assign(state,{available:true,error:'',installVersion:version,lastChecked:new Date().toISOString()});
        Object.assign(state.git,{target,behind:1});
      }
      if(data.action==='update.install') {
        if(stale) {
          stale=false;
          state.error='上游提交已变化，请重新检查更新';
          return route.fulfill({status:409,json:{error:state.error}});
        }
        Object.assign(state,{instance:'two',available:false});
        return route.fulfill({json:{restarting:true}});
      }
      return route.fulfill({json:state});
    }
    if(path==='/api/state') return route.fulfill({json:{projects:[]}});
    if(path==='/' && state.instance==='two') pollsAtReload=polls;
    if(path==='/' || /^\/[a-z.-]+$/.test(path)) return route.fulfill({
      path:join(import.meta.dirname,'..','public',path==='/'?'index.html':path.slice(1))});
    return route.abort();
  });
  await page.goto('http://127.0.0.1/');
  await page.locator('#studio-settings').click();
  const panel=page.locator('#update-root'),button=op=>panel.locator('[data-action=update-'+op+']');
  const submit=()=>panel.locator('[type=submit]').click();
  await panel.locator('[name=autoCheck]').check();
  assert.ok(await button('check').isDisabled());
  assert.equal(await panel.locator('script,[name=repo],[name=channel],[data-action=update-rollback]').count(),0);
  await submit();
  await panel.getByText('已保存更新设置。').waitFor();
  assert.deepEqual(actions.shift(),{action:'update.configure',autoCheck:true});
  state.dirty=true;
  await button('check').click();
  await button('install').waitFor();
  assert.ok(await button('install').isDisabled());
  state.dirty=false;
  await button('check').click();
  await button('install').click();
  assert.ok((await panel.innerText()).includes(target));
  assert.ok(await page.locator('#dialog').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await submit();
  await panel.getByText('上游提交已变化，请重新检查更新').waitFor();
  assert.equal(await button('install').count(),0);
  await button('check').click();
  await button('install').click();
  await submit();
  await panel.getByText(/Git 更新 .*已完成/).waitFor();
  assert.equal(pollsAtReload,3);
  assert.deepEqual(actions.at(-1),{action:'update.install',version,confirmed:true,head,target});
  assert.deepEqual(errors,[]);
  console.log('通过开发版 Git 设置、未提交修改拦截、同版本提交确认与重启结果检查');
} finally {await browser.close();}

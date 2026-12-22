// Optional browser integration. The catalog, worker settings and local HTTP
// transport are real. No external model or installed CLI participates.
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {createServer as httpServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {providerCatalog} from '../providers.mjs';
import {createServer} from '../server.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const root=await realpath(tmpdir());
const dataDir=await mkdtemp(join(root,'alaya-providers-'));
const upstream=httpServer((req,res)=>{
  assert.equal(req.method,'GET');
  assert.equal(req.url,'/v1/models');
  assert.equal(req.headers.authorization,undefined);
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({data:[{id:'team/example:8b'},{id:'anthropic/claude-test'},{id:'openrouter/auto'}]}));
});
const providers=providerCatalog('https://api.deepseek.com');
const availability=()=>Object.fromEntries(providers.map(p=>[p.cli.engine,true]));
const app=createServer({dataDir,availability,agent:async()=>({text:'完成'})});
let browser;
try {
  await new Promise(done=>upstream.listen(0,'127.0.0.1',done));
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  const url='http://127.0.0.1:'+upstream.address().port+'/v1';
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1350,height:900}});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  page.setDefaultTimeout(8000);
  const dialog=page.locator('dialog[open]');
  const field=name=>dialog.locator('[name="'+name+'"]');
  const click=action=>page.locator('[data-action="'+action+'"]').first().click();
  const submit=()=>dialog.locator('button[type=submit]').click();
  const save=async()=>{
    await submit();
    await dialog.waitFor({state:'hidden'});
  };
  const snapshot=async name=>{
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'表单溢出 '+name);
    if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,name+'.png')});
  };
  await page.goto('http://localhost:'+app.server.address().port);
  await page.locator('.first-project').waitFor();
  await click('project-new');
  await field('name').fill('供应商验证');
  await submit();
  await field('pmName').fill('主持');
  assert.equal(await field('provider').inputValue(),'deepseek');
  assert.equal(await field('engine').inputValue(),'deepseek');
  await field('provider').selectOption('custom');
  await field('providerName').fill('工作室模型');
  await field('baseUrl').fill(url);
  await click('deepseek-test');
  await dialog.locator('output.success').waitFor();
  assert.equal(await field('model').locator('optgroup option').count(),1);
  await field('model').selectOption('team/example:8b');
  await snapshot('provider-pm');
  await save();
  const staff=()=>app.studio.state().workers;
  assert.equal(staff()[0].deepseek.providerName,'工作室模型');
  assert.equal(staff()[0].model,'team/example:8b');
  await page.locator('.worker-profile').filter({hasText:'工作室模型'}).waitFor();
  await click('worker-configure');
  const warning=dialog.locator('.provider-warning');
  assert.ok(await warning.isHidden());
  await field('engine').selectOption('custom-cli');
  assert.match(await warning.innerText(),/清除.*工作室模型.*密钥/);
  assert.equal(await field('apiKey').count(),0);
  await field('provider').selectOption('ollama');
  await field('engine').selectOption('ollama-api');
  assert.equal(await field('baseUrl').inputValue(),'http://127.0.0.1:11434/v1');
  assert.ok(await warning.isVisible());
  await field('provider').selectOption('custom');
  assert.ok(await warning.isHidden());
  assert.equal(await field('baseUrl').inputValue(),url);
  await click('modal-close');

  await click('worker-new');
  await field('name').fill('程序');
  assert.equal(await field('provider').locator('option').count(),providers.length);
  for(const p of providers) {
    await field('provider').selectOption(p.id);
    for(const driver of [p.cli,p.api]) {
      await field('engine').selectOption(driver.engine);
      assert.equal(await field('apiKey').count(),Number(driver===p.api));
      assert.equal(await field('model').locator('option').filter({hasText:/claude|anthropic/i}).count(),0);
      if(driver===p.api) assert.equal(await field('baseUrl').inputValue(),driver.baseUrl);
      if(driver.workspace && !['codex','gemini'].includes(driver.engine)) {
        assert.equal(await field('cliWorkspace').isChecked(),false);
      }
    }
  }
  await field('apiKey').fill('discard-on-change');
  await field('provider').selectOption('qwen');
  assert.equal(await field('apiKey').inputValue(),'');
  await field('engine').selectOption('qwen-cli');
  await field('model').selectOption('qwen4-max');
  await field('cliWorkspace').check();
  await snapshot('provider-cli');
  await save();
  assert.equal(staff()[1].engine,'qwen-cli');
  assert.equal(staff()[1].model,'qwen4-max');
  assert.equal(staff()[1].cliWorkspace,true);
  await page.locator('#nav [data-id=tasks]').click();
  await click('task-manual');
  await field('title').fill('运行检查');
  await field('brief').fill('检查读写权限');
  await field('item-worker').selectOption(staff()[1].id);
  await field('item-kind').selectOption('shared');
  await field('item-brief').fill('检查工程目录');
  await save();
  await page.locator('#nav [data-id=workers]').click();
  await click('worker-configure');
  assert.equal(await field('provider').inputValue(),'qwen');
  assert.equal(await field('engine').inputValue(),'qwen-cli');
  assert.equal(await field('cliWorkspace').isChecked(),true);
  await field('engine').selectOption('qwen-api');
  await field('provider').selectOption('lmstudio');
  await field('baseUrl').fill(url);
  await field('modelId').fill('anthropic/claude-test');
  await submit();
  await dialog.locator('.form-error').filter({hasText:'不在工作站支持范围'}).waitFor();
  assert.equal(staff()[1].engine,'qwen-cli');
  await field('modelId').fill('local/model:8b');
  await page.setViewportSize({width:320,height:820});
  await snapshot('provider-local');
  await save();
  assert.equal(staff()[1].engine,'lmstudio-api');
  assert.equal(staff()[1].model,'local/model:8b');
  assert.equal(staff()[1].deepseek.configured,true);
  assert.equal(JSON.stringify(staff()).includes('discard-on-change'),false);
  await click('worker-configure');
  assert.equal(await field('modelId').inputValue(),'local/model:8b');
  await click('deepseek-test');
  await dialog.locator('output').filter({hasText:'目录未列出'}).waitFor();
  await field('model').selectOption('team/example:8b');
  await field('baseUrl').fill(url+'/other');
  assert.equal(await field('model').locator('optgroup').count(),0);
  assert.equal(await field('modelId').inputValue(),'team/example:8b');
  assert.deepEqual(errors,[]);
  console.log('通过供应商、API / CLI 切换、创建项目和员工、模型发现及排除、手动输入、本地服务和窄屏检查。');
} finally {
  if(browser) await browser.close();
  await app.close();
  await new Promise(done=>upstream.close(done));
  const actual=await realpath(dataDir);
  if(dirname(actual)===root && basename(actual).startsWith('alaya-providers-')) await rm(actual,{recursive:true,force:true});
}

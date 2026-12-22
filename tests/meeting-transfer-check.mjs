// Exercise the real room controls with a failed assessment and a replacement hired mid-meeting.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createServer} from '../server.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const temp=await realpath(tmpdir());
const dataDir=await mkdtemp(join(temp,'alaya-transfer-'));
const releasePlan=Promise.withResolvers(), releaseCode=Promise.withResolvers();
const reply=value=>({text:JSON.stringify(value)});
const successor=[], programming=[];
let browser, planner, developer, brief, plans=0, checks=0;
const app=createServer({dataDir,availability:()=>({codex:true,gemini:true,deepseek:false}),
  agent:async args=>{
    const schema=args.outputSchema?.properties;
    if(schema?.changes) {
      if(++checks===1) throw new Error('模拟主持人连接超时');
      return reply({summary:'保留现有顺序。',changes:[]});
    }
    if(schema?.action) {
      const first=++plans===1;
      return reply({title:'章节开发',action:first?'dispatch':'deliver',deliveryType:'conversation',
        summary:first?'策划与程序并行。':'提交验收。',artifactIds:[],reviewerIds:[],
        assignments:first?[
          {workerId:planner.id,kind:'work',instruction:'阅读附件并编写章节策划。',artifactIds:[brief.id]},
          {workerId:developer.id,kind:'work',instruction:'开发章节原型。',artifactIds:[]}
        ]:[]});
    }
    if(args.workerId===developer.id) {
      programming.push(args);
      await releaseCode.promise;
      return {text:'原型完成。'};
    }
    if(args.workerId===planner.id) {
      await releasePlan.promise;
      throw new Error('Gemini 没有返回文字。');
    }
    successor.push(args);
    return {text:'新版章节策划已交付。'};
  }});
try {
  const act=(action,fields)=>app.studio.action({action,...fields});
  const {id:projectId}=act('project.create',{name:'交接演练',pm:{name:'主持人',engine:'codex'}});
  planner=act('worker.create',{projectId,name:'哈基米',role:'策划',engine:'gemini'});
  developer=act('worker.create',{projectId,name:'程序',role:'开发',engine:'codex'});
  brief=act('project.attach',{projectId,name:'章节.txt',contentBase64:Buffer.from('第一章').toString('base64')});
  const {id:meetingId}=act('meeting.open',{projectId,text:'一起完成第一章。',artifactIds:[brief.id]});
  const room=()=>app.store.get('meetings',meetingId);
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1366,height:900}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(12000);
  const dialog=page.locator('dialog[open]');
  const step=name=>page.locator('.room-step').filter({hasText:name});
  const transfer=name=>step(name).getByRole('button',{name:'转交'});
  const reassess=page.getByRole('button',{name:'重新处理'});
  const draft='这条草稿暂不发送。';
  async function post(button,action) {
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/api/action') && r.request().postDataJSON().action===action),
      button.click()
    ]);
    const result=await response.json();
    assert.equal(response.status(),200,result.error);
    await page.waitForFunction(()=>!busyActions.size);
    return result;
  }
  async function draftIntact() {
    assert.equal(await page.inputValue('#room-text'),draft);
    await page.locator('.draft-file').getByText('未发送.txt').waitFor();
    assert.ok(!app.store.rows('artifacts').some(a=>a.name==='未发送.txt'));
  }
  // Reloading static assets while a previous server is still finishing its
  // jobs must not expose buttons backed by unsupported endpoints.
  await page.route('**/api/state',async route=>{
    const response=await route.fetch();
    const state=await response.json();
    delete state.capabilities;
    await route.fulfill({response,json:state});
  });
  await page.goto('http://localhost:'+app.server.address().port);
  await page.getByText(/当前服务仍是旧版/).waitFor();
  assert.equal(await transfer('哈基米').count(),0);
  await page.unroute('**/api/state');
  await page.reload();
  await step('哈基米').getByText('进行中').waitFor();
  const change='第一章的顺序保持不变。';
  await page.fill('#room-text',change);
  await post(page.locator('.room-composer [type=submit]'),'meeting.say');
  await reassess.waitFor();
  await step('主持人判断').getByText('判断未完成').waitFor();
  assert.equal(room().status,'working');
  await page.fill('#room-text',draft);
  await page.locator('.room-composer input[type=file]').setInputFiles({
    name:'未发送.txt',mimeType:'text/plain',buffer:Buffer.from('草稿')
  });
  await post(reassess,'meeting.reassess');
  await page.locator('.room-pending').waitFor({state:'hidden'});
  assert.equal(checks,2);
  assert.equal(room().entries.filter(e=>e.role==='user' && e.text===change).length,1);
  await draftIntact();
  await transfer('程序').click();
  await dialog.getByText(/恢复到本步骤开始前/).waitFor();
  await dialog.getByRole('button',{name:'取消'}).click();
  releasePlan.resolve();
  await step('哈基米').getByText('失败',{exact:true}).waitFor();
  await transfer('哈基米').waitFor();
  assert.equal(programming[0].signal.aborted,false);
  await page.locator('#nav [data-id=workers]').click();
  await page.locator('[data-action=worker-new]').click();
  await dialog.locator('[name=name]').fill('WX');
  await dialog.locator('[name=templateId]').selectOption('');
  await dialog.locator('[name=role]').fill('接替章节策划');
  const wx=await post(dialog.locator('[type=submit]'),'worker.create');
  releaseCode.resolve();
  await page.locator('#nav [data-id=meetings]').click();
  await step('程序').getByText('已完成').waitFor();
  assert.equal(await transfer('程序').count(),0);
  await page.setViewportSize({width:320,height:720});
  await transfer('哈基米').click();
  const select=dialog.locator('[name=workerId]');
  assert.equal(await select.inputValue(),'');
  assert.equal(await select.locator('option[value="'+planner.id+'"]').count(),0);
  await select.selectOption(wx.id);
  await dialog.getByText('随分工转交的附件（1）').waitFor();
  for(const width of [320,601,1366]) {
    await page.setViewportSize({width,height:800});
    assert.ok(await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('dialog,.room-side-body,.room-step')]
      .every(el=>el.scrollWidth-el.clientWidth<=1)),'出现水平溢出 '+width);
  }
  await post(dialog.getByRole('button',{name:'确认转交'}),'meeting.transfer');
  await page.locator('[data-action=room-accept]').waitFor();
  await page.locator('.room-entry').getByText(/WX 已接手 哈基米 的分工并开工/).waitFor();
  assert.equal(successor.length,1);
  assert.equal(successor[0].workerId,wx.id);
  assert.match(successor[0].prompt,/章节\.txt/);
  assert.equal(programming.length,1);
  assert.equal(await page.locator('[data-action=room-transfer]').count(),0);
  await draftIntact();
  assert.deepEqual(errors,[]);
  console.log('通过判断失败后重新处理、临时添加员工、失败任务转交、附件交接、草稿保留及窄屏检查。');
} finally {
  releasePlan.resolve();
  releaseCode.resolve();
  if(browser) await browser.close();
  await app.close();
  const actual=await realpath(dataDir);
  if(dirname(actual)===temp && basename(actual).startsWith('alaya-transfer-')) await rm(actual,{recursive:true,force:true});
}

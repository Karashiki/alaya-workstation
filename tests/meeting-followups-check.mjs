// Browser regression for changing one live assignment while another keeps running.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createServer } from '../server.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const temp=await realpath(tmpdir());
const dataDir=await mkdtemp(join(temp,'alaya-followups-'));
const decide=Promise.withResolvers(), exitOld=Promise.withResolvers(), finish=Promise.withResolvers();
const calls=[], covers=[], logins=[];
const reply=value=>({text:JSON.stringify(value)});
const change='封面换成蓝色，登录照旧。';
let artist, developer, original, plans=0, browser;
const app=createServer({dataDir,availability:()=>({codex:true,gemini:true,deepseek:false}),
  agent:async({workerId,signal,outputSchema,readOnly,prompt})=>{
    const schema=outputSchema?.properties;
    calls.push({workerId,readOnly,prompt});
    if(schema?.changes) {
      await decide.promise;
      return reply({summary:'只调整封面颜色。',changes:[
        {runId:original.id,action:'update',instruction:'制作蓝色封面。',artifactIds:[]}
      ]});
    }
    if(schema?.action) {
      const first=++plans===1;
      return reply({
        title:'封面与登录',action:first?'dispatch':'deliver',deliveryType:'conversation',
        summary:first?'美术负责封面，程序负责登录。':'蓝色封面和登录流程已完成。',
        assignments:first?[
          {workerId:artist.id,kind:'work',instruction:'制作红色封面。',artifactIds:[]},
          {workerId:developer.id,kind:'work',instruction:'实现登录。',artifactIds:[]}
        ]:[],artifactIds:[],reviewerIds:[]
      });
    }
    if(workerId===artist.id) {
      covers.push({signal,prompt});
      // The original worker has no steering support and replies late despite
      // the abort. Its result must not replace the corrected assignment.
      if(covers.length===1) {
        await exitOld.promise;
        return {text:'红色封面已完成。'};
      }
      await finish.promise;
      return {text:'蓝色封面已完成。'};
    }
    logins.push({workerId,signal});
    await finish.promise;
    return {text:'登录已完成。'};
  }});
try {
  const p=app.studio.action({action:'project.create',name:'协作测试',pm:{name:'主持人',engine:'codex'}});
  const hire=name=>app.studio.action({action:'worker.create',projectId:p.id,name,role:name,engine:'codex'});
  artist=hire('美术');
  developer=hire('程序');
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1366,height:900}});
  page.setDefaultTimeout(12000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const progress=page.getByRole('button',{name:'查看进度'});
  const submit=page.locator('.room-composer [type=submit]');
  const step=run=>page.locator('.room-step[data-run="'+run.id+'"]');
  const runs=()=>app.store.rows('runs');
  async function send(button,action='meeting.say') {
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/api/action') && r.request().postDataJSON().action===action),
      button.click()
    ]);
    const result=await response.json();
    assert.equal(response.status(),200,result.error);
    await page.waitForFunction(()=>!busyActions.size);
    return result;
  }
  async function checkLayout() {
    for(const width of [320,601,921,1366]) {
      await page.setViewportSize({width,height:width===1366?900:720});
      const overflow=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll(
        '.room-session,.room-tools,.room-composer,.room-entry,.room-side-body'
      )].some(el=>el.scrollWidth>el.clientWidth+1));
      assert.equal(overflow,false,'会议室出现水平溢出 '+width);
      assert.ok(await submit.evaluate(el=>el.getBoundingClientRect().bottom<=
        el.closest('.room-session').getBoundingClientRect().bottom+1),'发送按钮被裁切 '+width);
    }
  }
  await page.goto('http://localhost:'+app.server.address().port);
  await page.fill('#room-text','制作红色封面，同时实现登录。');
  const opened=await send(submit,'meeting.open');
  const room=()=>app.store.get('meetings',opened.id);
  await page.locator('.room-step').filter({hasText:'制作红色封面'}).getByText('进行中').waitFor();
  await page.locator('.room-step').filter({hasText:'实现登录'}).getByText('进行中').waitFor();
  original=runs().find(r=>r.workerId===artist.id);
  const login=runs().find(r=>r.workerId===developer.id);
  assert.equal(calls.length,3);

  // Checking progress keeps the current input, including its local preview.
  await page.fill('#room-text',change);
  await page.locator('.room-composer input[type=file]').setInputFiles({
    name:'留在草稿.txt',mimeType:'text/plain',buffer:Buffer.from('draft')
  });
  const before=room();
  await send(progress);
  assert.equal(room().revision,before.revision);
  assert.deepEqual(room().activeRunIds,before.activeRunIds);
  assert.equal(calls.length,3);
  assert.equal(app.store.rows('artifacts').length,0);
  assert.equal(await page.inputValue('#room-text'),change);
  await page.locator('.draft-file').getByText('留在草稿.txt').waitFor();
  await page.locator('.room-entry.from-user').getByText('进度如何？').waitFor();
  await page.locator('.room-entry').filter({hasText:'系统'}).filter({hasText:'美术'}).filter({hasText:'程序'}).waitFor();
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'meeting-progress.png')});
  await checkLayout();
  await page.locator('[data-action=attachment-remove]').click();
  await send(submit);
  await page.locator('.room-entry.from-user').filter({hasText:change}).getByText(/正在判断影响/).waitFor();
  await page.locator('.room-step').getByText('主持人判断（只读）').waitFor();
  assert.equal(room().status,'working');
  assert.equal(calls.at(-1).readOnly,true);
  assert.equal(calls.at(-1).workerId,p.pmId);
  assert.ok(calls.at(-1).prompt.includes(original.id));
  assert.equal(covers[0].signal.aborted,false);
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'meeting-assessing.png')});
  decide.resolve();
  await step(original).getByText('正在停止').waitFor();
  assert.ok(covers[0].signal.aborted);
  assert.equal(covers.length,1);
  await step(login).getByText('进行中').waitFor();
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'meeting-stopping.png')});
  exitOld.resolve();
  await step(original).getByText('已替换').waitFor();
  await page.locator('.room-step').filter({hasText:'制作蓝色封面'}).getByText('进行中').waitFor();
  await page.locator('.room-entry').getByText('美术 已按新要求重新开工。').waitFor();
  assert.equal(await step(original).locator('button').count(),0);
  assert.equal(covers.length,2);
  assert.ok(covers[1].prompt.includes('蓝色封面'));
  assert.equal(logins.length,1);
  assert.equal(logins[0].workerId,developer.id);
  assert.equal(logins[0].signal.aborted,false);
  await step(login).getByText('进行中').waitFor();
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'meeting-replaced.png')});
  await checkLayout();
  finish.resolve();
  const accept=page.locator('[data-action=room-accept]');
  await accept.waitFor();
  assert.equal(await page.locator('.room-pending').count(),0);
  const results=room().entries.filter(e=>e.role==='worker' && !e.superseded).map(e=>e.text);
  assert.deepEqual(results.sort(),['蓝色封面已完成。','登录已完成。'].sort());
  const review=room(), count=calls.length;
  await send(progress);
  assert.equal(room().revision,review.revision);
  assert.equal(room().status,'review');
  assert.equal(calls.length,count);
  await checkLayout();
  await send(accept,'meeting.accept');
  assert.equal(room().status,'completed');
  assert.equal(await progress.count(),0);
  assert.deepEqual(errors,[]);
  console.log('通过会议进度查询、草稿保留、影响判断、仅替换冲突分工、验收及窄屏检查。');
} finally {
  decide.resolve();
  exitOld.resolve();
  finish.resolve();
  if(browser) await browser.close();
  await app.close();
  const actual=await realpath(dataDir);
  if(dirname(actual)===temp && basename(actual).startsWith('alaya-followups-')) await rm(actual,{recursive:true,force:true});
}

// Optional browser regression with an isolated real workstation and deterministic employees.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { createServer } from '../server.mjs';

const { chromium }=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const temp=await realpath(tmpdir());
const dataDir=await mkdtemp(join(temp,'alaya-desk-check-'));
const steered=[], started=[];
let program, artist, rounds=0, active=0, peak=0, enabled=true;
const app=createServer({dataDir,availability:()=>({codex:enabled,gemini:true,deepseek:false}),
  agent:async({workerId,prompt,outputSchema,readOnly,onSteer,signal,cwd})=>{
    if(readOnly) return {text:JSON.stringify({mode:'choose',confidence:0.5})};
    if(outputSchema?.properties?.action) {
      const first=++rounds%2===1;
      return {text:JSON.stringify({
        action:first?'dispatch':'deliver',deliveryType:'conversation',title:'界面设计协助',
        summary:first?'请美术给出背景建议。':'建议绘制低饱和度的背景。',
        assignments:first?[{kind:'work',workerId:artist.id,instruction:'给出背景建议',artifactIds:[]}]:[],
        artifactIds:[],reviewerIds:[]
      })};
    }
    if(workerId===artist.id) return {text:'角色背景可以使用蓝色。'};
    assert.equal(workerId,program.id);
    peak=Math.max(peak,++active);
    try {
      started.push(prompt);
      if(prompt.endsWith('制作登录界面') && started.length===1) {
        onSteer(async value=>{steered.push(value);return true;});
        await new Promise(done=>signal.addEventListener('abort',done,{once:true}));
        signal.throwIfAborted();
      }
      if(prompt.endsWith('开发人物菜单')) return {text:'需要专业协助。<support-request>请美术建议角色背景配色。</support-request>'};
      await writeFile(join(cwd,'交付.md'),'测试版本 '+started.length);
      return {text:'已完成修改 '+started.length};
    } finally { active--; }
  }});
let browser;
try {
  const project=app.studio.action({action:'project.create',name:'游戏',pm:{name:'制作人',engine:'codex'}});
  const add=(name,role,engine)=>app.studio.action({action:'worker.create',projectId:project.id,name,role,engine});
  program=add('张三','游戏程序','codex');
  artist=add('美术','场景设计','gemini');
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1366,height:900}});
  page.setDefaultTimeout(12000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const button=(action,scope=page)=>scope.locator('[data-action="'+action+'"]').first();
  const dialog=page.locator('#dialog[open]');
  const close=()=>button('modal-close',dialog).click();
  const action=async(name,trigger)=>{
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/api/action') && r.request().postDataJSON().action===name),
      trigger()
    ]);
    const json=await response.json();
    assert.ok(response.ok(),name+' '+(json.error||response.status()));
    await page.waitForFunction(()=>!busyActions.size);
    return json;
  };
  const send=async(text,mode)=>{
    if(mode) await page.selectOption('#cv-mode',mode);
    await page.fill('#chat-text',text);
    return action('chat.send',()=>page.locator('form[data-form=chat] [type=submit]').click());
  };
  const run=id=>app.store.get('runs',id);
  const task=id=>app.store.get('tasks',id);
  await page.goto('http://localhost:'+app.server.address().port);
  await page.locator('#nav [data-id=workers]').click();
  await page.locator('.worker[data-id="'+program.id+'"]').click();

  const a=await send('制作登录界面','new');
  assert.ok(await page.isEnabled('#chat-text'));
  await send('加入验证码','append:'+a.taskId);
  assert.deepEqual(steered,['加入验证码']);
  const b=await send('加载动画','new');
  const c=await send('制作片头','new');
  const change=await send('改用水彩','append:'+b.taskId);
  await action('message.withdraw',()=>button('cv-withdraw').click());
  assert.equal(app.store.get('messages',change.messageId).delivery,'withdrawn');
  await button('cv-queue').click();
  await action('run.top',()=>button('cv-top',dialog).click());
  assert.ok(run(c.id).queueOrder<run(b.id).queueOrder);
  await action('run.cancel',()=>dialog.locator('[data-action=cv-cancel][data-id="'+b.id+'"]').click());
  await action('run.pause',()=>dialog.locator('[data-action=cv-pause][data-id="'+a.id+'"]').click());
  await button('cv-resume',dialog).waitFor();
  await action('run.resume',()=>button('cv-resume',dialog).click());
  await close();
  await page.locator('[data-action=cv-accept][data-id="'+a.taskId+'"]').waitFor();
  assert.equal(peak,1);
  assert.ok(started[1].includes('制作片头'));
  assert.ok(started[2].includes('加入验证码'));
  assert.equal(run(b.id).status,'cancelled');
  await action('task.complete',()=>page.locator('[data-action=cv-accept][data-id="'+a.taskId+'"]').click());
  assert.ok(task(a.taskId).archivedAt);
  await button('cv-history').click();
  await dialog.locator('[data-id=archive]').click();
  await page.fill('#cv-query','登录界面');
  await page.fill('#cv-day',await page.evaluate(()=>new Date().toLocaleDateString('sv-SE')));
  assert.equal(await dialog.locator('.cv-result').count(),1);
  await button('cv-detail',dialog).click();
  await dialog.getByText('交付文件',{exact:true}).waitFor();
  await action('task.resume',()=>button('cv-reopen',dialog).click());
  assert.equal(await page.inputValue('#cv-mode'),'append:'+a.taskId);
  await action('task.cancel',()=>button('cv-cancel-task').click());
  assert.equal(task(a.taskId).status,'cancelled');
  assert.equal(await page.inputValue('#cv-mode'),'auto');
  await action('task.resume',()=>page.locator('[data-action=cv-reopen][data-id="'+a.taskId+'"]').click());
  await send('再增大字号');
  await button('cv-history').click();
  await page.fill('#cv-query','再增大字号');
  await button('cv-quote',dialog).click();
  const quoted=await send('改为两倍');
  assert.equal(quoted.taskId,a.taskId);
  assert.ok(quoted.quoteId);
  await send('这些都可以再细化');
  await dialog.locator('input[value=chat]').check();
  await action('chat.send',()=>dialog.locator('[type=submit]').click());
  assert.equal(app.store.rows('runs').at(-1).kind,'chat');

  const d=await send('开发人物菜单','new');
  await button('approve').waitFor();
  assert.equal(rounds,0);
  await action('approval.resolve',()=>button('approve').click());
  await page.locator('[data-action=cv-accept][data-id="'+d.taskId+'"]').waitFor();
  assert.equal(task(d.taskId).ownerId,program.id);
  assert.equal(task(d.taskId).mode,'assisted');
  assert.equal(rounds,2);
  await page.locator('[data-action=cv-support][data-id="'+a.taskId+'"]').first().click();
  await dialog.locator('[name=description]').fill('需要背景配色');
  await action('support.request',()=>dialog.locator('[type=submit]').click());
  assert.equal(await page.locator('[data-action=cv-cancel-task][data-id="'+a.taskId+'"]').count(),0);
  await action('approval.resolve',()=>button('reject').click());
  assert.equal(rounds,2);
  await page.locator('.worker[data-id="'+project.pmId+'"]').click();
  await send('制作背包界面','new');
  const managed=app.store.rows('tasks').find(t=>t.mode==='managed');
  assert.equal(managed.ownerId,project.pmId);
  const accept=page.locator('[data-action=cv-accept][data-id="'+managed.id+'"]');
  await accept.waitFor();
  await action('task.complete',()=>accept.click());
  assert.ok(task(managed.id).archivedAt);
  assert.equal(rounds,4);
  await page.locator('#nav [data-id=tasks]').click();
  await page.locator('.rows [data-action=task-open][data-id="'+a.taskId+'"]').click();
  await button('cv-detail').click();
  await dialog.locator('#cv-detail').waitFor();
  assert.equal(await page.locator('.worker.current').getAttribute('data-id'),program.id);
  await close();
  await send('请美术协助片头配色','collaborate:'+c.taskId);
  await page.locator('[data-action=cv-accept][data-id="'+c.taskId+'"]').waitFor();
  assert.equal(task(c.taskId).ownerId,program.id);
  assert.equal(task(c.taskId).mode,'assisted');
  assert.equal(rounds,6);
  for(const width of [1366,1001,980,791,610,560,390,320]) {
    await page.setViewportSize({width,height:860});
    const overflow=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('.chat-column,.cv-current,.cv-composer,.cv-stream')].map(el=>el.scrollWidth-el.clientWidth));
    assert.ok(Math.max(...overflow)<=1,'页面溢出 '+width+' '+overflow);
  }
  enabled=false;
  await page.reload();
  await page.waitForSelector('#chat-text:disabled');
  await button('cv-history').click();
  await dialog.locator('.cv-result').first().waitFor();
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  assert.deepEqual(errors,[]);
  console.log('工位测试通过，涵盖追加和撤回、队列与暂停、归档和检索、引用、歧义选择、协作审批、停用及窄屏布局。');
} finally {
  if(browser) await browser.close();
  await app.close();
  const actual=await realpath(dataDir);
  if(dirname(actual)===temp && basename(actual).startsWith('alaya-desk-check-')) await rm(actual,{recursive:true,force:true});
}

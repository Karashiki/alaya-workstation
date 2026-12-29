// Run against a new temporary server. Neither real employee drivers nor the
// user's running workstation participate in this browser check.
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createServer} from '../server.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const root=await realpath(tmpdir()),dataDir=await mkdtemp(join(root,'alaya-runtime-'));
const browserEnv={...process.env};
Object.assign(process.env,{HOME:dataDir,USERPROFILE:dataDir,CODEX_HOME:dataDir,
  AGY_BIN:join(dataDir,'no-agy'),CODEX_BIN:join(dataDir,'no-codex')});
await writeFile(join(dataDir,'models_cache.json'),JSON.stringify({models:[{slug:'fixture'}]}));
const review=Promise.withResolvers(), code=Promise.withResolvers();
const desktopDecisions=[];
let browser, tester, developer, codeSignal;
const app=createServer({dataDir,availability:()=>({codex:true,gemini:true,deepseek:false}),
  agent:async args=>{
    if(args.outputSchema?.properties?.action) {
      const assign=(w,instruction)=>({workerId:w.id,kind:'work',instruction,artifactIds:[]});
      return {text:JSON.stringify({title:'执行设置验证',summary:'开发和测试同时进行',action:'dispatch',
        deliveryType:'conversation',artifactIds:[],reviewerIds:[],
        assignments:[assign(tester,'验证首关'),assign(developer,'开发下一关')]})};
    }
    if(args.workerId===tester.id) {
      await review.promise;
      throw Object.assign(new Error('需要工具确认'),{code:'permission',permissionDenied:true});
    }
    assert.equal(args.workerId,developer.id);
    if(args.prompt.includes('验证记事本授权')) {
      const target={app:'notepad.exe',name:'记事本'};
      desktopDecisions.push(await args.approveComputerUse(target));
      desktopDecisions.push(await args.approveComputerUse(target));
      return {text:'同轮两次电脑操作已核对。'};
    }
    codeSignal=args.signal;
    await code.promise;
    args.onTiming({warm:true,readyMs:7,firstTokenMs:820,firstTextMs:1500,toolCount:1,toolMs:240,turnMs:2400});
    return {text:'下一关已开发完成。'};
  }});
try {
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  browser=await chromium.launch({headless:true,env:browserEnv,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1366,height:900}});
  page.setDefaultTimeout(18000);
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  const dialog=page.locator('dialog[open]');
  const field=key=>dialog.locator(`[name="${key}"]`);
  const submit=dialog.locator('[type=submit]');
  const click=key=>page.locator(`#workspace [data-action="${key}"]`).first().click();
  const nav=tab=>page.locator(`#nav [data-id="${tab}"]`).click();
  const name=field('name'), engine=field('engine'), profile=field('toolProfile');
  const commands=field('allowedCommands'), budget=field('timeBudget'), mode=field('executionMode');
  const sandbox=field('terminalSandbox'),computerUse=field('computerUseAutoApprove');
  const steps=page.locator('.room-step');
  async function save(action) {
    const [res]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/api/action') && r.request().postDataJSON()?.action===action),
      submit.click()
    ]);
    const result=await res.json();
    assert.equal(res.status(),200,result.error);
    await dialog.waitFor({state:'hidden'});
    return res.request().postDataJSON();
  }
  async function widths() {
    for(const width of [320,601,920,1366]) {
      await page.setViewportSize({width,height:820});
      assert.ok(await page.evaluate(()=>[document.documentElement,...document.querySelectorAll(
        'dialog[open],.run-feedback,.room-step,.cv-current,.runtime-fields,.sandbox-setting,.room-side-body'
      )].every(el=>el.scrollWidth<=el.clientWidth+1)),'窄屏执行设置或状态溢出 '+width);
    }
  }
  await page.goto('http://localhost:'+app.server.address().port);
  await click('project-new');
  await name.fill('执行设置演练');
  await submit.click();
  await field('pmName').fill('主持人');
  await field('provider').selectOption('google');
  await engine.selectOption('gemini');
  assert.equal(await computerUse.count(),0);
  assert.ok(await dialog.getByRole('switch',{name:'终端沙箱',exact:true}).isChecked());
  await sandbox.press('Space');
  assert.equal(await sandbox.isChecked(),false);
  assert.match(await dialog.locator('#sandbox-hint').textContent(),/关闭终端隔离.*可信脚本/);
  await sandbox.press('Space');
  assert.match(await dialog.locator('#sandbox-hint').textContent(),/在沙箱中运行/);
  assert.equal(await profile.inputValue(),'standard');
  assert.equal(await mode.inputValue(),'auto');
  assert.match(await dialog.locator('#execution-hint').textContent(),/按需提供目录清单/);
  assert.equal(await budget.inputValue(),'auto');
  assert.ok(await field('unlimitedTime').isChecked());
  await field('unlimitedTime').uncheck();
  await field('limitMinutes').fill('75');
  await budget.selectOption('fixed');
  assert.equal(await field('limitMinutes').inputValue(),'75');
  await budget.selectOption('auto');
  await field('unlimitedTime').check();
  assert.ok(await commands.isHidden());
  await budget.selectOption('standard');
  const {pm}=await save('project.create');
  assert.equal(pm.terminalSandbox,true);
  assert.equal(pm.executionMode,'auto');
  assert.equal(pm.timeBudget,'standard');
  assert.equal(pm.toolProfile,'standard');
  assert.deepEqual(pm.allowedCommands,[]);

  await nav('workers');
  await click('worker-new');
  await name.fill('验证员');
  await field('provider').selectOption('deepseek');
  await engine.selectOption('deepseek');
  assert.equal(await sandbox.count(),0);
  assert.equal(await budget.inputValue(),'auto');
  assert.equal(await mode.count(),0);
  await field('provider').selectOption('google');
  await engine.selectOption('gemini');
  assert.ok(await sandbox.isChecked());
  await mode.selectOption('strict');
  assert.equal(await mode.locator('option:checked').textContent(),'固定命令');
  await sandbox.uncheck();
  assert.doesNotMatch(await dialog.locator('#execution-hint').textContent(),/沙箱中运行/);
  await profile.selectOption('testing');
  await dialog.getByText('查看支持的命令').click();
  assert.doesNotMatch(await dialog.locator('.runtime-commands details').textContent(),/npm run build/);
  await commands.fill(Array(13).fill('npm test').join('\n'));
  await submit.click();
  await dialog.locator('.form-error').filter({hasText:'最多允许指定 12 条命令'}).waitFor();
  await commands.fill('npm test\n\n node --test ');
  await field('unlimitedTime').uncheck();
  await field('limitMinutes').fill('75');
  await widths();
  const saved=await save('worker.create');
  assert.equal(saved.terminalSandbox,false);
  assert.equal(saved.executionMode,'strict');
  assert.deepEqual(saved.allowedCommands,['npm test','node --test']);
  const member=()=>app.store.rows('workers').find(w=>w.name==='验证员');
  tester=member();
  assert.equal(tester.terminalSandbox,false);
  assert.equal(app.store.rows('workers').find(w=>w.name==='主持人').terminalSandbox,true);
  assert.equal(await page.locator('.worker-profile .sandbox-off').textContent(),'关闭');
  assert.equal(tester.toolProfile,'testing');
  assert.equal(tester.executionMode,'strict');
  assert.equal(tester.timeBudget,'smart-limit');
  assert.equal(tester.limitMinutes,75);
  await click('worker-configure');
  assert.equal(await sandbox.isChecked(),false);
  assert.equal(await mode.inputValue(),'strict');
  assert.equal(await profile.inputValue(),'testing');
  assert.equal(await commands.inputValue(),'npm test\nnode --test');
  await mode.selectOption('files');
  assert.equal(await sandbox.isChecked(),false);
  assert.ok(await sandbox.isEnabled());
  assert.match(await dialog.locator('#execution-hint').textContent(),/禁用终端/);
  assert.ok(await profile.isDisabled());
  assert.ok(await commands.isHidden());
  assert.ok(await commands.isDisabled());
  await widths();
  const filesOnly=await save('worker.configure');
  assert.equal(filesOnly.terminalSandbox,false);
  assert.equal(filesOnly.executionMode,'files');
  assert.ok(!('allowedCommands' in filesOnly) && !('toolProfile' in filesOnly));
  assert.equal(member().executionMode,'files');
  assert.equal(member().toolProfile,'testing');
  assert.deepEqual(member().allowedCommands,['npm test','node --test']);
  assert.match(await page.locator('.worker-profile').textContent(),/纯资料 · 终端已禁用/);
  await click('worker-configure');
  assert.equal(await mode.inputValue(),'files');
  assert.equal(await sandbox.isChecked(),false);
  await sandbox.check();
  assert.ok(await commands.isDisabled());
  assert.ok(await commands.isHidden());
  await mode.selectOption('auto');
  assert.ok(await sandbox.isChecked());
  assert.equal(await commands.inputValue(),'npm test\nnode --test');
  assert.ok(await profile.isEnabled());
  await profile.selectOption('development');
  await dialog.getByText('查看支持的命令').click();
  assert.match(await dialog.locator('.runtime-commands details').textContent(),/npm run build/);
  await commands.fill('npm run build');
  await widths();
  const enabled=await save('worker.configure');
  assert.equal(enabled.terminalSandbox,true);
  assert.equal(member().terminalSandbox,true);
  assert.equal(await page.locator('.worker-profile .sandbox-off').count(),0);
  assert.equal(member().executionMode,'auto');
  assert.deepEqual(member().allowedCommands,['npm run build']);
  await click('worker-configure');
  assert.ok(await sandbox.isChecked());
  await profile.selectOption('standard');
  assert.ok(await commands.isHidden());
  await save('worker.configure');
  assert.deepEqual(member().allowedCommands,[]);

  await click('worker-new');
  await name.fill('开发员');
  await field('provider').selectOption('openai');
  await engine.selectOption('codex');
  assert.ok(await sandbox.isChecked());
  assert.equal(await computerUse.isChecked(),false);
  assert.match(await dialog.locator('#computer-use-hint').textContent(),/首次.*键鼠.*截图/);
  await computerUse.check();
  await sandbox.uncheck();
  assert.match(await dialog.locator('#sandbox-hint').textContent(),/项目外.*网络.*无需审批/);
  assert.match(await dialog.locator('#sandbox-scope').textContent(),/会议协调.*只读沙箱/);
  assert.equal(await profile.count(),0);
  assert.equal(await mode.count(),0);
  await widths();
  assert.ok(await field('unlimitedTime').isChecked());
  const created=await save('worker.create');
  assert.equal(created.computerUseAutoApprove,true);
  await page.locator('.worker-profile').getByText('自动批准',{exact:true}).waitFor();
  assert.equal(created.terminalSandbox,false);
  assert.ok(!('executionMode' in created));
  assert.ok(!('allowedCommands' in created));
  developer=app.store.rows('workers').find(w=>w.name==='开发员');
  assert.equal(developer.terminalSandbox,false);
  assert.equal(await page.locator('.worker-profile .sandbox-off').textContent(),'关闭');
  await click('worker-configure');
  assert.equal(await sandbox.isChecked(),false);
  assert.equal(await computerUse.isChecked(),true);
  await computerUse.uncheck();
  await sandbox.press('Space');
  const codexOn=await save('worker.configure');
  assert.equal(codexOn.computerUseAutoApprove,false);
  await page.locator('.worker-profile').getByText('按任务申请',{exact:true}).waitFor();
  assert.equal(codexOn.terminalSandbox,true);
  assert.equal(app.store.get('workers',developer.id).terminalSandbox,true);
  assert.equal(await page.locator('.worker-profile .sandbox-off').count(),0);
  await nav('meetings');
  await click('member-picker');
  await dialog.locator('.member-choices label').filter({hasText:'开发员'}).click();
  await submit.click();
  await page.fill('#room-text','验证记事本授权');
  await page.locator('.room-composer [type=submit]').click();
  const card=steps.locator('.approval').filter({hasText:'电脑操作授权'});
  await card.getByRole('button',{name:'拒绝',exact:true}).waitFor();
  assert.match(await card.textContent(),/开发员.*记事本.*notepad\.exe/);
  assert.deepEqual(desktopDecisions,[]);
  await widths();
  await card.getByRole('button',{name:'允许本任务操作电脑',exact:true}).click();
  await steps.getByText('已完成',{exact:true}).waitFor();
  assert.deepEqual(desktopDecisions,[true,true]);
  assert.equal(await card.count(),0);
  assert.deepEqual(app.store.rows('approvals').filter(a=>a.kind==='computer-use').map(a=>a.status),['approved']);
  await click('meeting-new');
  await click('member-picker');
  for(const worker of ['验证员','开发员']) await dialog.locator('.member-choices label').filter({hasText:worker}).click();
  await submit.click();
  await page.fill('#room-text','开发并测试');
  await page.locator('.room-composer [type=submit]').click();
  const testing=steps.filter({hasText:'验证员'}), building=steps.filter({hasText:'开发员'});
  await testing.locator('.run-activity').filter({hasText:'75 分钟'}).waitFor();
  await building.locator('.run-activity').filter({hasText:'不设总时限'}).waitFor();
  const runId=await testing.getAttribute('data-run');
  // The monitor has separate simulated-clock tests. Keep the browser fixture
  // deterministic by advancing just this temporary status for its UI check.
  app.store.patch('runs',runId,{idleSince:new Date(Date.now()-310000).toISOString()});
  await testing.locator('.run-activity.idle').waitFor();
  await nav('workers');
  await page.locator('.worker').filter({hasText:'验证员'}).click();
  await page.locator('.cv-current .run-activity.idle').waitFor();
  await widths();
  review.resolve();
  const feedback=page.locator('.cv-stream .run-feedback');
  await feedback.getByText('工具权限受限').waitFor();
  const failed=app.store.get('runs',runId);
  assert.equal(failed.failureKind,'permission');
  assert.ok(failed.suggestion);
  assert.ok((await feedback.textContent()).includes(failed.suggestion));
  await nav('meetings');
  await testing.locator('.run-feedback').waitFor();
  assert.ok((await testing.textContent()).includes(failed.suggestion));
  assert.equal(codeSignal.aborted,false);
  await widths();
  code.resolve();
  await building.getByText('已完成',{exact:true}).waitFor();
  const breakdown=building.locator('.run-timings');
  await breakdown.locator('summary').click();
  assert.match(await breakdown.innerText(),/复用连接.*CLI 就绪 7 毫秒/);
  assert.match(await breakdown.innerText(),/首个 Token 820 毫秒.*首段文字 1.50 秒/);
  assert.match(await breakdown.innerText(),/工具累计（1 次） 240 毫秒/);
  await widths();

  // Simulate serving updated static files while an older service is active.
  let runtimePolicy=true,executionModes=true;
  await page.route('**/api/state',async route=>{
    const response=await route.fetch();
    if(response.status()===304) return route.fulfill({response});
    const state=await response.json();
    delete state.capabilities.geminiTerminalSandbox;
    delete state.capabilities.codexTerminalSandbox;
    delete state.capabilities.codexComputerUse;
    if(!executionModes) delete state.capabilities.geminiExecutionModes;
    if(!runtimePolicy) delete state.capabilities.runtimePolicy;
    await route.fulfill({response,json:state});
  });
  await page.reload();
  await nav('workers');
  await page.locator('.worker').filter({hasText:'开发员'}).click();
  await click('worker-configure');
  assert.equal(await sandbox.count(),0);
  assert.doesNotMatch(await page.locator('.worker-profile').textContent(),/终端沙箱/);
  assert.equal(await computerUse.count(),0);
  const legacyCodex=await save('worker.configure');
  assert.ok(!('terminalSandbox' in legacyCodex));
  assert.ok(!('computerUseAutoApprove' in legacyCodex));
  await page.locator('.worker').filter({hasText:'验证员'}).click();
  await click('worker-configure');
  assert.equal(await sandbox.count(),0);
  assert.doesNotMatch(await page.locator('.worker-profile').textContent(),/终端沙箱/);
  await mode.selectOption('strict');
  assert.equal(await mode.locator('option:checked').textContent(),'严格隔离');
  assert.match(await dialog.locator('#execution-hint').textContent(),/沙箱中运行/);
  const beforeSwitch=await save('worker.configure');
  assert.ok(!('terminalSandbox' in beforeSwitch));
  executionModes=false;
  await page.reload();
  await nav('workers');
  await page.locator('.worker').filter({hasText:'验证员'}).click();
  await click('worker-configure');
  assert.equal(await mode.count(),0);
  assert.equal(await sandbox.count(),0);
  assert.equal(await profile.inputValue(),'standard');
  assert.doesNotMatch(await page.locator('.worker-profile').textContent(),/执行策略/);
  const previous=await save('worker.configure');
  assert.equal(previous.toolProfile,'standard');
  assert.ok(!('executionMode' in previous));
  runtimePolicy=false;
  await page.reload();
  await nav('workers');
  await page.locator('.worker').filter({hasText:'验证员'}).click();
  await click('worker-configure');
  assert.equal(await dialog.locator('.runtime-fields').count(),0);
  const legacy=await save('worker.configure');
  for(const k of ['toolProfile','timeBudget','allowedCommands','executionMode','terminalSandbox']) assert.ok(!(k in legacy));
  assert.deepEqual(errors,[]);
  console.log('通过员工与 PM 权限、终端沙箱、执行策略和时限、会议活动与失败反馈、工位提示、窄屏及旧版服务兼容检查。');
} finally {
  code.resolve();
  review.resolve();
  if(browser) await browser.close();
  await app.close();
  const dir=await realpath(dataDir);
  if(dirname(dir)===root && basename(dir).startsWith('alaya-runtime-')) await rm(dir,{recursive:true,force:true});
}

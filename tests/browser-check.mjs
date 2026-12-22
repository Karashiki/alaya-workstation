// Optional interactive-flow regression. Run with Playwright and a Chromium browser installed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer as httpServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const dataDir=await realpath(await mkdtemp(join(tmpdir(),'alaya-browser-')));
const customRoot=join(dataDir,'自选目录 & Projects');
const openedFolders=[];
let pickedFolder='', folderUnavailable=false;
let roomTurns=0;
const workGate=Promise.withResolvers();
const brief='请执行编辑先写一份展览导览，再把成稿带回会议室给我确认。';
const upstream=httpServer((req,res)=>{
  if(req.url!=='/v1/models') return res.writeHead(404).end();
  if(req.headers.authorization!=='Bearer sk-local-browser') return res.writeHead(401).end();
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({data:[{id:'deepseek-flash'},{id:'deepseek-v4-pro'}]}));
});
await new Promise(done=>upstream.listen(0,'127.0.0.1',done));
const baseUrl='http://127.0.0.1:'+upstream.address().port+'/v1';
delete process.env.DEEPSEEK_API_KEY;
delete process.env.DEEPSEEK_BASE_URL;
const app=createServer({dataDir,availability:()=>({codex:true,gemini:true,deepseek:false,model:'test'}),
  pickFolder:async()=>pickedFolder,
  openFolder:async directory=>{
    if(folderUnavailable) throw new Error('无法打开文件管理器，请复制路径后手动打开。');
    openedFolders.push(directory);
  },
  agent:async({cwd,outputSchema,prompt})=>{
    if(prompt.includes('校对锁定期间的工位')) {
      await workGate.promise;
      return {text:'工位校对已完成'};
    }
    if(outputSchema?.properties?.action){
      const round=++roomTurns;
      const decision={title:'展览导览',action:'ask',deliveryType:'files',summary:'希望面向哪类读者？',assignments:[],artifactIds:[],reviewerIds:[]};
      if(round===2)Object.assign(decision,{action:'dispatch',summary:'执行编辑负责青少年版导览。',assignments:[{
        workerId:app.store.rows('workers')[0].id,kind:'work',instruction:'请写出青少年版展览导览。',artifactIds:[]
      }]});
      if(round===3)Object.assign(decision,{action:'deliver',summary:'青少年版导览已经可以阅读。',artifactIds:[app.store.rows('artifacts').find(a=>a.name==='青少年导览.md').id]});
      return {text:JSON.stringify(decision)};
    }
    if(prompt.includes('青少年')) {
      await writeFile(join(cwd,'青少年导览.md'),'# 从第一幅画开始。');
      return {text:'导览已写好，请看文件。'};
    }
    await writeFile(join(cwd,'试运行.md'),'# 排版校样');return {text:'校样已完成'};
  }});
await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
let browser;
try {
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(8000);
  const errors=[];
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  await page.goto('http://localhost:'+app.server.address().port);
  const button=(action,scope=page)=>scope.locator('[data-action="'+action+'"]').first();
  const nav=id=>page.locator('#nav [data-id="'+id+'"]').click();
  const submit=()=>page.locator('dialog form [type=submit]').click();
  const dialog=page.locator('dialog[open]');
  const baseDir=dialog.locator('[name=baseDir]');
  async function checkFolder(action,expected) {
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/api/action') && r.request().postDataJSON()?.action==='folder.open'),
      button(action).click()
    ]);
    assert.equal(response.status(),200);
    assert.deepEqual(openedFolders.splice(0),[expected]);
  }
  await button('project-new',page.locator('#workspace')).waitFor();
  assert.equal(await page.title(),'Alaya · 工作站');
  assert.equal(await page.locator('.brand strong').textContent(),'Alaya');
  assert.equal(await page.locator('.brand img').evaluate(async img=>{await img.decode();return img.naturalWidth;}),1024);
  assert.doesNotMatch(await page.locator('body').innerText(),/三尺间|sworld/i);
  assert.equal(app.store.rows('projects').length,0);
  assert.ok(await button('project-folder').isHidden());
  assert.equal(await page.locator('#room-text').count(),0);
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'empty.png')});
  await button('project-new',page.locator('#workspace')).click();
  await dialog.locator('[name=name]').fill('展览测试');
  assert.equal(await baseDir.inputValue(),'');
  assert.equal(await baseDir.getAttribute('placeholder'),join(dataDir,'Projects'));
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'new-project.png')});
  await submit();
  await dialog.locator('[name=pmName]').fill('执行编辑');
  await dialog.locator('[name=provider]').selectOption('openai');
  await dialog.locator('[name=engine]').selectOption('codex');
  await submit();
  await dialog.waitFor({state:'hidden'});
  const project=app.store.rows('projects')[0];
  assert.equal(app.store.rows('workers').length,1);
  assert.equal(project.pmId,app.store.rows('workers')[0].id);
  app.studio.action({action:'worker.create',projectId:project.id,name:'美术设计',role:'美术',engine:'codex'});
  app.studio.action({action:'worker.create',projectId:project.id,name:'项目策划',role:'策划',engine:'deepseek'});
  await page.evaluate(id=>{
    sessionStorage.setItem('sworld.roomDraft.'+id+'.new','旧版尚未发送的草稿');
    sessionStorage.setItem('sworld.tab','meetings');
    sessionStorage.setItem('alaya.tab','workers');
  },project.id);
  await page.reload();
  await page.locator('.worker').nth(2).waitFor();
  assert.equal(project.workspace,join(dataDir,'Projects',project.id));
  assert.equal(await page.locator('#project option:checked').textContent(),'展览测试');
  assert.equal(await button('project-folder').getAttribute('title'),project.workspace);
  await checkFolder('project-folder',project.workspace);
  folderUnavailable=true;
  await button('project-folder').click();
  assert.equal(await dialog.locator('input[readonly]').inputValue(),project.workspace);
  await button('modal-close').click();
  folderUnavailable=false;
  assert.equal(app.store.rows('workers').length,3);
  assert.equal(app.store.rows('artifacts').length,0);
  await nav('meetings');
  await page.locator('#room-text').waitFor();
  assert.equal(await page.locator('#room-text').inputValue(),'旧版尚未发送的草稿');
  await page.locator('#room-text').fill('');
  assert.equal(await page.locator('[data-action=comic-new]').count(),0);
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'desktop.png')});
  await nav('workers');
  assert.deepEqual(await page.locator('.worker .employee-no').allTextContents(),['#0001','#0002','#0003']);
  assert.equal(await page.locator('.fact-list dd').first().textContent(),'0001');
  assert.equal(await page.locator('.fact-list code').textContent(),join(project.workspace,'Employees','0001'));
  await checkFolder('worker-folder',join(project.workspace,'Employees','0001'));
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'employee-folders.png')});
  await page.locator('#chat-text').fill('保留草稿');
  await page.locator('.worker').nth(1).click();
  await checkFolder('worker-folder',join(project.workspace,'Employees','0002'));
  await page.locator('.worker').first().click();
  assert.equal(await page.locator('#chat-text').inputValue(),'保留草稿');
  await button('project-settings').click();
  assert.equal(await dialog.locator('[name=pmId]').inputValue(),project.pmId);
  await button('modal-close').click();
  await button('worker-new').click();
  await dialog.locator('[name=name]').fill('校样编辑');
  await dialog.locator('[name=role]').fill('校对稿件');
  await dialog.locator('[name=provider]').selectOption('deepseek');
  await dialog.locator('[name=engine]').selectOption('deepseek');
  const tier=app.studio.state().modelCatalog.deepseek.find(m=>m.id && m.efforts.some(e=>e.id));
  await dialog.locator('[name=model]').selectOption(tier.id);
  const effort=tier.efforts.find(e=>e.id).id;
  await dialog.locator('[name=reasoningEffort]').selectOption(effort);
  const key=dialog.locator('[name=apiKey]');
  assert.equal(await key.getAttribute('type'),'password');
  await dialog.locator('[name=baseUrl]').fill(baseUrl);
  await dialog.locator('[name=timeoutSeconds]').fill('45');
  await dialog.locator('[name=maxTokens]').fill('4096');
  await key.fill('incorrect');
  await button('deepseek-test').click();
  await dialog.locator('output.error').filter({hasText:'401'}).waitFor();
  await key.fill('sk-local-browser');
  assert.equal(await dialog.locator('output.error').count(),0);
  await button('deepseek-test').click();
  await dialog.locator('output.success').filter({hasText:tier.id}).waitFor();
  assert.equal(app.store.rows('workers').length,3);
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'connection.png')});
  await submit();
  await page.locator('.chat-head h2').filter({hasText:'校样编辑'}).waitFor();
  await button('worker-configure').click();
  assert.equal(await dialog.locator('[name=model]').inputValue(),tier.id);
  assert.equal(await dialog.locator('[name=reasoningEffort]').inputValue(),effort);
  assert.equal(await key.inputValue(),'');
  assert.equal(await dialog.locator('[name=baseUrl]').inputValue(),baseUrl);
  assert.equal(await dialog.locator('[name=maxTokens]').inputValue(),'4096');
  await button('deepseek-test').click();
  await dialog.locator('output.success').waitFor();
  await dialog.locator('[name=reasoningEffort]').selectOption('');
  await submit();
  await dialog.waitFor({state:'hidden'});
  const employee=app.store.rows('workers').find(w=>w.name==='校样编辑');
  assert.equal(employee.reasoningEffort,'');
  await page.locator('#chat-text').fill('校对锁定期间的工位');
  await page.locator('[data-form=chat] [type=submit]').click();
  await page.waitForSelector('[data-action=worker-dismiss]:disabled');
  assert.ok(await button('reference').isEnabled());
  assert.ok(await page.locator('[data-form=chat] [type=submit]').isEnabled());
  assert.ok(await page.locator('#chat-text').isEnabled());
  workGate.resolve();
  await page.waitForSelector('[data-action=worker-dismiss]:enabled');
  await button('worker-dismiss').click();
  await button('modal-close').click();
  assert.ok(!app.store.get('workers',employee.id).dismissedAt);
  await button('worker-dismiss').click();
  await submit();
  await dialog.waitFor({state:'hidden'});
  if(!await page.locator('.former-workers').evaluate(group=>group.open)) await page.locator('.former-workers summary').click();
  await page.locator('.former-workers .worker').filter({hasText:'校样编辑'}).click();
  assert.equal(await page.locator('#chat-text').count(),0);
  await page.getByText('工位校对已完成',{exact:true}).waitFor();
  await nav('tasks');
  await button('task-manual').click();
  assert.equal(await dialog.locator('select option').filter({hasText:'校样编辑'}).count(),0);
  await page.locator('dialog [name=title]').fill('介绍页校样');
  await page.locator('dialog [name=brief]').fill('项目介绍页的排版和校对');
  await page.locator('dialog [name=item-brief]').fill('制作校样');
  const taskKind=dialog.locator('[name=item-kind]'), assignee=dialog.locator('[name=item-worker]');
  const roster=app.store.rows('workers').filter(w=>!w.dismissedAt);
  assert.equal(await taskKind.inputValue(),'work');
  assert.ok(await dialog.locator('.shared-hint').isHidden());
  await taskKind.selectOption('shared');
  await dialog.locator('.shared-hint').filter({hasText:'Shared/Workspace'}).waitFor();
  await assignee.selectOption(roster.find(w=>w.engine==='deepseek').id);
  await submit();
  await dialog.locator('.form-error').filter({hasText:'Codex 或 Gemini'}).waitFor();
  assert.equal(app.store.rows('tasks').filter(t=>t.workflow!=='direct').length,0);
  await assignee.selectOption(roster.find(w=>w.engine==='codex').id);
  await submit();
  await page.locator('.entry .badge').filter({hasText:'共享工程'}).waitFor();
  await button('task-dispatch').click();
  assert.equal(await taskKind.inputValue(),'shared');
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'shared-work.png')});
  await submit();
  await button('task-complete').click();
  await page.locator('.badge').filter({hasText:'已完成'}).first().waitFor();
  assert.equal(await readFile(join(project.workspace,'Shared','Workspace','试运行.md'),'utf8'),'# 排版校样');
  await nav('delivery');
  await button('lib-file').click();
  await page.locator('#dialog[open] .lib-text').filter({hasText:'# 排版校样'}).waitFor();
  await button('modal-close').click();
  await nav('meetings');
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await page.locator('#room-text').fill(brief);
  await page.locator('form[data-form=room-open] [type=submit]').click();
  await page.getByText('希望面向哪类读者？',{exact:true}).first().waitFor();
  const roomId=new URL(page.url()).searchParams.get('meeting');
  assert.ok(roomId,'会议有可直接打开的地址');
  await page.locator('#room-text').fill('面向青少年。');
  await page.locator('form[data-form=room-say] [type=submit]').click();
  await button('room-accept').waitFor();
  await page.getByText('导览已写好，请看文件。',{exact:true}).first().waitFor();
  await page.reload();
  const acceptance=page.waitForResponse(response=>response.url().endsWith('/api/action') &&
    response.request().method()==='POST' && response.request().postDataJSON().action==='meeting.accept');
  await button('room-accept').click();
  assert.equal((await acceptance).status(),200);
  assert.equal(app.store.get('meetings',roomId).status,'completed');

  // Older projects may already contain comic tickets. Their permalink, gallery,
  // download and acceptance remain usable without exposing a new comic workflow.
  const projectId=app.store.rows('projects')[0].id;
  const [editor,artist]=app.store.rows('workers');
  const oldPage=app.studio.action({action:'project.import',projectId,workerId:artist.id,name:'历史漫画.png',
    contentBase64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII='});
  const comic=app.store.add('tasks',{projectId,title:'校门口',brief:'一页校园漫画。',workflow:'comic',items:[],status:'review',
    comic:{phase:'ready',round:1,plannerId:editor.id,artistId:artist.id,storyboard:'两人相撞后抬眼相望。',reviewNote:'审查通过。',imageId:oldPage.id,reviewedImageId:oldPage.id}});
  app.store.patch('artifacts',oldPage.id,{taskId:comic.id});
  const comicId=comic.id;
  await page.goto('http://localhost:'+app.server.address().port+'/?task='+comicId);
  await button('comic-accept').waitFor();
  for(const section of ['delivery','art']) {
    await nav(section);
    if(section==='delivery') await button('lib-history').click();
    else await page.locator('[data-action=lib-album][data-id=other]').click();
    const card=page.locator('.file-card').filter({hasText:'历史漫画.png'}).first();
    const link=card.getByRole('link',{name:'查看漫画工单'});
    assert.equal(await link.getAttribute('href'),'/?task='+comicId);
    assert.equal(await card.locator('[data-action=file-adopt]').count(),0);
    if(section==='delivery') {
      await button('file',card).click();
      const dialog=page.locator('#dialog[open]');
      assert.match(await dialog.getByRole('link',{name:'下载文件'}).getAttribute('href'),/\?download=1$/);
      assert.equal(await dialog.locator('[data-action=file-adopt]').count(),0);
      await dialog.getByRole('link',{name:'查看漫画工单'}).click();
    } else await link.click();
    await button('comic-accept').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('task'),comicId);
  }
  assert.equal(await page.locator('.comic-page img').evaluate(img=>img.complete&&img.naturalWidth>0),true);
  await button('comic-accept').click();
  await page.locator('.comic-task .badge').filter({hasText:'已验收'}).waitFor();
  for(const id of ['workers','tasks','meetings','art','delivery']) {
    await nav(id);
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
    assert.ok(overflow<=1,'窄屏横向溢出 '+id+' '+overflow);
  }
  await nav('meetings');
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'mobile.png'),fullPage:true});
  await button('project-new').click();
  await dialog.locator('[name=name]').fill('空白项目');
  await baseDir.fill('relative-path');
  await submit();
  await dialog.locator('.form-error').filter({hasText:'绝对路径'}).waitFor();
  assert.equal(app.store.rows('projects').length,1);
  await baseDir.fill(join(dataDir,'手填目录'));
  await button('folder-pick').click();
  await dialog.locator('[name=baseDir]:enabled').waitFor();
  assert.equal(await baseDir.inputValue(),join(dataDir,'手填目录'),'取消选择保留手填目录');
  pickedFolder=customRoot;
  await button('folder-pick').click();
  await dialog.locator('[name=baseDir]:enabled').waitFor();
  assert.equal(await baseDir.inputValue(),customRoot);
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'窄屏项目存放位置溢出');
  await submit();
  await dialog.locator('[name=pmName]').fill('游戏制作人');
  await dialog.locator('[name=provider]').selectOption('openai');
  await dialog.locator('[name=engine]').selectOption('codex');
  await submit();
  await dialog.waitFor({state:'hidden'});
  const custom=app.store.rows('projects').find(p=>p.name==='空白项目');
  assert.equal(custom.workspace,join(customRoot,custom.id));
  await checkFolder('project-folder',custom.workspace);
  await button('worker-new').click();
  await dialog.locator('[name=name]').fill('技术编辑');
  await dialog.locator('[name=role]').fill('制作网页');
  await dialog.locator('[name=provider]').selectOption('deepseek');
  await dialog.locator('[name=engine]').selectOption('deepseek');
  await key.fill('discard-on-change');
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'窄屏 API 设置溢出');
  await dialog.locator('[name=provider]').selectOption('google');
  await dialog.locator('[name=engine]').selectOption('gemini');
  assert.equal(await key.count(),0);
  await dialog.locator('[name=model]').selectOption('gemini-4-neon');
  await dialog.locator('[name=reasoningEffort]').selectOption('high');
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'gemini.png')});
  await submit();
  await page.locator('.chat-head').filter({hasText:'Antigravity CLI'}).waitFor();
  await page.locator('.fact-list .detected').filter({hasText:'Antigravity CLI'}).waitFor();
  assert.equal(await page.locator('.worker.current .employee-no').textContent(),'#0006');
  await checkFolder('worker-folder',join(custom.workspace,'Employees','0006'));
  await button('worker-configure').click();
  assert.equal(await dialog.locator('[name=model]').inputValue(),'gemini-4-neon');
  assert.equal(await dialog.locator('[name=reasoningEffort]').inputValue(),'high');
  assert.equal(await key.count(),0);
  assert.equal(JSON.stringify(app.studio.state()).includes('discard-on-change'),false);
  await button('modal-close').click();
  assert.deepEqual(errors,[]);
  console.log('通过空白启动、默认和自选项目目录、工号与文件夹按钮、Gemini 员工设置、DeepSeek 连接测试与保存、会议、交付与验收、历史漫画工单、共享工程派单和五页窄屏检查');
} finally {
  workGate.resolve();
  if(browser) await browser.close();
  await app.close();
  await new Promise(done=>upstream.close(done));
  await rm(dataDir,{recursive:true,force:true});
}

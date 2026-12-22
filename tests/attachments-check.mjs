// Optional Playwright regression with a temporary project and simulated employees.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createServer } from '../server.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const temp=await realpath(tmpdir());
const dataDir=await mkdtemp(join(temp,'alaya-attachments-'));
const received=[];
const app=createServer({dataDir,availability:()=>({codex:true,gemini:true,deepseek:false}),
  agent:async({outputSchema,inputImages,prompt})=>{
    if(outputSchema?.properties?.action) return {text:JSON.stringify({
      title:'封面评审',action:'ask',summary:'请补充设计要求。',deliveryType:'conversation',
      assignments:[],reviewerIds:[],artifactIds:[]
    })};
    received.push({inputImages,prompt});
    return {text:'已核对文件。'};
  }});
let browser;
try {
  const p=app.studio.action({action:'project.create',name:'设计',pm:{name:'项目经理',engine:'codex'}});
  const w=app.studio.action({action:'worker.create',projectId:p.id,name:'小美',role:'美术',engine:'codex'});
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1366,height:900}});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  let uploads=0;
  page.on('request',req=>{
    if(req.url().endsWith('/api/action') && req.postDataJSON().action==='project.attach') uploads++;
  });
  const selectWorker=id=>page.locator('.worker[data-id="'+id+'"]').click();
  const files=page.locator('.draft-file');
  const draft=name=>files.filter({hasText:name});
  const attach=async(selector,items,method='drop')=>{
    const prevented=await page.locator(selector).evaluate((target,{items,method})=>{
      const dataTransfer=new DataTransfer();
      for(const {name,type,data,size} of items) {
        const bytes=size?new Uint8Array(size):Uint8Array.from(atob(data),ch=>ch.charCodeAt(0));
        dataTransfer.items.add(new File([bytes],name,{type}));
      }
      const events={bubbles:true,cancelable:true};
      if(method==='paste') return !target.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dataTransfer,...events}));
      target.dispatchEvent(new DragEvent('dragenter',{dataTransfer,...events}));
      const allowed=!target.dispatchEvent(new DragEvent('dragover',{dataTransfer,...events}));
      return !target.dispatchEvent(new DragEvent('drop',{dataTransfer,...events})) && allowed;
    },{items,method});
    assert.ok(prevented,'应接收文件并阻止浏览器默认处理 '+method);
  };
  const submit=async(action,expectedStatus=200,selector='.cv-composer [type=submit],.room-composer [type=submit]')=>{
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/api/action') && r.request().postDataJSON().action===action),
      page.locator(selector).click()
    ]);
    const result=await response.json();
    assert.equal(response.status(),expectedStatus,result.error);
    await page.waitForFunction(()=>!busyActions.size);
    return {result,ids:response.request().postDataJSON().artifactIds};
  };
  const picture={name:'封面.png',type:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='};
  const documentFile={name:'设计说明.md',type:'text/markdown',data:Buffer.from('# 保留中文 & 标点').toString('base64')};
  const message='请对照说明检查封面。';
  await page.goto('http://localhost:'+app.server.address().port);
  await page.locator('#nav [data-id=workers]').click();
  await selectWorker(w.id);
  await page.selectOption('#cv-mode','chat');
  await page.fill('#chat-text',message);
  await attach('#chat-text',[picture,documentFile]);
  await draft(picture.name).locator('img').evaluate(img=>img.decode());
  await draft(documentFile.name).waitFor();
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'chat-attachments.png')});
  const extra='多选的文件-'+('draft-'.repeat(12))+'.txt';
  const [picker]=await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('.cv-composer [data-action=attachment-add]').click()
  ]);
  assert.ok(picker.isMultiple());
  await picker.setFiles({name:extra,mimeType:'text/plain',buffer:Buffer.from('remove')});
  await draft(extra).waitFor();
  assert.match(await page.locator('.cv-composer .attachment-add').innerText(),/3/);
  await page.setViewportSize({width:320,height:860});
  assert.ok(await page.locator('.cv-composer').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  if(process.env.ALAYA_QA_SHOTS) await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'chat-attachments-mobile.png'),fullPage:true});
  await draft(extra).locator('[data-action=attachment-remove]').click();
  await page.setViewportSize({width:1366,height:900});
  assert.equal(await files.count(),2);
  await selectWorker(p.pmId);
  assert.equal(await files.count(),0);
  assert.equal(await page.inputValue('#chat-text'),'');
  await selectWorker(w.id);
  await attach('#chat-text',[{name:'太大.pdf',type:'application/pdf',size:12*1024*1024+1}]);
  await page.locator('.form-error,#notice').filter({hasText:'12 MiB'}).first().waitFor();
  assert.equal(await files.count(),2);
  assert.equal(await page.inputValue('#chat-text'),message);
  assert.equal(app.store.rows('artifacts').length,0);

  // A rejected message after uploading must keep the draft and reuse the files on retry.
  const failOnce=route=>route.request().postDataJSON().action==='chat.send'
    ?route.fulfill({status:409,json:{error:'请重试'}}):route.continue();
  await page.route('**/api/action',failOnce);
  const rejected=await submit('chat.send',409);
  await page.unroute('**/api/action',failOnce);
  assert.equal(await page.inputValue('#chat-text'),message);
  assert.equal(await files.count(),2);
  const {result:run,ids}=await submit('chat.send');
  assert.deepEqual(ids,rejected.ids);
  assert.equal(ids.length,2);
  assert.deepEqual(run.artifactIds,ids);
  assert.deepEqual(app.store.rows('messages').find(m=>m.runId===run.id && m.role==='user').artifactIds,ids);
  assert.equal(app.store.rows('artifacts').length,2);
  assert.equal(uploads,2);
  const sent=page.locator('.cv-msg.user');
  await sent.locator('[data-action=rl-files][data-kind=worker]').click();
  assert.equal(await sent.locator('.room-file').count(),0);
  const list=page.locator('#dialog[open] .rl-files');
  await list.waitFor();
  assert.equal(await list.locator('.rl-row').count(),2);
  for(const [index,file] of [picture,documentFile].entries()) {
    const id=ids[index];
    assert.equal(basename(app.store.get('artifacts',id).name),file.name);
    assert.deepEqual(await readFile(app.store.file(id)),Buffer.from(file.data,'base64'));
    await list.locator('[data-action=rl-preview][data-id="'+id+'"]').filter({hasText:file.name}).waitFor();
  }
  await page.locator('#dialog .dialog-heading [data-action=modal-close]').click();
  await list.waitFor({state:'hidden'});
  assert.equal(await files.count(),0);
  assert.equal(await page.inputValue('#chat-text'),'');
  await page.getByText('已核对文件。',{exact:true}).waitFor();
  assert.deepEqual(received[0].inputImages.map(file=>basename(file)),[picture.name]);
  assert.ok(received[0].prompt.includes(documentFile.name));
  // Only one page is mounted. Selection must survive navigation, filtering and
  // confirmation with both choices off screen, then combine with a local file.
  const extraRefs=app.store.tx(()=>Array.from({length:32},(_,i)=>app.studio.action({
    action:'project.attach',projectId:p.id,workerId:p.pmId,name:'资料-'+i+'.md',contentBase64:documentFile.data
  })));
  await page.waitForFunction(id=>data.artifacts.some(a=>a.id===id),extraRefs.at(-1).id);
  await page.locator('.cv-composer [data-action=reference]').click();
  const options=page.locator('#refs-list input[name=artifact]');
  const option=id=>page.locator('#refs-list input[value="'+id+'"]');
  const search=page.locator('#refs-search');
  assert.equal(await options.count(),30);
  const picked=await options.first().inputValue();
  await option(picked).check();
  await page.locator('#refs-next').click();
  assert.equal(await options.count(),4);
  await option(ids[0]).check();
  await page.locator('#refs-prev').click();
  assert.ok(await option(picked).isChecked());
  await search.fill('封面.PNG');
  assert.equal(await options.count(),1);
  assert.ok(await option(ids[0]).isChecked());
  await search.fill('');
  await page.locator('#refs-only').check();
  assert.equal(await options.count(),2);
  await search.fill('无匹配项');
  assert.equal(await options.count(),0);
  await page.locator('#dialog [type=submit]').click();
  await attach('#chat-text',[documentFile]);
  const only=await submit('chat.send');
  assert.equal(only.ids.length,3);
  assert.ok(only.ids.includes(ids[0]));
  assert.ok(only.ids.includes(picked));
  assert.ok(only.result.displayPrompt.trim());

  // Require the user to choose a route after the upload has completed.
  app.studio.action({action:'project.configure',projectId:p.id,settings:{autoRoute:false}});
  await page.fill('#chat-text','再看一下这张截图。');
  await attach('#chat-text',[picture],'paste');
  await draft(picture.name).waitFor();
  const pending=await submit('chat.send');
  assert.ok(Array.isArray(pending.result.choices));
  const beforeConfirm=uploads;
  await page.locator('#dialog input[name=route][value=chat]').check();
  const confirmed=await submit('chat.send',200,'#dialog [type=submit]');
  assert.equal(uploads,beforeConfirm);
  assert.deepEqual(confirmed.ids,pending.ids);
  assert.equal(confirmed.ids.length,1);
  assert.equal(await files.count(),0);

  await page.locator('[data-action=meeting-new]').first().click();
  await page.fill('#room-text','请评审这张封面。');
  await attach('#room-text',[picture]);
  await draft(picture.name).waitFor();
  if(process.env.ALAYA_QA_SHOTS) {
    await page.locator('#notice').waitFor({state:'hidden'});
    await page.screenshot({path:join(process.env.ALAYA_QA_SHOTS,'meeting-attachments.png')});
  }
  const {result:room,ids:roomIds}=await submit('meeting.open');
  assert.equal(roomIds.length,1);
  assert.deepEqual(app.store.get('meetings',room.id).entries[0].artifactIds,roomIds);
  await page.locator('.room-entry.from-user .room-file[data-id="'+roomIds[0]+'"]').waitFor();
  assert.equal(await files.count(),0);
  await page.fill('#room-text','补充设计说明。');
  await attach('#room-text',[documentFile]);
  const followUp=await submit('meeting.say');
  assert.equal(followUp.ids.length,1);
  assert.deepEqual(app.store.get('meetings',room.id).entries.filter(e=>e.role==='user').map(e=>e.artifactIds),
    [roomIds,followUp.ids]);
  await attach('#room-text',Array.from({length:33},(_,i)=>({...documentFile,name:i+'.md'})));
  assert.equal(await files.count(),32);
  await page.locator('#notice').filter({hasText:'32'}).waitFor();
  await page.locator('#nav [data-id=workers]').click();
  assert.equal(await files.count(),0);
  const writer=app.studio.action({action:'worker.create',projectId:p.id,name:'编辑',role:'写作',engine:'deepseek'});
  await selectWorker(writer.id);
  await attach('#chat-text',[picture,documentFile]);
  await page.locator('#notice').filter({hasText:'DeepSeek'}).waitFor();
  assert.equal(await files.count(),1);
  await draft(documentFile.name).waitFor();
  assert.deepEqual(errors,[]);
  console.log('通过工位与会议附件清单、跨页引用、拖拽与粘贴、移除、草稿隔离、大小限制、发送重试、纯附件发送和用途确认。');
} finally {
  if(browser) await browser.close();
  await app.close();
  const actual=await realpath(dataDir);
  if(dirname(actual)===temp && basename(actual).startsWith('alaya-attachments-')) await rm(actual,{recursive:true,force:true});
}

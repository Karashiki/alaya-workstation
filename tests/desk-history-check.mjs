// Optional Playwright regression with two employees in a disposable workstation.
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createServer} from '../server.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const temp=await realpath(tmpdir());
const dataDir=await mkdtemp(join(temp,'alaya-desk-history-'));
const app=createServer({dataDir,availability:()=>({codex:true})});
let browser;
try {
  const project=app.studio.action({action:'project.create',name:'工位记录',pm:{name:'制作人',engine:'codex'}});
  const projectId=project.id;
  const worker=app.studio.action({action:'worker.create',projectId,name:'小周',role:'关卡设计',engine:'codex'});
  const workerId=worker.id;
  const files=['森林.md','矿洞.md','雪原.md'].map(name=>app.studio.action({action:'project.import',projectId,workerId,
    name,contentBase64:Buffer.from(name).toString('base64')}));
  const start=Date.now()-550000;
  const stamp=n=>new Date(start+n*1000).toISOString();
  const task=app.store.add('tasks',{projectId,ownerId:workerId,title:'关卡联调',brief:'检查三个场景',
    workflow:'direct',mode:'solo',status:'completed',items:[],createdAt:stamp(64)});
  for(const file of files) app.store.patch('artifacts',file.id,{taskId:task.id});
  const add=(content,extra={})=>app.store.add('messages',{projectId,workerId,role:'assistant',content,artifactIds:[],...extra});
  const long='请核对战斗中敌人的位置和移动路线。'.repeat(28);
  const history=app.store.tx(()=>{
    const records=Array.from({length:494},(_,i)=>'历史第'+(i+1)+'条 '+(i%7?'旧版说明'+long:'已记录'));
    records[21]=long+'隐藏的矿井跳转规则';
    records[493]='场景检查清单\n- 森林入口\n- 矿洞机关\n- 雪原终点';
    records.push('附上三份关卡文档','恰好五行\n第二行\n第三行\n第四行\n第五行',
      '恰好六行\n第二行\n第三行\n第四行\n第五行\n第六行','长段落'+long,
      '窄屏换行'+'检查结算画面的按钮与图标'.repeat(13),'简短答复');
    // Open this task from its latest delivery and locate one of its 49 older messages.
    return records.map((text,i)=>add(text,{createdAt:stamp(i),role:i===495?'user':'assistant',
      taskId:(i>=64 && i<113) || i===494?task.id:null,
      artifactIds:i===494?files.map(file=>file.id):[]}));
  });
  const pending=app.store.add('approvals',{kind:'art',status:'pending',workerId,projectId,
    createdAt:stamp(6.5),description:'早期的角色原画申请'});
  add('制作人独立记录',{workerId:project.pmId});
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const wide={width:1440,height:950};
  const page=await browser.newPage({viewport:wide});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const messages=page.locator('.cv-stream .cv-msg');
  const row=m=>page.locator('#cv-msg-'+m.id);
  const action=(name,scope=page)=>scope.locator('[data-action=cv-'+name+']');
  const select=id=>page.locator('.worker[data-id="'+id+'"]').click();
  const draft=page.locator('#chat-text');
  const dialog=page.locator('#dialog[open]');
  const height=loc=>loc.evaluate(el=>el.getBoundingClientRect().height);
  const offset=loc=>loc.evaluate(el=>el.getBoundingClientRect().top-el.closest('.cv-stream').getBoundingClientRect().top);
  const inView=loc=>loc.evaluate(el=>{
    const stream=el.closest('.cv-stream').getBoundingClientRect(), rect=el.getBoundingClientRect();
    return rect.bottom>stream.top && rect.top<stream.bottom;
  });
  async function firstIndex() {
    const id=await messages.first().getAttribute('id');
    return history.findIndex(m=>'cv-msg-'+m.id===id);
  }
  async function checkPages(kind,rows,limit) {
    const first=await rows.first().innerText();
    assert.ok(await rows.count()<=limit);
    await action(kind+'-next',dialog).click();
    assert.notEqual(await rows.first().innerText(),first);
    assert.ok(await rows.count()<=limit);
    await action(kind+'-prev',dialog).click();
    assert.equal(await rows.first().innerText(),first);
  }
  await page.goto('http://127.0.0.1:'+app.server.address().port);
  await page.locator('#nav [data-id=workers]').click();
  await select(workerId);
  await row(history.at(-1)).waitFor();
  assert.ok(await messages.count()<=40,'初次只挂载最近的消息');
  await action('pending').waitFor();
  const six=row(history[496]), adaptive=row(history[498]);
  await six.scrollIntoViewIfNeeded();
  await action('toggle',six).filter({hasText:'展开全文'}).waitFor();
  for(const i of [495,498,499]) assert.ok(await action('toggle',row(history[i])).isHidden());
  await action('toggle',row(history[497])).waitFor();
  const folded=await height(six);
  await action('toggle',six).click();
  await action('toggle',six).filter({hasText:'收起'}).waitFor();
  assert.ok(await height(six)>folded+10,'展开后可阅读第六行');
  await action('toggle',six).click();
  assert.ok(Math.abs(await height(six)-folded)<2);
  for(const width of [360,320]) {
    await page.setViewportSize({width,height:860});
    await adaptive.scrollIntoViewIfNeeded();
    await action('toggle',adaptive).waitFor();
    assert.ok(await action('toggle',row(history[495])).isHidden());
    const overflow=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll(
      '.chat-column,.cv-head,.cv-stream,.cv-composer')].some(el=>el.scrollWidth>el.clientWidth+1));
    assert.ok(!overflow,'工位横向溢出 '+width);
  }
  await page.setViewportSize(wide);
  await action('toggle',adaptive).waitFor({state:'hidden'});
  await row(history[493]).locator('[data-action=rl-text][data-kind=worker]').click();
  assert.equal(await dialog.locator('.rl-text').innerText(),history[493].content);
  await dialog.locator('[data-action=modal-close]').click();
  const attached=row(history[494]);
  assert.equal(await attached.locator('.room-file').count(),0);
  await attached.locator('[data-action^=rl-]').first().click();
  for(const file of files) await dialog.getByText(basename(file.name),{exact:false}).first().waitFor();
  await dialog.locator('[data-action=modal-close]').click();

  await action('detail',attached).click();
  const detail=dialog.locator('#cv-detail');
  await checkPages('messages',detail.locator('.cv-msg'),20);
  await detail.locator('[data-action=rl-files][data-kind=task]').click();
  for(const file of files) await dialog.getByText(basename(file.name),{exact:false}).first().waitFor();
  await dialog.locator('[data-action=rl-detail]').click();
  const old=detail.locator('.cv-msg').filter({hasText:'旧版说明'}).first();
  await action('toggle',old).click();
  await action('toggle',old).filter({hasText:'收起'}).waitFor();
  const original=row({id:await action('locate',old).getAttribute('data-id')});
  assert.equal(await original.count(),0);
  await action('locate',old).click();
  await dialog.waitFor({state:'hidden'});
  await action('toggle',original).filter({hasText:'收起'}).waitFor();
  assert.ok(await inView(original),'从任务详情返回工位的原消息');
  await action('latest').click();
  await row(history.at(-1)).waitFor();

  const target=history[21];
  assert.equal(await row(target).count(),0);
  await action('history').click();
  await checkPages('results',dialog.locator('.cv-result'),30);
  await dialog.locator('#cv-query').fill('隐藏的矿井跳转规则');
  await dialog.locator('[data-action=cv-locate][data-id="'+target.id+'"]').first().click();
  await dialog.waitFor({state:'hidden'});
  await action('toggle',row(target)).filter({hasText:'收起'}).waitFor();
  assert.ok(await inView(row(target)),'聊天记录可定位到尚未挂载的旧消息');
  await action('latest').click();
  await row(history.at(-1)).waitFor();
  await action('pending').click();
  const approve=page.locator('.cv-stream [data-action=approve][data-id="'+pending.id+'"]');
  await approve.waitFor();
  assert.ok(await inView(approve),'旧申请仍可从最新页定位');
  await action('latest').click();
  await row(history.at(-1)).waitFor();

  const latest=await firstIndex();
  await action('older').click();
  const earlier=await firstIndex();
  assert.ok(earlier>=0 && earlier<latest && await messages.count()<=40);
  const anchor=row(history.slice(earlier+2,latest).find(m=>m.content.length>300));
  await anchor.scrollIntoViewIfNeeded();
  await action('toggle',anchor).click();
  await action('toggle',anchor).filter({hasText:'收起'}).waitFor();
  await draft.fill('还没发送的关卡调整');
  await anchor.evaluate(el=>el.scrollIntoView({block:'start'}));
  const before=await offset(anchor), input=await draft.elementHandle();
  const added=add('后台新增回复');
  await page.waitForFunction(id=>data.messages.some(m=>m.id===id),added.id);
  await action('toggle',anchor).filter({hasText:'收起'}).waitFor();
  assert.ok(Math.abs(await offset(anchor)-before)<4,'后台追加时保持上翻位置');
  assert.ok(await input.evaluate(el=>el===document.querySelector('#chat-text')),'轮询不重建正在输入的草稿');
  assert.equal(await draft.inputValue(),'还没发送的关卡调整');
  await action('latest').click();
  await row(added).waitFor();
  assert.ok(await messages.count()<=40 && await inView(row(added)));
  await select(project.pmId);
  await messages.filter({hasText:'制作人独立记录'}).waitFor();
  assert.equal(await messages.count(),1);
  assert.ok(await action('pending').isHidden());
  assert.ok(await action('older').isHidden());
  assert.equal(await draft.inputValue(),'');
  await select(workerId);
  await row(added).waitFor();
  assert.equal(await draft.inputValue(),'还没发送的关卡调整');
  // The preview prefix stays identical while a long live response grows.
  const partial=long.repeat(6);
  const run=app.store.add('runs',{projectId,workerId,kind:'chat',status:'running',partialText:partial});
  add('汇报核对进度',{role:'user',runId:run.id});
  app.store.tx(()=>{
    for(let i=0;i<37;i++) app.store.add('events',{projectId,workerId,runId:run.id,text:'进度记录 '+i});
  });
  await page.evaluate(()=>refresh(true));
  const live=page.locator('[data-action=cv-toggle][data-id="live-'+run.id+'"]');
  await live.click();
  const body=page.locator('#cv-text-live-'+run.id);
  assert.equal(await body.innerText(),partial);
  const more=partial+'追加的核对结论';
  app.store.patch('runs',run.id,{partialText:more});
  await page.evaluate(()=>refresh(true));
  assert.equal(await body.innerText(),more);
  await live.click();
  assert.equal(await live.getAttribute('aria-expanded'),'false');
  await action('events').last().click();
  await checkPages('events',dialog.locator('.cv-event'),30);
  await dialog.locator('[data-action=modal-close]').click();
  assert.equal(await draft.inputValue(),'还没发送的关卡调整');
  assert.deepEqual(errors,[]);
  console.log('通过工位、任务详情和聊天记录分页、折叠、窄屏重测、清单、旧消息和审批定位、轮询阅读位置与员工草稿隔离检查。');
} finally {
  if(browser) await browser.close();
  await app.close();
  assert.equal(dirname(await realpath(dataDir)),temp);
  await rm(dataDir,{recursive:true,force:true});
}

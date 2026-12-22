// Optional Playwright regression. Keep the full transcript in a disposable workstation.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createServer} from '../server.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const temp=await realpath(tmpdir());
const dataDir=await mkdtemp(join(temp,'alaya-room-history-'));
const app=createServer({dataDir,availability:()=>({codex:true})});
let browser;
try {
  const project=app.studio.action({action:'project.create',name:'记录回归',pm:{name:'制作人',engine:'codex'}});
  const projectId=project.id;
  const files=['关卡一.md','关卡二.md'].map(name=>app.studio.action({action:'project.import',projectId,
    name,contentBase64:Buffer.from(name).toString('base64')}));
  const entry=(text,extra={})=>({id:randomUUID(),role:'worker',workerId:project.pmId,
    createdAt:new Date().toISOString(),text,artifactIds:[],...extra});
  function room(title,entries) {
    const task=app.store.add('tasks',{projectId,title,workflow:'meeting',status:'running',items:[]});
    return app.store.add('meetings',{projectId,title,mode:'collaboration',status:'clarify',revision:1,
      taskId:task.id,hostId:project.pmId,entries,activeRunIds:[],runIds:[],resultArtifactIds:[],
      workerIds:[],reviewerIds:[],reviews:{},threads:{},waves:0});
  }
  const long='请核对战斗中敌人的位置和移动路线。'.repeat(28);
  const history=Array.from({length:494},(_,i)=>entry('历史第'+(i+1)+'条 '+long));
  history[1].text='验收事项\n- 登录\n- 对话\n- 存档\n- 结算\n- 结束\n- 检查跳转';
  history.push(entry('附上两份关卡记录',{artifactIds:files.map(f=>f.id)}),
    entry('恰好五行\n第二行\n第三行\n第四行\n第五行',{role:'user'}),
    entry('恰好六行\n第二行\n第三行\n第四行\n第五行\n第六行'),
    entry('长段落'+long),entry('窄屏换行'+'检查结算画面的按钮与图标'.repeat(13)),entry('简短答复'));
  const main=room('长记录会议',history);
  const other=room('独立会议',[entry('另一个讨论主题')]);
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const wide={width:1440,height:950};
  const page=await browser.newPage({viewport:wide});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const entries=page.locator('.room-transcript .room-entry');
  const message=hasText=>entries.filter({hasText});
  const toggle=row=>row.locator('[data-action=rt-toggle]');
  const nav=id=>page.locator('[data-action=meeting-open][data-id="'+id+'"]');
  const draft=page.locator('#room-text');
  const height=row=>row.evaluate(el=>el.getBoundingClientRect().height);
  const offset=row=>row.evaluate(el=>el.getBoundingClientRect().top-el.closest('.room-transcript').getBoundingClientRect().top);
  const firstNumber=async()=>Number((await entries.first().innerText()).match(/历史第(\d+)条/)[1]);
  await page.goto('http://127.0.0.1:'+app.server.address().port+'/?meeting='+main.id);
  await message('简短答复').waitFor();
  assert.ok(await entries.count()<=60,'首次只渲染最近的发言');
  assert.equal(await entries.locator('.room-file').count(),0,'清单内不提前挂载逐个文件');
  await page.setViewportSize({width:1380,height:810});
  await page.waitForFunction(()=>{
    const box=document.querySelector('.room-transcript');
    return box.scrollHeight-box.scrollTop-box.clientHeight<2;
  });
  await page.setViewportSize(wide);
  const six=message('恰好六行'), adaptive=message('窄屏换行');
  await six.scrollIntoViewIfNeeded();
  await toggle(six).filter({hasText:'展开全文'}).waitFor();
  for(const label of ['恰好五行','简短答复','窄屏换行']) {
    assert.ok(await toggle(message(label)).isHidden(),label+'无需折叠');
  }
  await toggle(message('长段落')).waitFor();
  const folded=await height(six);
  await toggle(six).click();
  await toggle(six).filter({hasText:'收起'}).waitFor();
  assert.ok(await height(six)>folded+10,'展开后能看到第六行');
  await toggle(six).click();
  assert.ok(Math.abs(await height(six)-folded)<2,'收起恢复原高度');

  await page.setViewportSize({width:360,height:800});
  await adaptive.scrollIntoViewIfNeeded();
  await toggle(adaptive).waitFor();
  assert.ok(await toggle(message('恰好五行')).isHidden());
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.setViewportSize(wide);
  await toggle(adaptive).waitFor({state:'hidden'});
  await message('附上两份关卡记录').locator('[data-action^=rl-]').first().click();
  const dialog=page.locator('#dialog[open]');
  for(const file of files) await dialog.getByText(basename(file.name),{exact:false}).first().waitFor();
  await dialog.locator('#rl-search').fill('关卡一');
  assert.equal(await dialog.locator('.rl-row').count(),1);
  await dialog.locator('[data-action=rl-preview]').click();
  await dialog.getByRole('link',{name:'下载文件'}).waitFor();
  await page.keyboard.press('Escape');
  await dialog.locator('.rl-row').waitFor();
  assert.equal(await dialog.locator('#rl-search').inputValue(),'关卡一');
  await dialog.locator('[data-action=modal-close]').click();
  await page.locator('[data-action=rt-search]').click();
  await dialog.locator('#rt-query').fill('检查跳转');
  await dialog.locator('[data-action=rt-jump]').click();
  await message('验收事项').locator('[data-action=rl-text]').click();
  await dialog.locator('.rl-text').filter({hasText:'检查跳转'}).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-action=rt-latest]').click();

  const latestStart=await firstNumber();
  await page.locator('[data-action=rt-older]').click();
  assert.ok(await firstNumber()<latestStart,'向前翻阅可看到较早发言');
  const earlier=message('历史第'+(await firstNumber()+2)+'条');
  await earlier.scrollIntoViewIfNeeded();
  await toggle(earlier).click();
  await toggle(earlier).filter({hasText:'收起'}).waitFor();
  await draft.fill('尚未发送的补充意见');
  await earlier.evaluate(el=>el.scrollIntoView({block:'start'}));
  const before=await offset(earlier);
  const oldNode=await earlier.elementHandle();
  const oldInput=await draft.elementHandle();
  // Wait for an actual background state update while the reader is above the latest page.
  app.store.patch('meetings',main.id,{title:'长记录会议更新',revision:2,entries:[...history,entry('后台新增发言')]});
  await nav(main.id).filter({hasText:'长记录会议更新'}).waitFor();
  await toggle(earlier).filter({hasText:'收起'}).waitFor();
  assert.ok(Math.abs(await offset(earlier)-before)<4,'轮询后保持阅读位置');
  assert.ok(await oldNode.evaluate(el=>el.isConnected),'追加消息不会重建旧气泡');
  assert.ok(await oldInput.evaluate(el=>el.isConnected),'后台更新不会重建输入框');
  assert.equal(await draft.inputValue(),'尚未发送的补充意见');
  assert.equal(await draft.evaluate(el=>el.form.dataset.revision),'2');
  await page.locator('.rt-signal [data-action=rt-reply]').click();
  await message('后台新增发言').waitFor();
  assert.ok(await entries.count()<=60);
  assert.match(await entries.last().innerText(),/后台新增发言/);

  await nav(other.id).click();
  await message('另一个讨论主题').waitFor();
  assert.equal(await entries.count(),1);
  assert.equal(await draft.inputValue(),'');
  assert.ok(await page.locator('[data-action=rt-older]').isHidden());
  await nav(main.id).click();
  await message('后台新增发言').waitFor();
  assert.equal(await draft.inputValue(),'尚未发送的补充意见');
  assert.deepEqual(errors,[]);
  console.log('通过长会议分段浏览、五行折叠、窄屏重测、附件清单、轮询阅读位置和草稿隔离检查。');
} finally {
  if(browser) await browser.close();
  await app.close();
  assert.equal(dirname(await realpath(dataDir)),temp);
  await rm(dataDir,{recursive:true,force:true});
}

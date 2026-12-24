// Optional browser integration test, same environment as people-check.mjs.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,realpath,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from '../server.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH || 'playwright');
const root=await mkdtemp(join(await realpath(tmpdir()),'alaya-tools-'));
let builds=0,cancelled=false;
const unityEditor={
  async resolveUnityEditor(){return 'mock';},
  async runUnityEditor({outputDir,signal,onEvent}) {
    builds++;
    if(builds===3) {
      onEvent('等待停止测试');
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      cancelled=true;
      return {ok:false,error:'cancelled'};
    }
    await mkdir(outputDir,{recursive:true});
    await writeFile(join(outputDir,'Test.exe'),'test player');
    if(builds===4) await writeFile(join(outputDir,'Editor.log'),'not for delivery');
    return {ok:true,executable:'Test.exe',exitCode:0};
  }
};
const workstation=()=>createServer({unityEditor,dataDir:join(root,'.studio'),availability:()=>({codex:true})});
let app=workstation();
let browser;
try {
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const project=app.studio.action({action:'project.create',name:'测试项目',pm:{name:'测试',role:'测试工具',engine:'codex'}});
  const dir=app.store.sharedWorkspace(project.id);
  browser=await chromium.launch({executablePath:process.env.ALAYA_BROWSER || undefined,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1600,height:900}});
  page.setDefaultTimeout(6000);
  page.on('pageerror',err=>console.error(err));
  await page.goto('http://127.0.0.1:'+app.server.address().port);
  const toolsTab='#nav [data-id="delivery"] + [data-id="tools"]';
  await page.click(toolsTab);
  assert.equal(await page.getAttribute(toolsTab,'aria-current'),'page');
  assert.equal(await page.locator('#project-tools,#tool-shortcuts,dialog[open]').count(),0);
  await page.reload();
  await page.waitForSelector('#workspace #tools-list');
  await page.click('#nav [data-id="delivery"]');
  assert.equal(await page.locator('#tools-list').count(),0);
  await page.click(toolsTab);
  await page.getByText(/还没有工具/).waitFor();
  await mkdir(join(dir,'ProjectTools'));
  await writeFile(join(dir,'hello.txt'),'读取成功');
  const file=join(dir,'ProjectTools','inspect.html');
  const source=`<!-- alaya-tool {"name":"检查","icon":"🔍","description":"读取文件","workspace":true} -->
    <body><script>(async()=>{
      const files=await alaya.list();
      if(files.some(f=>f.name==='hello.txt')) document.body.textContent=new TextDecoder().decode(await alaya.read('hello.txt'));
    })()</script>`;
  await writeFile(file,source);
  await page.click('.tool-row');
  await page.click('[data-action="tools-allow"]');
  const result=page.frameLocator('#tool-frame').getByText('读取成功');
  await result.waitFor();
  await page.keyboard.press('Escape');
  await page.click('.tool-row');
  await result.waitFor();
  await page.keyboard.press('Escape');
  await writeFile(file,source+'<!-- changed -->');
  await page.click('.tool-row');
  await page.waitForSelector('#tool-permission');
  await page.keyboard.press('Escape');
  const meta={name:'本地测试',icon:'文',description:'写回工程',workspace:true,writes:['输出/检查.txt'],
    commands:[{id:'verify',program:process.execPath,args:['-e',"console.log(require('fs').readFileSync('输出/检查.txt','utf8'))"]}]};
  await writeFile(file,`<!-- alaya-tool ${JSON.stringify(meta)} -->
    <body><script>(async()=>{
      await alaya.write('输出/检查.txt','本地成功');
      const {code,stdout}=await alaya.run('verify');
      document.body.textContent=code+' '+stdout;
    })().catch(err=>document.body.textContent=err.message)</script>`);
  await page.click('.tool-row');
  assert.equal(await page.locator('#tool-remember').isChecked(),true);
  assert.match(await page.locator('#tool-permission').innerText(),/输出\/检查.txt/);
  await assert.rejects(readFile(join(dir,'输出','检查.txt')),{code:'ENOENT'});
  await page.check('#tool-remember');
  await page.click('[data-action="tools-allow"]');
  const local=page.frameLocator('#tool-frame').getByText('0 本地成功');
  await local.waitFor();
  assert.equal(await readFile(join(dir,'输出','检查.txt'),'utf8'),'本地成功');
  await page.goto('about:blank');
  await app.close();
  app=workstation();
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  await page.goto('http://127.0.0.1:'+app.server.address().port);
  await page.click(toolsTab);
  await page.click('.tool-row');
  await local.waitFor();
  await page.click('#dialog-body [data-action="modal-close"]');
  await page.click('[data-action="tools-revoke"]');
  await page.click('.tool-row');
  await page.waitForSelector('#tool-permission');
  await page.uncheck('#tool-remember');
  await page.click('[data-action="tools-allow"]');
  await local.waitFor();
  await page.click('#dialog-body [data-action="modal-close"]');
  await page.click('.tool-row');
  await page.waitForSelector('#tool-permission');
  await page.keyboard.press('Escape');
  for(const [name,body] of [['Assets/test.cs','test'],['Packages/manifest.json','{}'],
      ['ProjectSettings/ProjectVersion.txt','m_EditorVersion: 2022.3.62f3\n']]) {
    await mkdir(join(dir,name.split('/')[0]),{recursive:true});
    await writeFile(join(dir,name),body);
  }
  await writeFile(file,'<!-- alaya-tool {"name":"测试构建","icon":"建","description":"模拟构建","unityBuild":true,"downloadZip":true} -->\n'+
    '<body><script>(async()=>{const r=await alaya.buildUnityWindows();'+
    'const s=await alaya.getBuildStatus(r.taskId);await alaya.downloadZip(s.output);document.body.textContent=s.status;'+
    '})().catch(e=>document.body.textContent=e.message)</script>');
  for(let i=0;i<2;i++) {
    const download=page.waitForEvent('download',{timeout:20000});
    await page.click('.tool-row');
    if(i===0) {
      assert.match(await page.locator('#tool-permission').innerText(),/沙箱外/);
      await page.click('[data-action="tools-allow"]');
    }
    const item=await download;
    assert.match(item.suggestedFilename(),/\.zip$/);
    assert.ok((await readFile(await item.path())).includes('Test.exe'));
    await page.frameLocator('#tool-frame').getByText('succeeded').waitFor();
    await page.keyboard.press('Escape');
  }
  assert.equal(builds,2);
  await page.click('.tool-row');
  await page.getByText(/等待停止测试/).waitFor();
  await page.click('#dialog-body [data-action="modal-close"]');
  for(let i=0;i<100 && !cancelled;i++) await new Promise(resolve=>setTimeout(resolve,30));
  assert.ok(cancelled);
  while(!app.studio.idle()) await new Promise(resolve=>setTimeout(resolve,30));
  await page.click('.tool-row');
  const failure=page.frameLocator('#tool-frame').getByText(/无法发布 Unity 构建/);
  const message=await failure.innerText({timeout:12000});
  const name=message.match(/unity-publish-[a-f0-9-]+\.json/)[0];
  const record=JSON.parse(await readFile(join(root,'.studio',name),'utf8'));
  assert.equal(record.path,'Player/Editor.log');
  assert.equal(record.code,'VALIDATION');
  assert.equal(record.projectId,project.id);
  assert.equal(name,'unity-publish-'+record.taskId+'.json');
  assert.ok(!message.includes(root));
  await page.keyboard.press('Escape');
  assert.equal(app.store.rows('approvals').length,0);
  assert.equal(app.store.rows('runs').length,0);
} finally {
  await browser?.close();
  await app.close();
  assert.equal(await realpath(root),root);
  await rm(root,{recursive:true,force:true});
}

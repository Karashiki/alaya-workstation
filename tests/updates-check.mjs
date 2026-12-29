// Optional Windows + Playwright integration test. A disposable key and local
// GitHub responses exercise the real installer, restart and rollback.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync,spawn} from 'node:child_process';
import {generateKeyPairSync,sign} from 'node:crypto';
import {cpSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {archiveName,signingMessage,verifyAsset} from '../update-source.mjs';
import {VERSION,compareVersions} from '../version.mjs';
import {lead} from './team.mjs';

const serve=process.argv[2]==='serve';
// Set ALAYA_TEST_UPGRADE_FROM to exercise two signed release archives
// directly. No credentials or running installations are used by this test.
const signed=!!process.env.ALAYA_TEST_UPGRADE_FROM;
const current=process.env.ALAYA_TEST_UPGRADE_FROM || VERSION;
if(signed) assert.ok(compareVersions(current,VERSION)<0);
const base=serve?process.argv[3]:realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-e2e-')));
const root=join(base,'Alaya'),dir=join(root,'.studio'),src=join(base,'src');
const [major,minor,patch]=VERSION.split(/[-+]/,1)[0].split('.');
const bump=n=>[major,minor,Number(patch)+n].join('.');
const next=signed?VERSION:bump(1),incomplete=bump(signed?1:2),tagOnly=bump(signed?2:3),repo='test/program';
const dist=join(signed?dirname(import.meta.dirname):src,'dist');
const zip=archiveName(next),asset=join(dist,zip);
const readJSON=file=>JSON.parse(readFileSync(file,'utf8'));

if(serve) {
  const load=file=>import(pathToFileURL(join(root,file+'.mjs')));
  const {createServer}=await load('server');
  const {runWorkstation}=await load('lifecycle');
  const {openSource}=await load('update-source');
  const files=[readFileSync(asset),readFileSync(asset+'.sig')];
  const assets=files.map((buf,i)=>({id:i+1,size:buf.length,name:zip+(i?'.sig':''),state:'uploaded'}));
  let checks=0;
  const fetcher=async (url,options)=>{
    assert.equal(new Headers(options.headers).has('authorization'),false);
    const path=new URL(url).pathname;
    if(path.endsWith('/program')) return Response.json({id:48,private:false,visibility:'public',full_name:repo});
    if(path.endsWith('/tags')) return Response.json([{name:'v'+tagOnly},{name:'v'+next}]);
    if(path.endsWith('/releases')) return Response.json(++checks===1?[]:[
      {tag_name:'v'+incomplete,assets:[]},
      {tag_name:'v'+next,body:'测试 <script>bad()</script>',assets}
    ]);
    assert.match(path,/\/releases\/assets\/[12]$/);
    return new Response(files[Number(path.at(-1))-1]);
  };
  await runWorkstation({dir,port:0,open:args=>createServer({...args,availability:()=>({codex:true}),
    updateOptions:{source:(repo,cwd)=>openSource(repo,cwd,{credentials:async()=>assert.fail('公开源无需凭据'),fetcher})}})});
} else {
  const {chromium}=createRequire(import.meta.url)(process.env.ALAYA_PLAYWRIGHT_PATH||'playwright');
  const project=dirname(import.meta.dirname);
  let browser,page,child;
  const errors=[];
  try {
    if(signed) {
      for(const name of [archiveName(current,true),zip]) {
        verifyAsset(name,readFileSync(join(dist,name)),readFileSync(join(dist,name+'.sig')));
      }
      execFileSync('tar.exe',['-xf',join(dist,archiveName(current,true)),'-C',base],{windowsHide:true});
    } else {
      for(const path of [...readdirSync(project).filter(f=>f.endsWith('.mjs')),'public','release','start.cmd','stop.bat','package.json'])
        cpSync(join(project,path),join(src,path),{recursive:true});
      const {publicKey,privateKey}=generateKeyPairSync('ed25519');
      const pem=publicKey.export({type:'spki',format:'pem'});
      writeFileSync(join(src,'update-key.mjs'),'export const PUBLISHER_KEY='+JSON.stringify(pem));
      const build=(version,...args)=>{
        const pkg=join(src,'package.json');
        writeFileSync(pkg,JSON.stringify({...readJSON(pkg),version}));
        execFileSync(process.execPath,[join(src,'release','build-update.mjs'),...args],{cwd:src,windowsHide:true});
      };
      build(current,'--fresh');
      execFileSync('tar.exe',['-xf',join(src,'dist',archiveName(current,true)),'-C',base],{windowsHide:true});
      build(next);
      writeFileSync(asset+'.sig',sign(null,signingMessage(zip,readFileSync(asset)),privateKey).toString('base64')+'\n');
    }
    const env={...process.env,ALAYA_DATA_DIR:dir};
    child=spawn(process.execPath,[import.meta.filename,'serve',base],{cwd:root,env,windowsHide:true,stdio:['ignore','pipe','inherit']});
    const origin=await new Promise((done,fail)=>{
      const timeout=setTimeout(()=>fail(Error('startup timeout')),30000);
      child.stdout.on('data',buf=>{
        const port=String(buf).match(/localhost:(\d+)/)?.[1];
        if(port){clearTimeout(timeout);done('http://127.0.0.1:'+port);}
      });
      child.on('exit',()=>{clearTimeout(timeout);fail(Error('startup failed'));});
    });
    const api=async(path,body)=>{
      const res=await fetch(origin+'/api/'+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
      const data=await res.json();
      assert.ok(res.ok,data.error);
      return data;
    };
    browser=await chromium.launch({headless:true,executablePath:process.env.ALAYA_BROWSER,chromiumSandbox:true});
    page=await browser.newPage({viewport:{width:1366,height:870}});
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(origin);
    const click=act=>page.locator('#update-root [data-action=update-'+act+']').click();
    const submit=async form=>{
      const result=page.waitForResponse(res=>res.url().endsWith('/api/action'));
      await page.locator('[data-form=update-'+form+'] [type=submit]').click();
      const response=await result;
      assert.ok(response.ok(),await response.text());
    };
    const wait=async version=>{
      await page.waitForFunction(v=>document.querySelector('#studio-version')?.textContent==='v'+v,version,{timeout:60000});
      let status;
      for(let i=0;i<50;i++) {
        status=await api('updates');
        if(status.result?.toVersion===version) break;
        await delay(100);
      }
      assert.equal(status.version,version);
      assert.equal(status.result?.toVersion,version);
      assert.equal(status.result.ok,true);
      assert.equal(status.dirty,false);
      assert.equal(status.repo,repo);
      console.log('启动和校验通过',version);
    };
    await page.locator('#studio-settings').click();
    const field=page.locator('#update-root [name=repo]');
    const official='karashiki/alaya-workstation';
    assert.equal(await field.inputValue(),official);
    await field.fill(repo);
    await click('official');
    assert.equal(await field.inputValue(),official);
    await field.fill(repo);
    if(next.includes('-')) await page.locator('#update-root [name=channel]').selectOption('preview');
    assert.ok(await page.locator('[data-action=update-check]').isDisabled());
    await submit('configure');
    await click('check');
    await page.locator('#update-tag').filter({hasText:'v'+tagOnly}).waitFor();
    assert.equal(await page.locator('#update-latest').textContent(),'—');
    assert.equal(await page.locator('[data-action=update-install]').count(),0);
    const link=page.locator('#update-root a');
    assert.equal(await link.getAttribute('href'),'https://github.com/'+repo+'/releases');
    assert.equal(await link.getAttribute('rel'),'noopener noreferrer');
    await click('check');
    await page.locator('#update-root .update-release').waitFor();
    assert.equal(await page.locator('#update-local').textContent(),'v'+current);
    assert.equal(await page.locator('#update-latest').textContent(),'v'+incomplete);
    assert.equal(await page.locator('#update-tag').textContent(),'v'+tagOnly);
    assert.equal(await page.locator('.update-release h3').textContent(),'更新包 v'+next);
    assert.match(await page.locator('#update-root').innerText(),/缺少可用的更新包或签名/);
    assert.equal(await page.locator('#update-root script').count(),0);
    await page.setViewportSize({width:360,height:760});
    assert.ok(await page.locator('#dialog').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await page.setViewportSize({width:1366,height:870});
    if(process.env.ALAYA_TEST_SCREENSHOT) await page.screenshot({path:process.env.ALAYA_TEST_SCREENSHOT});
    await click('install');
    assert.equal(await page.locator('[data-form=update-install]').getAttribute('data-id'),next);
    await submit('install');
    await wait(next);
    if(signed) assert.equal((await api('state')).providers.length,14);
    await api('action',{action:'project.create',name:'保留这个项目',pm:lead});
    await click('open');
    await click('rollback');
    await submit('rollback');
    await wait(current);
    const data=await api('state');
    assert.equal(data.projects[0].name,'保留这个项目');
    assert.deepEqual(errors,[]);
    console.log('升级与回退均通过，保留新版运行期间的项目。');
  } catch(error) {
    console.error(await page?.locator('body').innerText().catch(()=>''),errors);
    throw error;
  } finally {
    await browser?.close();
    if(child) execFileSync(process.execPath,[join(root,'server.mjs'),'--stop'],{cwd:root,
      env:{...process.env,ALAYA_DATA_DIR:dir},windowsHide:true});
    assert.equal(realpathSync.native(base),base);
    rmSync(base,{recursive:true,maxRetries:6});
  }
}

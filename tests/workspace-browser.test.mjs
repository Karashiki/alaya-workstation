import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createServer } from '../server.mjs';

async function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-workspace-browser-')));
  const app=createServer({dataDir:join(root,'.studio'),availability:()=>({}),agent:async()=>assert.fail('只读请求不应执行任务')});
  t.after(async()=>{
    await app.close();
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,force:true});
  });
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const {store}=app;
  const project=store.createProject('示例工程');
  const workspace=store.sharedWorkspace(project.id);
  const endpoint='http://127.0.0.1:'+app.server.address().port+'/api/projects/'+project.id+'/workspace';
  function write(name,body='fixture') {
    const file=join(workspace,name);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,body);
    return file;
  }
  const folder=(name='')=>fetch(endpoint+'?path='+encodeURIComponent(name));
  const file=(name,options={},download=false)=>fetch(endpoint+'/file?path='+encodeURIComponent(name)+(download?'&download=1':''),options);
  const images=async(query='')=>{
    const response=await fetch(endpoint+'/images'+query);
    assert.equal(response.status,200);
    return (await response.json()).images;
  };
  return {root,store,project,workspace,endpoint,write,folder,file,images};
}

test('工作区逐层显示当前项目源文件和空目录，文件名保留原样，不产生交付记录',async t=>{
  const {store,project,workspace,endpoint,write,folder,file}=await fixture(t);
  const other=store.createProject('其他项目');
  writeFileSync(join(store.sharedWorkspace(other.id),'unrelated.md'),'其他项目');
  writeFileSync(join(project.workspace,'Shared','draft.txt'),'未交付');
  const revision=store.revision();
  const name='游戏 #1 + 100% &.cs';
  const script=write('Assets/代码/'+name,'新脚本');
  mkdirSync(join(workspace,'Empty'));
  write('a10.txt');
  write('a2.txt');
  const top=await (await fetch(endpoint)).json();
  assert.equal(top.path,'');
  assert.deepEqual(top.entries.map(e=>e.name),['Assets','Empty','a2.txt','a10.txt']);
  assert.deepEqual(await (await folder('Empty')).json(),{path:'Empty',entries:[]});
  assert.deepEqual(await (await folder('Assets')).json(),{path:'Assets',entries:[{name:'代码',directory:true}]});
  const nested=await (await folder('Assets/代码')).json();
  const modifiedAt=nested.entries[0].modifiedAt;
  assert.equal(new Date(modifiedAt).toISOString(),modifiedAt);
  assert.deepEqual(nested,{path:'Assets/代码',entries:[{name,directory:false,kind:'text',size:9,modifiedAt}]});
  assert.equal(await (await file('Assets/代码/'+name)).text(),'新脚本');
  unlinkSync(script);
  assert.deepEqual((await (await folder('Assets/代码')).json()).entries,[]);
  assert.equal(store.revision(),revision);
  assert.deepEqual(store.rows('artifacts'),[]);
});

test('工作区提供安全预览、显式下载、HEAD 和字节范围请求',async t=>{
  const {write,file}=await fixture(t);
  for(const [name,mime] of [['角色.png','image/png'],['道具.svg','image/svg+xml'],['脚本.js','text/plain'],
    ['index.html','text/plain'],['theme.css','text/plain'],['play.mp4','video/mp4'],['audio.m4a','audio/mp4']]) {
    write(name,'<script>1</script>');
    const response=await file(name);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type').split(';')[0],mime);
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.match(response.headers.get('content-security-policy'),/sandbox; default-src 'none'/);
    assert.match(response.headers.get('content-disposition'),/^inline/);
    assert.equal(await response.text(),'<script>1</script>');
  }
  for(const name of ['图.png','说明.pdf','setup.exe']) {
    write('sub/'+name);
    const response=await file('sub/'+name,{},name==='图.png');
    assert.equal(response.headers.get('content-disposition'),"attachment; filename*=UTF-8''"+encodeURIComponent(name));
    assert.equal(await response.text(),'fixture');
  }
  write('empty.txt','');
  assert.equal(await (await file('empty.txt')).text(),'');
  write('music.ogg','0123456789');
  const head=await file('music.ogg',{method:'HEAD'});
  assert.equal(head.headers.get('content-length'),'10');
  assert.equal(await head.text(),'');
  const range=await file('music.ogg',{headers:{range:'bytes=3-6'}});
  assert.equal(range.status,206);
  assert.equal(range.headers.get('content-range'),'bytes 3-6/10');
  assert.equal(await range.text(),'3456');
  assert.equal((await file('music.ogg',{headers:{range:'bytes=30-'} })).status,416);
});

test('目录、图片与直接下载均排除输入、浏览器数据、缓存和敏感文件，保留非根 Unity 同名目录',async t=>{
  const {write,folder,file,images,endpoint,project}=await fixture(t);
  write('ProjectSettings/ProjectVersion.txt');
  write('Assets/Library/pass.png');
  write('browser/Local State');
  for(const source of ['.inputs','Library','Temp','Logs','obj','UserSettings','node_modules','.alaya-tmp','.sworld-tmp','.git',
    '.hg','.svn','.bzr','.venv','__pycache__','.ssh','.aws','browser/Default','qa-profile-test-edge/Crashpad']) {
    write(source+'/skip.png');
    assert.equal((await folder(source)).status,404,source);
    assert.equal((await file(source+'/skip.png')).status,404,source);
  }
  for(const name of ['.env','.env.local','secret.pem','credentials.json','access-token.txt']) {
    write(name);
    assert.equal((await file(name)).status,404,name);
  }
  assert.deepEqual((await (await folder()).json()).entries.map(e=>e.name),['Assets','ProjectSettings']);
  assert.deepEqual((await images()).map(e=>e.path),['Assets/Library/pass.png']);
  for(const path of ['..','../draft.txt','Assets/../ProjectSettings','/Assets','Assets/','Assets//Library','Assets/.',
    'Assets\\Library','C:/Windows','NUL','pass.png:stream','trailing.','space ','x\u0000','%2e%2e/missing']) {
    for(const read of [folder,file]) {
      const response=await read(path);
      assert.equal(response.status,404,path);
      assert.deepEqual(await response.json(),{error:'工作区文件或目录不可用'});
    }
  }
  assert.equal((await file('')).status,404);
  assert.equal((await file('Assets')).status,404);
  assert.equal((await folder('Assets/Library/pass.png')).status,404);
  assert.equal((await fetch(endpoint.replace(project.id,'missing'))).status,404);
});

test('图库按同项目图片尺寸筛选内容比较，刷新能检测变动，缺失工作区返回空图库',async t=>{
  const {store,project,workspace,images,write,folder}=await fixture(t);
  const other=store.createProject('别的工程');
  const digest=text=>createHash('sha256').update(text).digest('hex');
  const addImage=(p,text)=>store.add('artifacts',{kind:'image',projectId:p.id,size:text.length,hash:digest(text)});
  addImage(other,'other');
  const source=write('图片/工程.PNG','test');
  write('图片/外部.jpg','other');
  write('图片/工程.PNG.meta','test');
  assert.deepEqual((await images()).map(item=>item.hash),[null,null]);
  addImage(project,'test');
  const current=async()=>Object.fromEntries((await images()).map(item=>[item.path,item]));
  const first=await current();
  assert.equal(first['图片/工程.PNG'].hash,digest('test'));
  assert.equal(first['图片/外部.jpg'].hash,null);
  assert.equal(first['图片/工程.PNG'].size,4);
  assert.equal(new Date(first['图片/工程.PNG'].modifiedAt).toISOString(),first['图片/工程.PNG'].modifiedAt);
  assert.deepEqual(await current(),first);
  write('图片/工程.PNG','next');
  utimesSync(source,1000,1000);
  assert.equal((await current())['图片/工程.PNG'].hash,digest('next'));
  renameSync(workspace,workspace+'-saved');
  assert.deepEqual(await images(),[]);
  assert.equal((await folder()).status,404);
});

test('完整图库身份可用于同步签入，拒绝旧版本、猜测哈希、非图片、不可见路径及其他工程',async t=>{
  const {store,project,images,write}=await fixture(t);
  const other=store.createProject('其他项目');
  const digest=text=>createHash('sha256').update(text).digest('hex');
  const name='Library/角色.png', hash=digest('hero');
  const file=write(name,'hero');
  write('天空.svg','sky');
  write('copy.txt','hero');
  write('.inputs/角色.png','hero');
  const check=(path=name,value=hash,id=project.id)=>store.checkedImageHash(id,path,value);
  assert.throws(()=>check(),/刷新图库/);
  assert.deepEqual((await images('?hash=0')).map(i=>i.hash),[null,null]);
  const all=await images('?hash=1');
  assert.deepEqual(Object.fromEntries(all.map(i=>[i.path,i.hash])),{[name]:hash,'天空.svg':digest('sky')});
  assert.deepEqual((await images()).map(i=>i.hash),[null,null]);
  assert.equal(store.tx(()=>check()),hash);
  assert.deepEqual(store.rows('imageNotes'),[]);
  for(const invalid of ['not-a-hash',digest('sky'),null,42,{},[hash]]) assert.throws(()=>check(name,invalid),/刷新图库/);
  for(const invalid of ['copy.txt','.inputs/角色.png','../'+name,'/foo.png',null,42,{}]) assert.throws(()=>check(invalid),/刷新图库/);
  assert.throws(()=>check(name,hash,other.id),/刷新图库/);
  write(name,'mage');
  utimesSync(file,2000,2000);
  assert.throws(()=>check(),/刷新图库/);
  await images('?hash=1');
  assert.throws(()=>check(),/刷新图库/);
  assert.equal(check(name,digest('mage')),digest('mage'));
  write('ProjectSettings/ProjectVersion.txt');
  assert.throws(()=>check(name,digest('mage')),/刷新图库/);
  unlinkSync(file);
  assert.throws(()=>check(name,digest('mage')),/刷新图库/);
});

test('千图并发请求共用读取，中断一个等待者保留其他请求，刷新只重读变化的文件',async t=>{
  const {store,workspace,project}=await fixture(t);
  const total=1025;
  for(let i=0;i<total;i++) writeFileSync(join(workspace,i+'.png'),String(i));
  const original=fsPromises.open;
  let opens=0;
  const hook=t.mock.method(fsPromises,'open',(...args)=>{
    opens++;
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const read=signal=>store.workspaceImages(project.id,{allHashes:true,signal});
    const controller=new AbortController();
    const cancelled=read(controller.signal);
    const active=read();
    controller.abort();
    await assert.rejects(cancelled,{name:'AbortError'});
    const first=await active;
    assert.equal(first.length,total);
    assert.equal(opens,total);
    assert.deepEqual(await read(),first);
    assert.equal(opens,total);
    writeFileSync(join(workspace,'0.png'),'changed');
    const changed=await read();
    assert.equal(opens,total+1);
    assert.equal(changed.find(i=>i.path==='0.png').hash,createHash('sha256').update('changed').digest('hex'));
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('最后一个读取者中断后可以重新获取完整图库',async t=>{
  const {store,project,write}=await fixture(t);
  for(let i=0;i<10;i++) write(i+'.png',Buffer.alloc(65536,i));
  const controller=new AbortController();
  const stopped=store.workspaceImages(project.id,{allHashes:true,signal:controller.signal});
  controller.abort();
  await assert.rejects(stopped,{name:'AbortError'});
  await assert.rejects(store.workspaceImages(project.id,{allHashes:true,signal:controller.signal}),{name:'AbortError'});
  const images=await store.workspaceImages(project.id,{allHashes:true});
  assert.equal(images.length,10);
  assert.ok(images.every(i=>i.hash));
});

test('工作区拒绝硬链接、目录链接以及被替换的根，错误不包含本地路径',async t=>{
  const {root,workspace,folder,file,images,endpoint}=await fixture(t);
  const external=join(root,'private');
  mkdirSync(external);
  writeFileSync(join(external,'external.png'),'private');
  const link=name=>symlinkSync(external,name,process.platform==='win32'?'junction':'dir');
  try {
    linkSync(join(external,'external.png'),join(workspace,'hard.png'));
    link(join(workspace,'linked'));
  } catch(error) {
    if (['EPERM','EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接');
    throw error;
  }
  assert.equal((await file('hard.png')).status,404);
  assert.deepEqual((await (await folder()).json()).entries,[]);
  assert.deepEqual(await images(),[]);
  assert.equal((await folder('linked')).status,404);
  assert.equal((await file('linked/external.png')).status,404);
  renameSync(workspace,workspace+'-saved');
  link(workspace);
  for (const response of [await folder(),await file('external.png'),await fetch(endpoint+'/images')]) {
    assert.equal(response.status,404);
    assert.deepEqual(await response.json(),{error:'工作区文件或目录不可用'});
  }
});

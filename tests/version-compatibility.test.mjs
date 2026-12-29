import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStore} from '../store.mjs';
import {exportProject,importProject,localFingerprint} from '../sync-snapshot.mjs';
import {VERSION,MINIMUM_STUDIO_VERSION,HANDOFF_SCHEMA,assertControl,compareVersions,
  compatibility,isVersion,syncMetadata} from '../version.mjs';

test('版本比较遵守语义化版本优先级，忽略构建标记且不丢失大整数精度',()=>{
  assert.equal(VERSION,JSON.parse(readFileSync(new URL('../package.json',import.meta.url))).version);
  const order=['0.1.9','0.1.10','1.0.0-alpha','1.0.0-alpha.1','1.0.0-alpha.beta','1.0.0-beta',
    '1.0.0-beta.2','1.0.0-beta.11','1.0.0-rc.1','1.0.0','1.0.1','2.0.0'];
  for(const [i,a] of order.entries()) {
    assert.ok(isVersion(a));
    for(const [j,b] of order.entries()) assert.equal(compareVersions(a,b),Math.sign(i-j));
  }
  assert.equal(compareVersions('1.0.0-rc.1+001','1.0.0-rc.1+002'),0);
  assert.equal(compareVersions('1.2.3-9007199254740993','1.2.3-9007199254740992'),1);
  assert.equal(compareVersions('2.2.3-01x','2.2.3-2'),1);
  for(const bad of [null,1,{},'v1.2.3','1.2.3.4',' 1.2.3','1.2.3\n','1.0','01.2.3','1.02.0',
    '1.0.00','1.0.0-01','1.0.0-rc.00','1.0.0-a..b','1.0.0+','1.0.0+ab_3','1.0.0+1.']) {
    assert.equal(isVersion(bad),false,String(bad));
    assert.throws(()=>compareVersions(VERSION,bad),/版本号/);
  }
});

test('允许无元数据的旧交接和同协议的新工作站，拒绝不兼容的控制、快照及请求',()=>{
  const current={schema:HANDOFF_SCHEMA,...syncMetadata()};
  const future={...syncMetadata(),studioVersion:'999.0.0'};
  assert.equal(assertControl({schema:1}).studioVersion,'0.1.0');
  assert.equal(assertControl({...current,...future}).incompatible,false);
  assert.equal(compatibility(current).minimumStudioVersion,MINIMUM_STUDIO_VERSION);
  for(const record of [
    {},{schema:0},{schema:99},{schema:1,studioVersion:VERSION},
    {...current,minimumStudioVersion:'999.0.0',studioVersion:'999.0.0'},
    {...current,minimumStudioVersion:null},{...current,syncVersion:'1'},
    {...current,snapshot:{...future,dataVersion:2}},
    {...current,owner:{...future,syncVersion:2}},
    {...current,request:{mode:'stop',...future,minimumStudioVersion:'999.0.0'}}
  ]) assert.throws(()=>assertControl(record),{code:'INCOMPATIBLE_VERSION'});
});

test('0.5.0 可接管已知试用版的旧快照，保留原始版本与发布渠道排序',()=>{
  const current={schema:HANDOFF_SCHEMA,...syncMetadata()};
  const old={...current,studioVersion:'2.0.0-preview.12',minimumStudioVersion:'2.0.0-preview.10'};
  const result=assertControl({...old,snapshot:old,request:current,owner:current});
  assert.equal(result.studioVersion,old.studioVersion);
  assert.equal(result.minimumStudioVersion,old.minimumStudioVersion);
  assert.ok(compareVersions('2.0.0-preview.12','0.5.0')>0);
  assert.equal(compatibility({...old,studioVersion:'2.0.0-preview.9'}).incompatible,true);
  assert.equal(compatibility({...old,studioVersion:'2.0.0-preview.13',minimumStudioVersion:'2.0.0-preview.13'}).incompatible,true);
  assert.throws(()=>assertControl({...current,minimumStudioVersion:'0.5.0',owner:old}),{code:'INCOMPATIBLE_VERSION'});
});

test('升级后能比对旧摘要，未知快照版本在修改项目文件和数据前被拦截',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alaya-version-'));
  const a=createStore(join(root,'a')),b=createStore(join(root,'b'));
  t.after(()=>{a.close();b.close();rmSync(root,{recursive:true,force:true});});
  const {id}=a.createProject('接管');
  const dir=join(root,'export'),index=join(dir,'state','snapshot.json');
  writeFileSync(join(a.sharedWorkspace(id),'file.txt'),'远程版本');
  await exportProject(a,id,dir);
  const data=JSON.parse(readFileSync(index,'utf8'));
  for(const [key,value] of Object.entries(syncMetadata())) assert.equal(data[key],value);
  const install=async payload=>{
    const raw=JSON.stringify(payload);
    writeFileSync(index,raw);
    const hash=createHash('sha256').update(raw).digest('hex');
    await importProject(b,id,dir,hash);
    return hash;
  };
  const legacy={...data};
  for(const key of Object.keys(syncMetadata())) delete legacy[key];
  assert.equal(await install(legacy),await localFingerprint(b,id,null));
  const previous={...syncMetadata(),studioVersion:'0.1.0'};
  assert.equal(await install({...data,...previous}),await localFingerprint(b,id,previous));
  const file=join(b.sharedWorkspace(id),'file.txt');
  writeFileSync(file,'本机改动');
  b.patch('projects',id,{name:'本机项目'});
  for(const change of [{version:99},{dataVersion:2},{syncVersion:2},{studioVersion:'999.0.0',minimumStudioVersion:'999.0.0'}]) {
    await assert.rejects(install({...data,...change}),{code:'INCOMPATIBLE_VERSION'});
    assert.equal(readFileSync(file,'utf8'),'本机改动');
    assert.equal(b.get('projects',id).name,'本机项目');
  }
  writeFileSync(index,JSON.stringify(data));
  await assert.rejects(importProject(b,id,dir,undefined,async()=>assertControl({schema:999})),
    {code:'INCOMPATIBLE_VERSION'});
  assert.equal(readFileSync(file,'utf8'),'本机改动');
  assert.equal(b.get('projects',id).name,'本机项目');
});

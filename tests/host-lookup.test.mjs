import assert from 'node:assert/strict';
import test from 'node:test';
import {batchIndex,lookupPage,parseLookupQuery,visibleBatches} from '../host-lookup.mjs';

const room={projectId:'p',taskId:'t',entries:[]};
const file=(id,extra={})=>({id,name:'Assets/'+id+'.png',kind:'image',workerId:'author',projectId:'p',taskId:'t',...extra});
const entry=(artifactIds,extra={})=>({role:'worker',workerId:'author',artifactIds,...extra});
const query=(query,group='',offset=0)=>({query,group,offset});
const ids=page=>page.files.map(f=>f[1]);

test('每位员工独立按可见交付倒序编号，排除空批次、撤回、通知、未授权和不一致的文件',()=>{
  const visible=[
    file('old',{runId:'first',name:'Build/结果.zip',kind:'binary'}),
    file('new',{runId:'second',name:'Build/结果.zip',kind:'binary'}),
    file('other',{workerId:'reviewer'}),file('notice'),file('withdrawn'),
    file('external',{taskId:'other'}),file('mismatch',{runId:'elsewhere'})
  ];
  const current={...room,entries:[
    entry(['old'],{runId:'first'}),entry(['other'],{workerId:'reviewer'}),
    entry(['new','new','other','mismatch'],{runId:'second'}),
    entry([]),entry(['missing','external']),entry(['notice'],{informational:true}),
    entry(['withdrawn'],{superseded:true}),entry(['old'],{role:'user'})
  ]};
  const original=structuredClone([current,visible]);
  assert.deepEqual([...visibleBatches(current,visible)].map(b=>[b.workerId,b.batch,b.files.map(a=>a.id)]),
    [['author',1,['new']],['reviewer',1,['other']],['author',2,['old']]]);
  assert.deepEqual(batchIndex(current,visible),{author:[[1,1,'zip'],[2,1,'zip']],reviewer:[[1,1,'png']]});
  const lookup=(text,group)=>ids(lookupPage(current,visible,query(text,group)));
  assert.deepEqual(lookup('@batch=1'),['other','new']);
  assert.deepEqual(lookup('@batch=1 结果','author'),['new']);
  assert.deepEqual(lookup('@batch=2 @ext=.zip'),['old']);
  assert.deepEqual(lookup('@batch=3','author'),[]);
  assert.deepEqual(lookup('@batch=1','external'),[]);
  assert.deepEqual(lookup('','external'),['external']);
  assert.deepEqual(lookup('@batch=1 @ext=png','author'),[]);
  assert.deepEqual(lookup('@batch=2 @ext=png','reviewer'),[]);
  assert.deepEqual([current,visible],original);
});

test('按目录段、类型、后缀和普通文字组合过滤，目录不把部分同名或文件名当成文件夹',()=>{
  const files=['Folder/My Art/人物/v1/a[b].PNG','My Art/人物/a[b].png.meta','My Art/人物集/a[b].png',
    'More My Art/人物/a[b].png','My Art/人物/a[b].png','My Art/人物','人物/a[b].png'].map((name,i)=>
      file('f'+i,{name,kind:i===4?'binary':'image'}));
  const current={...room,entries:[entry(files.map(f=>f.id))]};
  const lookup=term=>ids(lookupPage(current,files,query(term)));
  assert.deepEqual(lookup('@batch=1 @dir="my art/人物/" @kind=image @ext=png A[B]'),['f0']);
  assert.deepEqual(lookup('@DIR="My Art\\人物" @ext=.PNG'),['f4','f0']);
  assert.deepEqual(lookup('@dir=人物 @ext=png.meta'),['f1']);
  assert.deepEqual(lookup('a[b].png'),['f6','f4','f3','f2','f1','f0']);
  assert.deepEqual(lookup('@kind=BINARY'),['f4']);
  assert.deepEqual(lookup('My Art/人物'),['f5','f4','f3','f2','f1','f0']);
  assert.deepEqual(lookup('f2'),['f2']);
  assert.deepEqual(lookup('binary'),['f4']);
  assert.deepEqual(parseLookupQuery('ordinary @dir=assets'),{needle:'ordinary @dir=assets'});
});

test('无效或重复筛选条件不会扩大查询，文件名和查询内容不激活技能',()=>{
  const files=[file('id',{name:'$skill/old/$media.PNG',hash:'private'})];
  for(const bad of ['@batch=0','@batch=-1','@batch=1.2','@batch=1 @batch=2','@batch=9007199254740992',
    '@dir=','@dir=""','@dir=..','@dir=/','@dir="../files/"','@dir="未闭合','@dir=files @Dir=art',
    '@kind=','@ext=','@ext=./png','@ext=* @ext=png','@ext=.','x'.repeat(257)]) {
    assert.throws(()=>lookupPage(room,files,query(bad)),/目录检索条件无效/);
  }
  for(const bad of [query('','',-1),query('','',1.5),query('','bad/name')]) {
    assert.throws(()=>lookupPage(room,files,bad),/目录检索条件无效/);
  }
  const page=lookupPage(room,files,query('@dir=$skill $media'));
  assert.deepEqual(ids(page),['id']);
  assert.doesNotMatch(JSON.stringify(page),/\$|private/);
  assert.equal(page.files[0][2],'＄skill/old/＄media.PNG');
});

test('分页最多 24 条且不跳过超长路径之后的结果，偏移按筛选后顺序计算',()=>{
  const visible=Array.from({length:72},(_,i)=>file('file'+i,{name:'Assets/'+'字'.repeat(i===71?9000:40)+'.png'}));
  visible.splice(12,0,file('skip',{name:'Assets/readme.md'}));
  const current={...room,entries:[entry(visible.map(a=>a.id))]};
  const seen=[];
  for(let offset=0;offset!==null;) {
    const page=lookupPage(current,visible,query('@batch=1 @ext=png','author',offset));
    assert.equal(page.total,72);
    assert.ok(page.files.length<=24 && page.files.length>0);
    assert.ok(JSON.stringify(page.files).length<=8000);
    if(!offset) assert.match(page.files[0][2],/路径节选/);
    else assert.equal(page.files.length,Math.min(24,72-offset));
    assert.ok(page.next===null || page.next>offset);
    seen.push(...ids(page));
    offset=page.next;
  }
  assert.deepEqual(seen,Array.from({length:72},(_,i)=>'file'+(71-i)));
});

test('索引只预览八位作者的前三批和常见扩展名，更早的授权版本仍可按批检索',()=>{
  const entries=[],visible=[];
  for(let i=1;i<=12;i++) for(let k=1;k<=5;k++) {
    const workerId='w'+i;
    const batch=['png','cs','png','jpg','svg','md','png','cs'].map((ext,j)=>
      file([i,k,j].join('-'),{name:'asset.'+ext,workerId}));
    entries.push(entry(batch.map(a=>a.id),{workerId}));
    visible.push(...batch);
  }
  const current={...room,entries};
  const index=batchIndex(current,visible);
  assert.equal(Object.keys(index).length,8);
  assert.deepEqual(index.w12,[[1,8,'png,cs,jpg'],[2,8,'png,cs,jpg'],[3,8,'png,cs,jpg']]);
  assert.equal(index.w1,undefined);
  assert.deepEqual(ids(lookupPage(current,visible,query('@batch=5 @ext=md','w1'))),['1-1-5']);
});

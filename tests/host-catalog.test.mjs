import test from 'node:test';
import assert from 'node:assert/strict';
import { extraHostCatalog } from '../host-catalog.mjs';

const room=(...entries)=>({projectId:'p',taskId:'t',entries});
const file=(id,name=id+'.png',workerId='author')=>({id,name,workerId,projectId:'p',taskId:'t',kind:'file'});
const handoff=(...artifactIds)=>({role:'worker',workerId:'author',artifactIds,text:'交付完毕'});
const host={role:'coordinator',text:'下一轮'};
const groups=files=>Object.groupBy(files,f=>f.workerId);
const parse=text=>text?JSON.parse(text.slice(text.indexOf('{'))):{};
const ids=text=>Object.values(parse(text)).flat().map(([id])=>id);

test('only scoped, effective versions in the last two nonempty deliveries can supplement the base list',()=>{
  const records=['old','mid','new','withdrawn','passive','listed','page'].map(x=>file(x));
  const state=room(handoff('old'),handoff('mid'),handoff('absent'),
    {...handoff('withdrawn'),superseded:true},{...handoff('passive'),informational:true},
    handoff('new','new','listed','page'),host,{role:'user',text:'确认',inputIds:['unavailable']});
  const listed=new Set(['listed','page']);
  const group=groups(records);
  const before=structuredClone([state,records,listed]);
  const block=extraHostCatalog(state,group,listed,8000,records);
  assert.deepEqual(ids(block),['new','mid']);
  assert.deepEqual([state,records,listed],before);
  assert.equal(extraHostCatalog(state,group,new Set(['mid','new','listed','page'])),'');
  assert.equal(extraHostCatalog(room(host),group,new Set()),'');
  assert.equal(extraHostCatalog(state,{},new Set()),'');
});

test('recent references never rehydrate missing files or earlier unselected handoffs',()=>{
  const files=Array.from({length:33},(_,i)=>file('v'+i));
  const history=room({...handoff(),inputIds:files.map(f=>f.id)},
    {...handoff(),inputIds:['v0'],superseded:true},host);
  const visible=files.filter(f=>f.id!=='v32');
  const chosen=ids(extraHostCatalog(history,groups(visible),new Set(['v1'])));
  assert.deepEqual(chosen,files.slice(2,32).reverse().map(f=>f.id));
});

test('a complete parallel wave gets precedence over previous handoffs when the batch fits exactly',()=>{
  const group=groups([file('old'),file('one'),file('two','two.png','qa')]);
  const progress=[host,handoff('one'),{...handoff('two'),workerId:'qa'},{...host,adjustment:true}];
  const state=room({...handoff(),inputIds:['old']},...progress);
  const waveOnly=extraHostCatalog(room(...progress),group,new Set());
  assert.deepEqual(ids(waveOnly).sort(),['one','two']);
  assert.equal(extraHostCatalog(state,group,new Set(),waveOnly.length),waveOnly);
  const smaller=extraHostCatalog(state,group,new Set(),waveOnly.length-1);
  assert.equal(ids(smaller)[0],'old');
  assert.ok(smaller.length<waveOnly.length);
  // A version already shown in the summary or previous query page costs no extra space.
  const one=extraHostCatalog(room(...progress),group,new Set(['two']));
  assert.deepEqual(ids(extraHostCatalog(state,group,new Set(['two']),one.length)),['one']);
});

test('an oversized delivery ranks recent inputs, named files, archives, code and evidence before generic assets',()=>{
  const files=['thumb.png','notes.txt','engine.cs','bundle.zip','named.png','last.png','older.png'];
  const state=room(handoff('older.png'),handoff(...files.slice(0,6)),host,
    {role:'user',text:'请查看 Named.PNG',inputIds:['last.png']});
  const group=groups(files.map(id=>file(id,'dir/'+id)));
  assert.deepEqual(ids(extraHostCatalog(state,group,new Set())),
    ['last.png','named.png','bundle.zip','engine.cs','notes.txt','thumb.png','older.png']);
  const single=extraHostCatalog(state,group,new Set(files.filter(f=>f!=='last.png')));
  assert.deepEqual(ids(extraHostCatalog(state,group,new Set(),single.length)),['last.png']);
  const updates=Array.from({length:24},()=>({role:'user',text:'继续'}));
  assert.equal(ids(extraHostCatalog(room(...state.entries,...updates),group,new Set()))[1],'bundle.zip');
});

test('preview sheets rank ahead of bulk assets and behind packages and source files',()=>{
  const records=['Preview/one.png','预览/two.jpg','code.cs','bundle.zip','sheet.png'].map((name,i)=>file('v'+i,name));
  const state=room(handoff(...records.map(f=>f.id)),host);
  assert.deepEqual(ids(extraHostCatalog(state,groups(records),new Set())),['v3','v2','v1','v0','v4']);
});

test('a revision naming stems and variants together can surface real files in the previous delivery',()=>{
  const records=['door_open_2x.png','door_open_1x.png','gate_2x.png','other_1x.png','latest.zip']
    .map((name,i)=>file('v'+i,name));
  const group=groups(records);
  const report=text=>({...handoff(),text,verdict:'revise',workerId:'qa'});
  const history=[handoff('v0','v1','v2','v3'),handoff('v4'),host];
  const state=room(...history,report('退回 door_open，涉及 _2x.png 和 _1x.png。'),report('gate 另查。'));
  assert.deepEqual(ids(extraHostCatalog(state,group,new Set())),['v1','v0','v4','v3','v2']);
  const earlier=room(...state.entries,host);
  assert.equal(ids(extraHostCatalog(earlier,group,new Set()))[0],'v4');
  const hidden=records.filter(f=>f.id!=='v1');
  assert.deepEqual(ids(extraHostCatalog(state,groups(hidden),new Set())),['v0','v4','v3','v2']);
});

test('page deduplication cannot displace earlier versions when a whole wave starts fitting',()=>{
  const records=[file('old'),file('one'),file('two')],group=groups(records);
  const state=room({...handoff(),inputIds:['old']},host,handoff('one','two'));
  const budget=extraHostCatalog(state,group,new Set(['one','two'])).length;
  const pages=[{files:[['author','one','one.png','file']]}];
  assert.deepEqual(ids(extraHostCatalog(state,group,new Set(),budget,records,pages)),['old']);
  assert.deepEqual(ids(extraHostCatalog(state,group,new Set(),8000,records,pages)).sort(),['old','two']);
});

test('escaped JSON keys, filenames and passive skill names count towards the whole budget',()=>{
  const owner='__proto__';
  const item=file('a','目录/"标题"\n$demo-1 💬.zip',owner);
  const state=room({...handoff(item.id),workerId:owner});
  const group=groups([item]);
  const block=extraHostCatalog(state,group,new Set());
  assert.match(block,/^\n\n近期版本候选/);
  assert.deepEqual(parse(block)[owner],[['a','目录/"标题"\n＄demo-1 💬.zip','file']]);
  assert.doesNotMatch(block,/\$demo/);
  assert.equal(extraHostCatalog(state,group,new Set(),block.length),block);
  for(const budget of [0,-1,NaN,Infinity,block.length-1])
    assert.equal(extraHostCatalog(state,group,new Set(),budget),'');
  assert.ok(item.name.includes('$demo-1'));
});

test('a five-figure file batch stays bounded and preserves complete records in priority order',()=>{
  const records=Array.from({length:12000},(_,i)=>file('f'+i,'Assets/图像/'+i+'.png'));
  records.push(file('zip','release.zip'),file('large','z'.repeat(12000)+'.md'));
  const state=room(handoff(...records.map(f=>f.id)));
  const group=groups(records);
  const result=extraHostCatalog(state,group,new Set(),8000,records);
  assert.ok(result.length<=8000);
  const selected=ids(result);
  assert.deepEqual(selected.slice(0,3),['zip','f11999','f11998']);
  assert.equal(new Set(selected).size,selected.length);
  assert.ok(!selected.includes('large'));
  assert.ok(selected.length>100);
});

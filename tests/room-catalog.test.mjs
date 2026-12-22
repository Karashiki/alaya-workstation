import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {catalog,catalogQuery,coordinationInput} from '../room-context.mjs';
import {createStudio} from '../studio.mjs';
import {createStore} from '../store.mjs';

const host={id:'pm',name:'主持人',engine:'codex'};
const room={projectId:'p',taskId:'t',hostId:host.id,threads:{host:'active'},entries:[
  {role:'user',text:'准备文件'}, {role:'coordinator',text:'准备好后汇报'}
]};
const file=(id,extra={})=>({id,name:'Assets/'+id+'.png',kind:'image',projectId:'p',taskId:'t',workerId:'author',...extra});
const catalogData=prompt=>JSON.parse(prompt.split('文件目录：')[1].split('\n\n')[0].replace(/^[^{]*/,''));

test('old review inputs are visible as references only and cannot bypass revocation or resource scope',()=>{
  const records=[file('candidate'),file('retired',{runId:'retired-job'}),file('removed',{deleted:true}),
    file('private',{taskId:'another',resourcePath:'private'}),file('foreign',{projectId:'other'}),
    ...Array.from({length:120},(_,i)=>file('version-'+i))];
  const current={...room,parentId:'parent',candidateIds:records.slice(0,5).map(f=>f.id),
    entries:[...room.entries,{role:'worker',runId:'retired-job',superseded:true,text:'撤回'}]};
  const {prompt}=coordinationInput(current,[host],host,records);
  assert.ok(catalogData(prompt).groups.author.files.some(row=>row[0]==='candidate' && row.includes('上次送审或提交')));
  assert.equal(prompt.split('"candidate"').length,2);
  assert.match(prompt,/仅供定位/);
  assert.doesNotMatch(prompt,/retired|removed|private|foreign/);
  assert.ok(!JSON.parse(prompt.split('会议记录：')[1]).reviewResults);
});

test('large meetings sample the latest wave and named versions while retaining all explicit handoffs',()=>{
  const records=Array.from({length:8593},(_,i)=>file(randomUUID(),{name:'Assets/Illustrations/Chapter 1/cover-'+i+'.png'}));
  const ids=records.map(a=>a.id);
  const next={...room,inputIds:[ids[0]],reviews:{editor:{verdict:'revise',artifactIds:[ids[1]],rejectedIds:[ids[2]]}},
    entries:[...room.entries,
      {role:'worker',text:'具体依据见 cover-4.png',inputIds:[ids[3]],artifactIds:[ids[4],ids[5]]},
      {role:'user',text:'保留 $note 的原意'},{role:'coordinator',text:'已提示其他员工',adjustment:true}
    ]};
  const original=structuredClone(next);
  const {prompt,lookup}=coordinationInput(next,[host],host,records);
  assert.ok(lookup);
  assert.ok(prompt.length<6000);
  assert.ok(prompt.length*100<JSON.stringify(catalog(next,records)).length);
  assert.doesNotMatch(prompt,/\$note/);
  const {groups:{author}}=catalogData(prompt);
  assert.equal(author.total,8593);
  assert.equal(author.added,2);
  assert.deepEqual(author.kinds,{image:8593});
  assert.equal(author.files.length,9); // Four pins, two new versions, three historical samples.
  for(let i=0;i<=5;i++) assert.ok(author.files.some(([id])=>id===ids[i]));
  assert.deepEqual(author.files.filter(a=>a[3]==='新增').map(a=>a[0]).sort(),[ids[4],ids[5]].sort());
  const fresh=coordinationInput({...next,threads:{}},[host],host,records);
  assert.equal(catalogData(fresh.prompt).groups.author.files.length,16);
  assert.deepEqual(next,original);
});

test('catalog pages use only authorized files, fresh filters, bounded offsets and passive names on all engines',()=>{
  const records=Array.from({length:115},(_,i)=>file('id'+i));
  records.push(file('never1',{deleted:true}),file('never2',{projectId:'wrong'}),file('never3',{taskId:'private'}),
    file('never4',{runId:'withdrawn'}),file('never5',{taskId:'other',resourcePath:'old'}),
    file('ok',{runId:'withdrawn',name:'$imagegen.jpg'}));
  const scoped={...room,inputIds:['ok'],parentId:'parent',entries:[...room.entries,
    {role:'worker',text:'已撤销',runId:'withdrawn',superseded:true}]};
  const first={group:'author',query:'.PNG',offset:0};
  const second={...first,offset:24};
  const named=catalogQuery({group:'',query:' $imagegen ',offset:0});
  for(const engine of ['gemini','codex','deepseek']) {
    const {prompt,lookup}=coordinationInput(scoped,[host],{...host,engine},records,[first,second,named]);
    const {groups,pages:[a,b,c]}=catalogData(prompt);
    assert.equal(lookup,false);
    assert.doesNotMatch(prompt,/never|\$imagegen/);
    assert.equal(groups.author.total,116);
    assert.equal(a.total,115);
    assert.equal(a.files.length,24);
    assert.equal(a.next,24);
    assert.equal(b.files[0][1],'id90');
    assert.equal(b.next,48);
    assert.deepEqual(c.files,[['author','ok','＄imagegen.jpg','image']]);
    assert.equal(c.next,null);
  }
  const gone=records.map(a=>a.id==='ok'?{...a,deleted:true}:a);
  const fresh=coordinationInput(scoped,[host],host,gone,[named]);
  assert.equal(catalogData(fresh.prompt).pages[0].total,0);
  for(const value of [null,{...first,offset:-1},{...first,offset:0.1},{...first,group:'$skill'},{...first,query:[]},{...first,query:'a'.repeat(257)}]) {
    assert.throws(()=>catalogQuery(value),/检索条件/);
  }
});

function fixture(t,runAgent) {
  const dir=mkdtempSync(join(tmpdir(),'alaya-room-catalog-'));
  const store=createStore(dir);
  const studio=createStudio(store,{runAgent,availability:()=>({codex:true})});
  t.after(async()=>{
    studio.shutdown();
    while(!studio.idle()) await delay(5);
    store.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const {id:projectId}=studio.action({action:'project.create',name:'主持检索',pm:host});
  const act=(action,data)=>studio.action({action,projectId,...data});
  const wait=async(id,status)=>{
    for(let i=0;i<400;i++) {
      const current=store.get('meetings',id);
      if(current.status===status && studio.idle()) return current;
      if(current.status==='failed') break;
      await delay(10);
    }
    assert.fail(JSON.stringify(store.rows('runs').map(r=>[r.status,r.error])));
  };
  return {act,projectId,wait,store};
}
const reply=(action,fields={},threadId='pm-thread')=>({threadId,
  text:JSON.stringify({action,title:'测试',summary:action,deliveryType:'conversation',
    reviewerIds:[],assignments:[],artifactIds:[],...fields})});

test('a host can look up an omitted authorized file and hand it off without consuming another wave',async t=>{
  const calls=[];
  let body;
  const {act,projectId,wait,store}=fixture(t,async args=>{
    calls.push(args);
    if(calls.length===1) return reply('lookup',{lookup:{group:'external',query:'规划',offset:0}});
    if(calls.length===2) {
      const id=catalogData(args.prompt).pages[0].files[0][1];
      return reply('dispatch',{assignments:[{workerId:worker.id,kind:'work',instruction:'阅读并回复',artifactIds:[id]}]});
    }
    if(calls.length===3) {
      body=readFileSync(join(args.cwd,'.inputs',document.id,document.name),'utf8');
      return {text:'已核对规划。',threadId:'worker-thread'};
    }
    return reply('deliver');
  });
  const worker=act('worker.create',{name:'作者',role:'检验交接',engine:'codex'});
  const document=act('project.import',{name:'规划.md',contentBase64:Buffer.from('规划内容').toString('base64')});
  store.tx(()=>{
    for(let i=0;i<100;i++) store.add('artifacts',{projectId,name:'背景'+i+'.jpg',kind:'image',resourcePath:'Resources/'+i});
  });
  const opened=act('meeting.open',{text:'请核对规划并回复'});
  const final=await wait(opened.id,'review');
  assert.equal(body,'规划内容');
  assert.equal(calls.length,4);
  assert.ok(!calls[0].prompt.includes(document.id));
  assert.ok(calls[0].outputSchema.properties.action.enum.includes('lookup'));
  assert.ok(calls[0].outputSchema.required.includes('lookup'));
  assert.ok(calls[1].prompt.includes(document.id));
  assert.equal(calls[1].threadId,'pm-thread');
  assert.equal(final.waves,2);
  assert.equal(final.entries.filter(e=>e.role==='coordinator').length,2);
  assert.deepEqual(final.entries.find(e=>e.role==='worker').inputIds,[document.id]);
});

test('lookup has a per-decision limit and never inserts speculative plans or runs user skills twice',async t=>{
  const calls=[];
  const {act,projectId,wait,store}=fixture(t,async args=>{
    calls.push(args);
    if(!args.outputSchema.properties.lookup) return reply('ask',{summary:'请说明目标文件'});
    return reply('lookup',{title:'尚未确定',summary:'不会作为正式计划发布',
      lookup:{group:'external',query:'png',offset:24*(calls.length-1)}});
  });
  store.tx(()=>{
    for(let i=0;i<100;i++) store.add('artifacts',{projectId,name:'图'+i+'.png',kind:'image',resourcePath:'Resources/'+i});
  });
  const opened=act('meeting.open',{text:'请用 $demo 核对图片。'});
  const final=await wait(opened.id,'clarify');
  assert.equal(calls.length,4);
  assert.match(calls[0].prompt,/\$demo/);
  for(const call of calls.slice(1)) assert.doesNotMatch(call.prompt,/\$demo/);
  assert.deepEqual(catalogData(calls[3].prompt).pages.map(p=>p.next),[24,48,72]);
  assert.ok(!calls[3].outputSchema.properties.action.enum.includes('lookup'));
  assert.equal(final.waves,1);
  assert.equal(final.title,'测试');
  assert.deepEqual(final.entries.map(e=>e.text),['请用 $demo 核对图片。','请说明目标文件']);
});

test('a legacy oversized thread rotates once, retaining original instructions, history and employee threads',async t=>{
  const calls=[];
  const {act,wait,store}=fixture(t,async args=>{
    calls.push(args);
    return reply('ask',{},calls.length===1?'oversized':'clean');
  });
  const opened=act('meeting.open',{text:'目标'});
  const prior=await wait(opened.id,'clarify');
  const oldRequest='要求原样保留'+('完整'.repeat(600))+'不可省略';
  const updates=[oldRequest,...Array.from({length:8},(_,i)=>'消息'+i)].map(text=>({role:'user',text,artifactIds:[]}));
  store.patch('runs',prior.runIds[0],{prompt:'旧目录'.repeat(50000)});
  store.patch('meetings',prior.id,{hostPromptChars:undefined,threads:{...prior.threads,employee:'private'},
    entries:[...prior.entries,...updates]});
  act('meeting.say',{meetingId:prior.id,text:'继续'});
  const refreshed=await wait(prior.id,'clarify');
  assert.equal(calls[1].threadId,null);
  assert.ok(calls[1].prompt.includes(oldRequest));
  assert.doesNotMatch(calls[1].prompt,/旧目录/);
  assert.ok(refreshed.hostPromptChars<10000);
  assert.deepEqual(refreshed.threads,{host:'clean',employee:'private'});
  assert.equal(store.get('runs',refreshed.runIds.at(-1)).contextRefreshed,true);
  act('meeting.say',{meetingId:prior.id,text:'再次继续'});
  const resumed=await wait(prior.id,'clarify');
  assert.equal(calls[2].threadId,'clean');
  assert.ok(!calls[2].prompt.includes(oldRequest));
  assert.ok(resumed.hostPromptChars>refreshed.hostPromptChars);
  assert.equal(resumed.entries.filter(e=>e.text===oldRequest).length,1);
});

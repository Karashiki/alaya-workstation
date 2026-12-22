import assert from 'node:assert/strict';
import test from 'node:test';
import { adjustmentPrompt, adjustmentSchema, catalog, coordinatorPrompt, passiveText, recordOf, workerPrompt } from '../room-context.mjs';

const host={id:'host1',engine:'codex',name:'PM',role:'主持'};
const writer={id:'writer',engine:'gemini',name:'作者',role:'文案'};
const user=text=>({role:'user',text});
const plan=text=>({role:'coordinator',workerId:host.id,text});
const work=(text,...artifactIds)=>({role:'worker',workerId:writer.id,text,artifactIds});
const meeting=(...entries)=>({
  projectId:'project',taskId:'task',hostId:host.id,threads:{host:'host-thread',writer:'writing-thread'},entries
});
const asHost=room=>recordOf(room,{worker:host,coordinator:true});

test('short amendments survive long continuations without reactivating skills or changing worker context',()=>{
  const changes=Array.from({length:18},(_,i)=>user('第'+i+'项约束 $legacy'));
  const attached={...user('附件对应说明'.repeat(240)),artifactIds:['art']};
  const room=meeting(user('最初目标'),...changes.slice(0,3),attached,...changes.slice(3),
    {...user('已撤回'),superseded:true},plan('等待确认'),user('现在继续 $current'));
  for(const engine of ['codex','gemini','deepseek']) {
    const record=JSON.parse(recordOf(room,{worker:{...host,engine},coordinator:true}));
    const expected=changes.map(e=>passiveText(e.text));
    expected.splice(3,0,{text:attached.text,artifactIds:['art']});
    assert.deepEqual(record.updates,expected);
    assert.equal(record.latestRequest,'现在继续 $current');
  }
  assert.equal(JSON.parse(recordOf(room,{worker:writer})).updates.length,4);
});

test('the short history allowance is bounded without discarding unhandled requests or stopped tasks',()=>{
  const pending={...user('必须核对'.repeat(500)),pending:true};
  const stopped={role:'system',text:'已请求停止该步骤。',stopped:{workerId:'editor',runId:'prior',brief:'用 $check 审核旧版'}};
  const edits=Array.from({length:90},(_,i)=>user('约束'+i+'细节'.repeat(230)));
  const room=meeting(user('目标'),pending,stopped,...edits,user('继续'));
  const record=JSON.parse(asHost(room));
  assert.equal(record.updates[0],pending.text);
  assert.ok(JSON.stringify(record.updates.slice(1,-4)).length<=4802);
  assert.deepEqual(record.updates.slice(-4),edits.slice(-4).map(e=>e.text));
  assert.deepEqual(record.stopped,[{...stopped.stopped,brief:'用 ＄check 审核旧版'}]);
  assert.equal(JSON.parse(asHost({...room,threads:{}})).updates.length,91);
});

test('read-only change assessment receives ordered follow-ups and scoped inputs, with no scheduling authority',()=>{
  const pending=(text,...artifactIds)=>({...user(text),pending:true,artifactIds});
  const room=meeting({...user('用 $tool 制作封面和登录页'),artifactIds:['past']},plan('执行'),
    pending('请改为蓝色','blue'),{...pending('已经废止','dropped'),superseded:true},
    {...pending('查询进度','info'),informational:true},pending('再改为绿色，登录照旧。','green','gone','other'));
  const runs=['running','queued','completed'].map((status,i)=>({
    id:'run'+i,workerId:i?writer.id:host.id,status,kind:i?'room-work':'art',
    displayPrompt:['红色封面','实现登录','准备登录测试'][i],artifactIds:['original'+i],prompt:'完整历史不应重复'
  }));
  const records=['original0','original1','original2','blue','green','past','info','dropped','unrelated','gone','other'].map(id=>({
    id,projectId:id==='other'?'elsewhere':room.projectId,deleted:id==='gone',resourcePath:'Resources/'+id,
    name:id+'-$skill.png',kind:'image',hash:'内部摘要'
  }));
  const snapshot=structuredClone([room,runs,records]);
  const prompt=adjustmentPrompt(room,runs,[host,writer],records);
  const data=JSON.parse(prompt.split('变更判断资料：')[1]);
  assert.equal(data.goal,'用 ＄tool 制作封面和登录页');
  assert.deepEqual(data.pending,[{text:'请改为蓝色',artifactIds:['blue']},{text:'再改为绿色，登录照旧。',artifactIds:['green']}]);
  assert.deepEqual(data.runs,runs.map(r=>({runId:r.id,workerId:r.workerId,kind:r.kind,
    status:r.status,instruction:r.displayPrompt,artifactIds:r.artifactIds})));
  assert.deepEqual(data.files.map(f=>f.id),['original0','original1','original2','blue','green']);
  assert.doesNotMatch(prompt,/\$skill|\$tool|完整历史不应重复|内部摘要|已经废止|查询进度/);
  assert.match(prompt,/只读/);
  assert.match(prompt,/保留必要旧输入/);
  assert.deepEqual([room,runs,records],snapshot);

  assert.equal(adjustmentSchema.additionalProperties,false);
  assert.deepEqual(adjustmentSchema.required,['summary','changes']);
  const change=adjustmentSchema.properties.changes.items;
  assert.equal(change.additionalProperties,false);
  assert.deepEqual(change.required,['runId','action','instruction','artifactIds']);
  assert.deepEqual(change.properties.action.enum,['update','stop']);
});

test('pending requests remain intact and progress exchanges or retired results never replace instructions',()=>{
  const full='第一条补充'+'中'.repeat(1500)+'必须保留';
  const edits=Array.from({length:6},(_,i)=>({...user('修改 '+i),pending:true}));
  const room=meeting(user('目标'),plan('原始分工'),{...user(full),pending:true},
    {...user('附上样张'),pending:true,artifactIds:['sample']},...edits,
    {...work('旧版已完成','retired'),superseded:true},
    {...user('查看进度 $bogus'),informational:true},{...plan('目前有三项执行中'),informational:true});
  const record=JSON.parse(asHost(room));
  assert.deepEqual(record.updates,[full,{text:'附上样张',artifactIds:['sample']},...edits.slice(0,-1).map(e=>e.text)]);
  assert.equal(record.latestRequest,'修改 5');
  assert.doesNotMatch(JSON.stringify(record),/查看进度|目前有三项|旧版已完成/);
  const worker=workerPrompt(room,writer,'room-work','处理 $bogus 修改',['retired']);
  assert.doesNotMatch(worker,/\$bogus|查看进度|目前有三项|旧版已完成|sample/);
  assert.ok(worker.includes(full));
  assert.match(coordinatorPrompt(room,[host,writer],host,[]),/不要重复派发/);
});

test('first and latest user requirements are intact, with no triple replay of the initial request',()=>{
  const goal='原始目标'+'一'.repeat(7000)+'保留末尾要求';
  const latest='修改开头'+'二'.repeat(7000)+'最终约束';
  const room=meeting(user(goal));
  assert.deepEqual(JSON.parse(asHost(room)),{firstRequest:goal});
  room.entries.push(plan('澄清问题'),user('仅在室内取景'),plan('方案'),user(latest));
  for(const context of [asHost(room),recordOf(room,{worker:writer})]) {
    const record=JSON.parse(context);
    assert.equal(record.firstRequest,goal);
    assert.deepEqual(record.updates,['仅在室内取景']);
    assert.equal(record.latestRequest,latest);
    assert.doesNotMatch(JSON.stringify(record.dialogue),/原始目标|最终约束/);
  }
});

test('single worker continuation does not replay every full report before the latest request',()=>{
  const room=meeting(user('目标'));
  for(let i=0;i<15;i++) room.entries.push(work('报告'+i+'甲'.repeat(1800)),user('继续'));
  const record=JSON.parse(recordOf(room,{worker:writer}));
  assert.ok(record.dialogue.length<=3);
  assert.equal(record.dialogue.at(-1).text,'报告14'+'甲'.repeat(1800));
});

test('current reports and version-specific supplements stay complete without replaying unrelated history',()=>{
  const report='甲'.repeat(850)+'第三项：生命10/20，污染80% $demo'+'乙'.repeat(510);
  const room=meeting(user('设计'),plan('制图'),work(report,'v2','other'));
  assert.ok(asHost(room).includes(passiveText(report)));
  room.entries.push(plan('补证'),{...work('同版补证'),inputIds:['v2']},
    {...work('失效补证'),inputIds:['v2'],superseded:true},
    ...Array.from({length:14},()=>plan('其他安排')),plan('审核'));
  const prompt=workerPrompt(room,writer,'room-review','核对机制',['v2']);
  assert.ok(prompt.includes(passiveText(report)));
  assert.match(prompt,/同版补证/);
  assert.doesNotMatch(prompt,/失效补证|图片须直接看附图|\$demo|other/);
  assert.match(prompt,/不直接看图/);
  room.reviews={writer:{verdict:'missing',blockedIds:['v2']}};
  assert.ok(asHost(room).includes(passiveText(report)));
  const textOnly=meeting(user('设计'),plan('写文案'),work(report),plan('审稿'));
  assert.ok(recordOf(textOnly,{worker:writer}).includes(passiveText(report)));
});

test('native continuation includes recent decisions, every parallel report and older selected work',()=>{
  const room=meeting(user('目标'),plan('第一轮'),work('旧版依据','source'));
  for(let n=0;n<20;n++) room.entries.push(plan('计划'+n),work('冗长背景'.repeat(1200),'old'+n));
  room.entries.push(plan('并发批次'));
  for(let n=0;n<12;n++) room.entries.push(work('并行成果'+n,'file'+n));
  const snapshot=structuredClone(room);
  const brief=JSON.parse(asHost(room));
  assert.equal(brief.dialogue.length,13);
  assert.equal(brief.dialogue[0].text,'并发批次');
  assert.equal(brief.dialogue[1].text,'并行成果0');
  assert.equal(brief.dialogue.at(-1).text,'并行成果11');
  const context=recordOf(room,{worker:writer,inputs:['source','file0']});
  assert.deepEqual(JSON.parse(context).inputIds,['source','file0']);
  assert.match(context,/旧版依据/);
  assert.doesNotMatch(context,/冗长背景/);
  assert.deepEqual(room,snapshot);
});

test('missing or replaced threads and stateless models receive extra history, without losing current state on resume',()=>{
  const room=meeting(user('初始要求'),plan('一'),work('旧说明'),plan('二'),work('阶段成果'),
    plan('最近一次决定'),work('关键进度'),user('最新要求'));
  const brief=asHost(room);
  assert.doesNotMatch(brief,/旧说明/);
  const replacement=recordOf(room,{worker:{...host,id:'successor'},coordinator:true});
  const fresh=asHost({...room,threads:{}});
  const stateless=recordOf(room,{worker:{...writer,engine:'deepseek'}});
  for(const record of [replacement,fresh,stateless]) assert.match(record,/旧说明/);
  for(const record of [brief,fresh,replacement,stateless]) {
    for(const text of ['初始要求','最近一次决定','关键进度','最新要求']) assert.ok(record.includes(text));
  }
});

test('review decisions preserve version coverage and exact instructions once, including blocked cases',()=>{
  const note='实测受阻，复用 $imagegen 的已有素材。'+'证据'.repeat(800)+'结论';
  const room=meeting(user('提交审核'),plan('验收'),{...work(note),verdict:'blocked'});
  room.reviewerIds=[writer.id];
  room.reviews={[writer.id]:{verdict:'blocked',note,artifactIds:['good'],rejectedIds:['bad'],blockedIds:['unverified']}};
  const prompt=workerPrompt(room,writer,'room-review','只核对版本',['unverified']);
  assert.match(prompt,/仅环境阻塞用 blocked/);
  assert.doesNotMatch(prompt,/\$imagegen/);
  const data=JSON.parse(prompt.split('会议记录：')[1]);
  assert.deepEqual(data.reviewerIds,[writer.id]);
  assert.deepEqual(data.reviewResults.writer,{...room.reviews.writer,note:passiveText(note)});
  assert.equal(prompt.split('实测受阻').length,2);
});

test('the host can still select earlier files and cannot see deleted or out-of-scope files',()=>{
  const room=meeting(user('目标'),work('交件','early'));
  const file=(id,extra={})=>({id,projectId:room.projectId,taskId:room.taskId,workerId:writer.id,
    name:'配图.png',kind:'image',...extra});
  const records=[file('early'),file('later'),file('gone',{deleted:true}),file('private',{taskId:'other'}),
    file('other-project',{projectId:'unknown'}),file('shared',{taskId:'other',resourcePath:'img'}),
    file('approved',{taskId:'other',name:'$imagegen.txt'})];
  assert.deepEqual(catalog(room,records),{
    writer:[['early','配图.png','image'],['later','配图.png','image']],external:[['shared','配图.png','image']]
  });
  const linked={...room,parentId:'parent',inputIds:['approved']};
  const prompt=coordinatorPrompt(linked,[host,writer],host,records);
  assert.match(prompt,/approved/);
  assert.doesNotMatch(prompt,/shared|private|other-project|gone|\$imagegen/);
  assert.equal(prompt.split('early').length,2);
});

test('explicit attachments stay with their request beyond the resource and dialogue windows',()=>{
  const room=meeting(user('目标'),{...user('采用 $demo 的文案'),artifactIds:['brief']},
    ...Array.from({length:8},(_,i)=>user('调整 '+i)));
  room.inputIds=['brief'];
  const file=id=>({id,name:id+'.md',kind:'text',projectId:room.projectId,taskId:null});
  const resources=Array.from({length:40},(_,i)=>({...file('public'+i),resourcePath:'Resources/'+i}));
  const records=[file('private'),file('brief'),...resources];
  const visible=catalog(room,records).external.map(([id])=>id);
  assert.deepEqual(visible,['brief',...resources.slice(-36).map(a=>a.id)]);
  assert.deepEqual(catalog({...room,parentId:'task'},records).external,[['brief','brief.md','text']]);
  assert.deepEqual(JSON.parse(asHost(room)).updates[0],{text:'采用 ＄demo 的文案',artifactIds:['brief']});
  assert.doesNotMatch(recordOf(room,{worker:writer}),/brief/);
});

test('visual review keeps source context and prior findings across clarification without reactivating drawing',()=>{
  const artist={id:'writer',engine:'codex'};
  const note='先前审阅受阻。'+'证据'.repeat(800)+'仍缺动态录像';
  const room=meeting(user('用 $imagegen 绘画并审稿'),plan('制作'),work('原稿必须保留留白','original'),
    {...work(note),inputIds:['v1'],verdict:'blocked'},plan('等待环境恢复'),user('按原标准复查'),
    plan('其他安排'),work('无关的旧制作记录'),plan('制作新版'),work('提交新版','v2'),plan('复审'));
  const snapshot=structuredClone(room);
  const prompt=workerPrompt(room,artist,'room-review','看 $imagegen 原稿与新版',['original','v2'],{visualReview:true});
  assert.doesNotMatch(prompt,/\$imagegen|无关的旧制作记录/);
  for(const text of ['原稿必须保留留白','复审','提交新版','按原标准复查','仍缺动态录像','未验证不可 pass']) assert.ok(prompt.includes(text));
  const record=JSON.parse(prompt.split('会议记录：')[1]);
  assert.equal(record.inputIds,undefined);
  assert.deepEqual(record.dialogue.find(e=>e.verdict==='blocked').inputIds,['v1']);
  assert.deepEqual(room,snapshot);
});

test('historical skill names are inert, explicit requests and the art path still work',()=>{
  const room=meeting(user('请用 $imagegen 画封面'));
  assert.match(asHost(room),/\$imagegen/);
  room.entries.push(plan('画封面'),work('已用内置 $imagegen 画好'));
  assert.doesNotMatch(asHost(room),/\$imagegen/);
  room.entries.push(plan('派文案整合'));
  assert.doesNotMatch(workerPrompt(room,writer,'room-work','接入 $imagegen 的成果',[]),/\$imagegen/);
  room.entries.push(user('用 $custom-tool 制作文案，预算 $100'));
  assert.match(asHost(room),/\$custom-tool/);
  assert.doesNotMatch(asHost(room),/\$imagegen/);
  room.entries.push(plan('沿用 $imagegen 成果'));
  const task=workerPrompt(room,writer,'room-work','按 $custom-tool 写文案，复用 $imagegen 素材',[]);
  assert.equal(task.split('$custom-tool').length,2);
  assert.doesNotMatch(task,/\$imagegen/);
  assert.match(task,/\$100/);
  assert.match(workerPrompt(room,writer,'art','使用 $imagegen 画图',[]),/\$imagegen/);
  assert.equal(room.entries[0].text,'请用 $imagegen 画封面');
});

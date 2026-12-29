import test from 'node:test';
import assert from 'node:assert/strict';
import {matchWork} from '../work-match.mjs';

const art=[
  {id:'hero',title:'角色立绘',summary:'完成女主角的全身像',files:['art/Hero.png']},
  {id:'shop',title:'商店背景',summary:'已完成夜市的配色',files:['场景/商店背景.png']}
];
const ask=(text,options={})=>matchWork({text,candidates:art,...options});
const match=id=>({kind:'match',id});
const vague='把刚才的颜色调暗一点';

test('咨询、闲聊和明确暂停不触发修改，带文件和焦点也一样',()=>{
  for(const text of ['你好','谢谢，你画的真棒','你觉得现在的角色配色怎么样？','怎么修改角色的发色？',
    '先别改，聊聊商店背景','角色立绘','先不执行','Should I change Hero.png?','',
    '测试','我支持','你画的角色我很喜欢','谢谢你之前做的商店背景','我刚才写了一段脚本',
    '我只想听听看法，不需要修改','给我提点改进建议']) {
    assert.deepEqual(ask(text,{focusedId:'hero',references:['Hero.png']}),{kind:'chat'},text);
  }
});

test('全新需求优先，未命中的普通工作和按讨论执行不猜测旧对象',()=>{
  for(const text of ['帮我设计一个新的商店界面','另画一张角色立绘','从零开始开发商店背景','Create a new hero']) {
    assert.deepEqual(ask(text,{focusedId:'shop'}),{kind:'new'},text);
  }
  for(const text of ['按刚才的方案实施','更新任务列表','给背包增加分类功能','继续修复登录接口超时的问题',
    '帮我再调整商店图标颜色','把地图调暗一点','请调整art/new/Hero.png','部署服务']) {
    assert.deepEqual(ask(text,{focusedId:'shop'}),{kind:'work'},text);
  }
  assert.deepEqual(ask(vague,{candidates:[]}),{kind:'work'});
});

test('指明对象优先于连续修改焦点，支持省略对象和中文摘要',()=>{
  assert.deepEqual(ask('把刚才角色的头发改成银色',{focusedId:'shop'}),match('hero'));
  assert.deepEqual(ask('把女主角的眼睛改成蓝色'),match('hero'));
  assert.deepEqual(ask('再把眼睛改成蓝色',{focusedId:'hero'}),match('hero'));
  assert.deepEqual(ask('再暗一点',{focusedId:'shop'}),match('shop'));
  assert.deepEqual(ask('再暗一点，谢谢',{focusedId:'shop'}),match('shop'));
  assert.deepEqual(ask('谢谢，再帮我修一下角色立绘。'),match('hero'));
  assert.deepEqual(ask('请把商店背景调暗一点，谢谢！'),match('shop'));
  assert.equal(ask('把上一版的配色稍微调暗一些').kind,'ambiguous');
  assert.deepEqual(ask(vague,{candidates:[art[1]]}),match('shop'));
  assert.deepEqual(ask('麻烦把商店背景再调整一下'),match('shop'));
  assert.deepEqual(ask('能帮我修改角色立绘吗？'),match('hero'));
});

test('图片文件名、相对路径和显式附件不受中英文、大小写、路径分隔符影响',()=>{
  assert.deepEqual(ask('请更新 HERO.PNG'),match('hero'));
  assert.deepEqual(ask('把场景\\商店背景.png的颜色调暗'),match('shop'));
  assert.deepEqual(ask('Edit art/hero.png'),match('hero'));
  assert.deepEqual(ask('Please update Hero.png.'),match('hero'));
  assert.deepEqual(ask('把 Hero.png 换成商店背景.png'),match('hero'));
  assert.deepEqual(ask(vague,{focusedId:'shop',references:['hero.png']}),match('hero'));
  assert.deepEqual(ask(vague,{focusedId:'shop',references:['other.png']}),{kind:'work'});
  assert.deepEqual(ask('把附件里的颜色调暗一些',{references:['hero.png']}),match('hero'));
  assert.deepEqual(ask('修改商店背景.png',{references:['hero.png']}),match('shop'));
  assert.deepEqual(ask('修复登录接口超时的问题',{references:['hero.png']}),{kind:'work'});
  assert.deepEqual(ask('修改 unknown.ts',{references:['hero.png']}),{kind:'work'});
  assert.equal(ask(vague,{references:['hero.png','商店背景.png']}).kind,'ambiguous');
});

test('指代不明时询问业务对象，识别自然澄清和多名员工分别回答',()=>{
  const result=ask(vague,{focusedId:'invalid'});
  assert.equal(result.kind,'ambiguous');
  assert.match(result.question,/角色立绘/);
  assert.match(result.question,/商店背景/);
  assert.match(result.question,/art\/Hero.png/);
  assert.match(result.question,/场景\/商店背景.png/);
  assert.doesNotMatch(result.question,/接续|原生|分支|会话|上下文/);
  for(const [clarification,id] of [['我指的是角色立绘','hero'],['商店那张','shop'],['不是角色，是商店背景','shop'],
    ['第二个','shop'],['1','hero'],['hero.png','hero'],['角色立绘\n商店背景\n登录接口','shop']]) {
    assert.deepEqual(ask(vague,{clarification}),match(id),clarification);
  }
  for(const clarification of ['还没想好','不是角色','都不是，另画一张角色立绘','不选第一个']) {
    assert.equal(ask(vague,{clarification}).kind,'ambiguous');
  }
});

test('同名多版本和重复文件名不能仅按时间猜，用户可指明目录、版本或编号',()=>{
  const candidates=['v1','v2'].map(id=>({id,title:'角色立绘',files:[id+'/hero.png']}));
  const byVersion=(text,extra={})=>ask(text,{candidates,...extra});
  const result=byVersion('修改 hero.png');
  assert.equal(result.kind,'ambiguous');
  assert.match(result.question,/v1\/hero.png/);
  assert.match(result.question,/v2\/hero.png/);
  assert.deepEqual(byVersion('修改v1/hero.png'),match('v1'));
  assert.deepEqual(byVersion('修改角色立绘',{clarification:'最新那一版'}),match('v2'));
  assert.deepEqual(byVersion('修改角色立绘',{clarification:'最早的'}),match('v1'));
  assert.deepEqual(byVersion('修改角色立绘',{clarification:'我要 v2'}),match('v2'));
  assert.deepEqual(byVersion('修改角色立绘',{references:['v2/hero.png']}),match('v2'));
});

test('同一交付内的不同图片也要澄清目标，单张的源文件和导出文件不重复提问',()=>{
  const delivery={id:'scene',title:'第一版游戏美术',files:['角色立绘.psd','角色立绘.png','商店背景.png']};
  const one=(text,extra={})=>ask(text,{candidates:[delivery],focusedId:'scene',...extra});
  const result=one(vague);
  assert.equal(result.kind,'ambiguous');
  assert.match(result.question,/角色立绘/);
  assert.match(result.question,/商店背景/);
  const asset=objectName=>({...match('scene'),objectName});
  assert.deepEqual(one(vague,{clarification:'我指的是商店背景'}),asset('商店背景.png'));
  assert.deepEqual(one(vague,{clarification:'第二张'}),asset('商店背景.png'));
  assert.deepEqual(one(vague,{references:['角色立绘.png']}),asset('角色立绘.png'));
  assert.deepEqual(one('把角色的头发改成银色'),asset('角色立绘.psd'));
  assert.deepEqual(one('把刚才的颜色都调暗一点'),match('scene'));
  assert.deepEqual(one(vague,{candidates:[{...delivery,files:delivery.files.slice(0,2)}]}),match('scene'));
});

test('按程序功能和明确源码路径定位，多个源文件仍按一项工作处理',()=>{
  const candidates=[
    {id:'login',title:'登录接口',files:['api/login.ts','src/session.js','test/login.test.ts']},
    {id:'search',title:'商店搜索',files:['src/search.ts','src/search.css']}
  ];
  const code=text=>ask(text,{candidates});
  assert.deepEqual(code('修复登录接口超时的问题'),match('login'));
  assert.deepEqual(code('把商店搜索的颜色调暗一点'),match('search'));
  assert.deepEqual(code('Please fix src/session.js'),match('login'));
  assert.deepEqual(code('修改 src/other/session.js'),{kind:'work'});
  assert.deepEqual(code('添加地图加载功能'),{kind:'work'});
});

test('超长说明不逐词遍历历史或因焦点猜测，明确文件仍可定位',{timeout:3000},()=>{
  const candidates=Array.from({length:60},(_,i)=>({id:'v'+i,title:'美术与程序协作',
    files:['assets/frame-'+i+'.png'],summary:'已完成多人协作'}));
  const text='请调整颜色，'+'有说明。'.repeat(30000);
  assert.deepEqual(ask(text,{candidates,focusedId:'v3'}),{kind:'work'});
  assert.deepEqual(ask(text+'修改 assets/frame-55.png',{candidates}),match('v55'));
});
test('新工作附带局部限制仍隔离旧上下文',()=>{
  assert.equal(matchWork({text:'帮我设计一个新的商店界面。在工程中写入商店文件，版本号不需要写入文档。'}).kind,'new');
  assert.deepEqual(ask('修改 hero.png，不要动其他文件'),match('hero'));
  const check='核对 hero.png 版本号，不写文件';
  assert.deepEqual(ask(check),{kind:'chat'});
  assert.deepEqual(ask(check,{collaboration:true}),match('hero'));
});

test('确认的目标优先于后续操作说明中重复的短语，冲突的文件名不自动执行',()=>{
  const candidates=[
    {id:'hero',title:'美术与程序协作',summary:'已完成角色立绘',files:['hero.txt']},
    {id:'shop',title:'设计新的商店界面。在完整工程副本中写入文件',summary:'商店背景',files:['shop.txt']}
  ];
  assert.deepEqual(ask(vague,{candidates,clarification:'角色立绘。在完整工程副本中写入文件。'}),match('hero'));
  assert.equal(ask(vague,{candidates,clarification:'角色立绘。修改 shop.txt'}).kind,'ambiguous');
});

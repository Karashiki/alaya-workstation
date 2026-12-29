import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../store.mjs';
import { createStudio } from '../studio.mjs';
import { createKnowledge } from '../knowledge.mjs';

const read=(d,...names)=>readFileSync(join(d,...names),'utf8');
const memory={kind:'lesson',title:'菜单错位',content:'检查窄屏下的菜单。'};
const rule={category:'technical',title:'动画资源',content:'角色图集保留透明背景。'};
const marker=(tag,data)=>'<'+tag+'>'+JSON.stringify(data)+'</'+tag+'>';

function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-knowledge-')));
  const store=createStore(root);
  t.after(()=>{
    store.close();
    assert.equal(root,realpathSync.native(root));
    rmSync(root,{recursive:true,force:true});
  });
  const row=(table,id)=>{const r=store.get(table,id);if (!r) throw new Error('记录不存在');return r;};
  const k=createKnowledge({store,row,invalid:(message,status)=>Object.assign(new Error(message),{status})});
  const action=(action,fields={})=>store.tx(()=>k.action({...fields,action}));
  const hire=(p,settings={})=>store.tx(()=>k.setup(store.createWorkspace(store.add('workers',{
    projectId:p.id,employeeNo:store.nextEmployeeNo(),name:'周',role:'角色动画'
  })),settings));
  const project=()=>store.tx(()=>{
    const p=store.createProject('新游戏');
    const manager=hire(p,{templateId:k.state().templates[0].id});
    const project=store.patch('projects',p.id,{pmId:manager.id,description:'新项目'});
    k.management(project);
    return project;
  });
  const run=w=>store.add('runs',{projectId:w.projectId,workerId:w.id,kind:'work'});
  const learn=(w,run,text)=>store.tx(()=>k.learn(w,run,text));
  return {store,k,action,hire,project,run,learn,root,row};
}

test('六个游戏模板独立于管理权限，工作目录不包含个人记忆和任务档案', t=>{
  const {store,k,project,hire,run}=fixture(t);
  assert.equal(store.rows('projects').length,0);
  const roles=k.state().templates;
  assert.deepEqual(roles.map(r=>r.name),['游戏制作人','游戏策划','游戏程序','游戏美术','游戏 UI 设计','游戏测试']);
  const p=project(), w=hire(p,{templateId:roles[0].id});
  assert.notEqual(w.id,p.pmId);
  assert.equal(w.role,roles[0].role);
  assert.match(read(w.workspace,'Profile','ROLE.md'),/里程碑/);
  assert.deepEqual(readdirSync(w.workspace).sort(),['Memory','Profile','Tasks','Workspace']);
  const r=run(w);
  assert.equal(store.runDir(r),join(w.workspace,'Workspace'));
  store.before(r);
  k.taskDocs(store.add('tasks',{projectId:p.id,ownerId:w.id,title:'场景',status:'running'}));
  assert.deepEqual(store.collect(r),[]);
  assert.ok(existsSync(join(p.workspace,'Knowledge','TECHNICAL.md')));
});

test('员工建议须经用户确认，不能指定目标、提升权限、写入文档或提前交接', t=>{
  const {k,project,hire,run,learn,row,action}=fixture(t);
  const p=project(),w=hire(p),other=hire(p),r=run(w);
  const text='制作完毕。\n'+marker('memory',{...memory,workerId:other.id,pmId:w.id,source:'manual',id:p.id,
    approved:true,status:'approved',reviewedBy:'user',taskId:p.id,runId:p.id});
  assert.equal(learn(w,r,text),'制作完毕。');
  learn(w,r,text);
  assert.equal(k.state().memories.length,1);
  const [m]=k.state().memories;
  assert.equal(m.source,'auto');
  assert.equal(m.workerId,w.id);
  assert.equal(m.runId,r.id);
  assert.equal(m.taskId,undefined);
  assert.equal(m.status,'pending');
  assert.equal(m.reviewedBy,undefined);
  assert.equal(row('projects',p.id).pmId,p.pmId);
  assert.ok(k.state().templates.every(t=>t.experience.length===0));
  assert.ok(!read(w.workspace,'Memory','LESSONS.md').includes(memory.content));
  assert.ok(!k.prompt(w,r).includes(memory.content));
  const review={projectId:p.id,workerId:w.id,id:m.id,approved:true};
  assert.throws(()=>action('memory.save',{...memory,...review}),/已生效/);
  assert.throws(()=>action('memory.delete',review),/待确认/);
  assert.throws(()=>action('memory.inherit',{...review,templateId:k.state().templates[0].id}),/已生效/);
  assert.throws(()=>action('memory.resolve',{...review,projectId:project().id}),/不属于/);
  assert.throws(()=>action('memory.resolve',{...review,workerId:other.id}),/不属于/);
  assert.throws(()=>action('memory.resolve',{...review,approved:'yes'}),/参数/);
  assert.throws(()=>action('memory.resolve',{...review,content:'  '}),/记忆内容/);
  assert.throws(()=>action('memory.resolve',{...review,kind:'__proto__'}),/记忆类别/);
  action('worker.profile',{workerId:w.id,skills:'更新技能'});
  assert.ok(!read(w.workspace,'Memory','MEMORY.md').includes(memory.content));
  const saved=action('memory.resolve',{...review,kind:'preference',title:'窄屏菜单',content:'在 360 像素下核对布局。'});
  assert.equal(saved.status,'approved');
  assert.equal(saved.reviewedBy,'user');
  assert.ok(saved.reviewedAt);
  assert.equal(saved.runId,r.id);
  assert.deepEqual(saved.original,memory);
  assert.ok(read(w.workspace,'Memory','PREFERENCES.md').includes(saved.content));
  assert.ok(!read(w.workspace,'Memory','LESSONS.md').includes(memory.content));
  assert.ok(k.prompt(w,r).includes(saved.content));
  assert.ok(!k.prompt(w,r).includes(memory.content));
  assert.ok(!k.prompt(other,run(other)).includes(saved.content));
  assert.ok(!k.prompt(other,run(other)).includes(memory.content));
  const copied=action('memory.inherit',{...review,templateId:k.state().templates[0].id}).experience[0];
  assert.equal(copied.content,saved.content);
  assert.equal(copied.original,undefined);
  assert.throws(()=>action('memory.resolve',review),/已处理/);
  action('memory.delete',review);
  assert.equal(row('memories',m.id).original,undefined);
  assert.throws(()=>learn(other,r,text),/不匹配/);
});

test('拒绝后保留来源，不进入提示或文档，旧版记忆与手动记忆继续直接生效', t=>{
  const {k,project,hire,run,learn,store,action}=fixture(t);
  const p=project(), w=hire(p), r=run(w);
  const legacy=store.add('memories',{projectId:p.id,workerId:w.id,source:'auto',...memory,content:'旧版记忆'});
  learn(w,r,marker('memory',memory));
  const proposal=k.state().memories.find(m=>m.status==='pending');
  const rejected=action('memory.resolve',{id:proposal.id,approved:false,content:'拒绝时不修改建议'});
  assert.equal(rejected.status,'rejected');
  assert.equal(rejected.content,memory.content);
  assert.equal(rejected.runId,r.id);
  assert.throws(()=>action('memory.resolve',{id:proposal.id,approved:true}),/已处理/);
  assert.throws(()=>action('memory.inherit',{id:proposal.id,templateId:k.state().templates[0].id}),/已生效/);
  const manual=action('memory.save',{workerId:w.id,...memory,status:'pending',source:'auto',content:'手动经验'});
  assert.equal(manual.status,'approved');
  assert.equal(manual.source,'manual');
  for(const text of [k.prompt(w,r),read(w.workspace,'Memory','MEMORY.md')]) {
    assert.ok(text.includes(legacy.content));
    assert.ok(text.includes(manual.content));
    assert.ok(!text.includes(memory.content));
  }
  action('memory.delete',{id:rejected.id});
  assert.equal(k.state().memories.length,2);
});

test('关闭个人记忆后跳过加载与个人提议，探索执行不采集任何知识，项目规范照常生效', t=>{
  const {k,project,hire,run,learn,action}=fixture(t);
  const p=project(), w=hire(p), r=run(w);
  action('memory.save',{workerId:w.id,...memory});
  const text=['完成',marker('memory',{...memory,content:'个人备忘'}),marker('policy',rule)].join('\n');
  const off={...r,noPersonalMemory:true};
  assert.ok(!k.prompt(w,off).includes(memory.content));
  assert.ok(!k.prompt(w,off).includes('<memory>'));
  assert.ok(k.prompt(w,off).includes('<policy>'));
  assert.equal(learn(w,off,text),'完成');
  assert.equal(k.state().memories.length,1);
  assert.equal(k.state().policies.length,1);
  action('policy.resolve',{id:k.state().policies[0].id,approved:true});
  assert.ok(k.prompt(w,off).includes(rule.content));
  for(const noPersonalMemory of [false,true]) {
    const explore={...r,exploration:true,noPersonalMemory};
    assert.doesNotMatch(k.prompt(w,explore),/<memory>|<policy>/);
    assert.ok(k.prompt(w,explore).includes(rule.content));
    assert.equal(k.prompt(w,explore).includes(memory.content),!noPersonalMemory);
    assert.equal(learn(w,explore,text.replace(rule.content,'探索提议')),'完成');
  }
  assert.equal(k.state().memories.length,1);
  assert.equal(k.state().policies.length,1);
});

test('结构标签只作为提议解析，不抛弃正文，不破坏其他协助指令', t=>{
  const {k,project,hire,run,learn}=fixture(t);
  const w=hire(project()),r=run(w);
  assert.equal(k.stripSuggestions('已完成。\r\n'+marker('memory',memory)+'\r\n'+marker('policy',rule)),'已完成。');
  assert.deepEqual(k.state().policies,[]);
  assert.equal(learn(w,r,'正常回复\n<memory>bad</memory>'),'正常回复');
  assert.equal(learn(w,r,'<memory>无标题</memory>\n<support-request>画背景</support-request>'),'<support-request>画背景</support-request>');
  assert.equal(learn(w,r,marker('memory',{...memory,kind:'__proto__'})),'');
  assert.deepEqual(k.state().memories,[]);
  assert.ok(!k.prompt(w,{kind:'plan'}).includes('<memory>'));
  assert.ok(!k.prompt(w,{kind:'room-coordinate'}).includes('<policy>'));
});

test('个人记忆编辑、修正和删除只影响所属员工，跨工位写入被拒绝', t=>{
  const {k,action,project,hire,run}=fixture(t);
  const p=project(),w=hire(p),other=hire(p);
  const m=action('memory.save',{workerId:w.id,...memory});
  assert.throws(()=>action('memory.save',{workerId:other.id,id:m.id,...memory}),/不属于/);
  assert.throws(()=>action('memory.delete',{id:m.id,projectId:project().id}),/不属于/);
  const edited=action('memory.save',{workerId:w.id,id:m.id,...memory,kind:'preference',content:'用户喜欢预留安全边距。'});
  assert.ok(!read(w.workspace,'Memory','LESSONS.md').includes(memory.content));
  assert.ok(read(w.workspace,'Memory','PREFERENCES.md').includes(edited.content));
  assert.ok(k.prompt(w,run(w)).includes(edited.content));
  action('memory.delete',{id:m.id});
  assert.ok(!k.prompt(w,run(w)).includes(edited.content));
  assert.ok(!read(w.workspace,'Memory','PREFERENCES.md').includes(edited.content));
  assert.throws(()=>action('memory.inherit',{id:m.id,templateId:k.state().templates[2].id}),/不存在/);
});

test('用户仅交接选中经验，其他项目和同岗位新员工不会自动获得私人内容', t=>{
  const {k,action,project,hire,root}=fixture(t);
  const tId=k.state().templates[2].id;
  const w=hire(project(),{templateId:tId});
  const m=action('memory.save',{workerId:w.id,...memory});
  action('memory.save',{workerId:w.id,kind:'lesson',title:'私人经验',content:'不得跨项目自动复制'});
  const shared=action('memory.inherit',{id:m.id,templateId:tId,content:'测试多分辨率'});
  assert.equal(shared.experience.length,1);
  const x=shared.experience[0];
  assert.deepEqual(Object.keys(x).sort(),['content','id','kind','title']);
  assert.ok(!JSON.stringify(shared).includes(w.projectId));
  assert.ok(!read(root,'Templates','Roles',tId,'ROLE.md').includes(memory.content));
  assert.ok(read(root,'Templates','Roles',tId,'ROLE.md').includes(x.content));
  const second=project(),a=hire(second,{templateId:tId}),b=hire(second,{templateId:tId,experienceIds:[x.id]});
  assert.ok(!k.state().memories.some(m=>m.workerId===a.id));
  const copied=k.state().memories.filter(m=>m.workerId===b.id);
  assert.equal(copied.length,1);
  assert.equal(copied[0].content,x.content);
  assert.equal(copied[0].source,'inherited');
  assert.ok(!JSON.stringify(copied).includes(w.projectId));
  action('template.removeExperience',{templateId:tId,id:x.id});
  assert.ok(!read(root,'Templates','Roles',tId,'ROLE.md').includes(x.content));
  assert.ok(read(b.workspace,'Memory','LESSONS.md').includes(x.content));
  assert.throws(()=>hire(second,{templateId:tId,experienceIds:[x.id]}),/重新选择/);
});

test('模板库支持自定义岗位，删除模板保留既有员工的职责快照', t=>{
  const {action,k,project,hire,row}=fixture(t);
  const tt=action('template.save',{name:'游戏音频',role:'制作战斗音效',skills:'混音'});
  assert.equal(k.state().templates.length,7);
  const worker=hire(project(),{templateId:tt.id});
  assert.equal(worker.role,tt.role);
  assert.throws(()=>action('template.delete',{templateId:k.state().templates[0].id}),/不可删除/);
  action('template.delete',{templateId:tt.id});
  assert.equal(row('workers',worker.id).role,tt.role);
  assert.equal(k.state().templates.length,6);
  const changed=action('worker.profile',{workerId:worker.id,skills:'采样'});
  assert.equal(changed.role,worker.role);
  assert.match(read(worker.workspace,'Profile','SKILLS.md'),/采样/);
});

test('项目规范必须经用户批准后才对项目生效，模型与 PM 均不能声明已审批', t=>{
  const {learn,k,project,hire,run,row,action}=fixture(t);
  const p=project(),pm=row('workers',p.pmId),w=hire(p),stranger=hire(project());
  learn(pm,run(pm),marker('policy',{...rule,status:'approved',approved:true,projectId:stranger.projectId}));
  const [proposal]=k.state().policies;
  assert.equal(proposal.status,'pending');
  assert.equal(proposal.projectId,p.id);
  assert.ok(!k.prompt(w,run(w)).includes(rule.content));
  assert.ok(!read(p.workspace,'Knowledge','TECHNICAL.md').includes(rule.content));
  assert.throws(()=>action('memory.inherit',{templateId:k.state().templates[1].id,policyId:proposal.id}),/已生效/);
  assert.throws(()=>action('policy.resolve',{approved:true,id:proposal.id,projectId:stranger.projectId}),/有误/);
  const updated=action('policy.resolve',{approved:true,id:proposal.id,content:'已批准的图集约束'});
  assert.equal(updated.status,'approved');
  assert.equal(updated.original.content,rule.content);
  assert.ok(k.prompt(w,run(w)).includes(updated.content));
  assert.ok(!k.prompt(stranger,run(stranger)).includes(updated.content));
  assert.ok(read(p.workspace,'Knowledge','TECHNICAL.md').includes(updated.content));
  assert.equal(action('memory.inherit',{templateId:k.state().templates[1].id,policyId:proposal.id}).experience.length,1);
  assert.throws(()=>action('policy.resolve',{approved:true,id:proposal.id}),/已处理/);
});

test('涉及全项目的记忆建议只生成待审批规范，拒绝后不加载', t=>{
  const {k,project,hire,run,learn,action}=fixture(t);
  const w=hire(project()),r=run(w);
  learn(w,r,marker('memory',{...memory,content:'所有员工必须先生成缩略图'}));
  assert.equal(k.state().memories.length,0);
  const [proposal]=k.state().policies;
  action('policy.resolve',{id:proposal.id,approved:false});
  assert.ok(!k.prompt(w,r).includes(proposal.content));
});

test('修改、废除规范均需审批且保留版本，不会影响其他项目', t=>{
  const {k,action,project,hire,run}=fixture(t);
  const p=project(),w=hire(p),r=run(w);
  function approve(data) {
    return action('policy.resolve',{id:action('policy.propose',{projectId:p.id,...data}).id,approved:true});
  }
  const one=approve(rule);
  assert.throws(()=>action('policy.propose',{projectId:project().id,previousId:one.id,operation:'retire'}),/本项目/);
  const second=action('policy.propose',{projectId:p.id,previousId:one.id,content:'图集测试新要求'});
  assert.ok(k.prompt(w,r).includes(one.content));
  assert.ok(!k.prompt(w,r).includes(second.content));
  action('policy.resolve',{id:second.id,approved:true});
  assert.equal(second.version,2);
  assert.ok(!k.prompt(w,r).includes(one.content));
  assert.ok(k.prompt(w,r).includes(second.content));
  const three=approve({previousId:second.id,operation:'retire'});
  assert.equal(three.version,3);
  assert.ok(!k.prompt(w,r).includes(second.content));
  assert.ok(!read(p.workspace,'Knowledge','MEMORY.md').includes(second.content));
  assert.ok(read(p.workspace,'Management','DECISIONS.md').includes(one.content));
});

test('角色变更、文档和新建目录可随外层事务完整回退', t=>{
  const {k,store,action,project,hire,row}=fixture(t);
  const p=project(),w=hire(p);
  const original=read(w.workspace,'Profile','ROLE.md');
  assert.throws(()=>store.tx(()=>{
    action('worker.profile',{workerId:w.id,role:'修订一'});
    action('worker.profile',{workerId:w.id,role:'修订二'});
    action('memory.save',{workerId:w.id,...memory});
    hire(p);
    throw new Error('回退');
  }),/回退/);
  assert.equal(read(w.workspace,'Profile','ROLE.md'),original);
  assert.equal(row('workers',w.id).role,w.role);
  assert.equal(k.state().memories.length,0);
  assert.ok(readdirSync(join(w.workspace,'Profile')).every(n=>n.endsWith('.md')));
  assert.equal(readdirSync(join(p.workspace,'Employees')).length,2);
  const projectCount=readdirSync(store.projectsRoot).length;
  assert.throws(()=>store.tx(()=>{project(); throw new Error('回退');}),/回退/);
  assert.equal(readdirSync(store.projectsRoot).length,projectCount);
});

test('任务档案与经理交接只保存获准的管理资料', t=>{
  const {k,store,project,hire,row,action}=fixture(t);
  const p=project(),a=row('workers',p.pmId),b=hire(p);
  action('memory.save',{workerId:a.id,...memory});
  const task=store.add('tasks',{ownerId:b.id,projectId:p.id,title:'角色着色',mode:'managed',summary:'进行中',status:'running',brief:'着色需求'});
  store.add('tasks',{ownerId:b.id,projectId:p.id,title:'用户私人任务',mode:'direct',status:'running'});
  k.taskDocs(task);
  const root=join(b.workspace,'Tasks',task.id);
  assert.equal(read(root,'TASK.md').includes(task.brief),true);
  assert.equal(read(root,'SUMMARY.md').includes(task.summary),true);
  assert.ok(read(p.workspace,'Management','PROGRESS.md').includes(task.title));
  const record=k.handover(p,a,b);
  const text=read(p.workspace,'Management','Handover',record.id+'.md');
  assert.ok(text.includes(task.title));
  assert.ok(!text.includes(memory.content));
  assert.ok(!text.includes('用户私人任务'));
});

test('个人和公共文档不接受相对越界路径或外部硬链接', t=>{
  const {store,project,hire,root}=fixture(t);
  const w=hire(project());
  const outside=join(root,'keep.txt');
  writeFileSync(outside,'keep');
  assert.throws(()=>store.writeDocument({projectId:w.projectId,workerId:w.id},'../keep.md','unsafe'));
  try { linkSync(outside,join(w.workspace,'Profile','link.md')); }
  catch (error) {
    if (['EPERM','EACCES','ENOTSUP'].includes(error.code)) return t.skip('该文件系统不允许创建测试硬链接');
    throw error;
  }
  assert.throws(()=>store.writeDocument({projectId:w.projectId,workerId:w.id},'Profile/link.md','unsafe'),/链接/);
  assert.equal(read(root,'keep.txt'),'keep');
});

test('项目未选择模板时自动使用游戏制作人，显式自定义岗位仍然保留', t=>{
  const {store,row,k}=fixture(t);
  const studio=createStudio(store,{availability:()=>({codex:true})});
  try {
    const pm={name:'周',engine:'codex'};
    const first=studio.action({action:'project.create',name:'演示一',pm});
    assert.equal(row('workers',first.pmId).templateId,k.state().templates[0].id);
    const second=studio.action({action:'project.create',name:'演示二',pm:{...pm,role:'分工',templateId:'',templateName:'游戏监制'}});
    assert.equal(row('workers',second.pmId).templateName,'游戏监制');
    assert.equal(row('workers',second.pmId).templateId,null);
  } finally {studio.shutdown();}
});

test('会议工作中的个人经验待确认，会议、正式记忆和交付文件不包含提议', async t=>{
  const {store,row,k}=fixture(t);
  let worker;
  let prompted=false,leaked=false;
  const studio=createStudio(store,{availability:()=>({codex:true}),runAgent:async({workerId,prompt})=>{
    if(workerId===worker.id) {
      prompted=prompt.includes('<memory>');
      return {text:'验收测试完成。\n'+marker('memory',memory)};
    }
    const [artifact]=store.rows('artifacts');
    leaked ||= prompt.includes(memory.content);
    return {text:JSON.stringify({
      action:artifact?'deliver':'dispatch',title:'测试战斗关卡',summary:'完成一次测试',deliveryType:'files',
      artifactIds:artifact?[artifact.id]:[],reviewerIds:[],
      assignments:artifact?[]:[{kind:'work',workerId:worker.id,instruction:'测试关卡并说明结论',artifactIds:[]}]
    })};
  }});
  try {
    const p=studio.action({action:'project.create',name:'战斗关卡',pm:{name:'赵',engine:'codex'}});
    worker=studio.action({action:'worker.create',projectId:p.id,name:'陈',engine:'codex',templateId:k.state().templates.at(-1).id});
    const room=studio.action({action:'meeting.open',projectId:p.id,text:'测试关卡并提交文字报告'});
    for(let i=0;i<100;i++){
      await new Promise(resolve=>setTimeout(resolve,10));
      if(studio.idle()) break;
    }
    const saved=row('meetings',room.id);
    assert.equal(saved.status,'review');
    assert.equal(prompted,true);
    assert.equal(leaked,false);
    assert.equal(k.state().memories[0].workerId,worker.id);
    assert.equal(k.state().memories[0].status,'pending');
    assert.equal(k.state().memories[0].roomId,room.id);
    assert.ok(!read(worker.workspace,'Memory','MEMORY.md').includes(memory.content));
    assert.equal(saved.entries.find(e=>e.role==='worker').text,'验收测试完成。');
    assert.equal(readFileSync(store.file(saved.resultArtifactIds[0]),'utf8'),'验收测试完成。');
  } finally {studio.shutdown();}
});

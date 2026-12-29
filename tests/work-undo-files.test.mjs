import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {createStore} from '../store.mjs';

const read=(dir,name)=>fs.readFileSync(join(dir,name),'utf8');
const write=(dir,name,bytes)=>{
  const target=join(dir,name);
  fs.mkdirSync(dirname(target),{recursive:true});
  fs.writeFileSync(target,bytes);
};
function fixture(t) {
  const root=fs.mkdtempSync(join(tmpdir(),'alaya-undo-test-'));
  const store=createStore(root);
  t.after(()=>{store.close();fs.rmSync(root,{recursive:true,force:true});});
  const projectId=store.createProject('撤销测试').id;
  const worker=()=>store.createWorkspace(store.add('workers',{projectId,employeeNo:store.nextEmployeeNo()}));
  const a=worker(),b=worker(),shared=store.sharedWorkspace(projectId);
  const personal=w=>store.runDir({projectId,workerId:w.id});
  const start=(w=a,workMode)=>{
    const run=store.add('runs',{projectId,workerId:w.id,kind:'room-work',status:'running',
      undoable:true,shared:!!workMode,isolated:!!workMode,workMode});
    store.before(run);
    return {run,dir:store.runDir(run)};
  };
  const finish=({run})=>{
    const artifacts=store.collect(run);
    store.patch('runs',run.id,{status:'completed'});
    store.discardCopy(run);
    return artifacts;
  };
  return {root,store,projectId,a,b,shared,personal,start,finish};
}

test('按员工列出本人可用文件，未指定员工仍列出共享工程',t=>{
  const {store,projectId,personal,shared,a,b}=fixture(t);
  write(shared,'common.txt','共享');
  write(personal(a),'ui/face.png','立绘');
  write(personal(a),'.inputs/test/file.txt','缓存');
  write(personal(a),'.env','未公开');
  write(personal(b),'main.js','程序');
  const names=options=>store.workspaceFiles(projectId,options).map(f=>f.name);
  assert.deepEqual(names(),['common.txt']);
  assert.deepEqual(names({workerId:a.id}),['ui/face.png']);
  assert.deepEqual(names({workerId:b.id}),['main.js']);
  assert.deepEqual(names({workerId:a.id,imagesOnly:true}),['ui/face.png']);
  const other=store.createProject('另一项目');
  assert.throws(()=>store.workspaceFiles(other.id,{workerId:a.id}),/员工不属于/);
});

test('个人工作按实际改动预览和撤销，外层事务失败时连同被删目录一起还原',t=>{
  const {store,a,start,finish,personal}=fixture(t);
  const dir=personal(a);
  write(dir,'old/file.txt','要恢复');
  write(dir,'a.txt','旧版');
  const job=start();
  fs.unlinkSync(join(dir,'old/file.txt'));
  fs.rmdirSync(join(dir,'old'));
  write(dir,'a.txt','新版');
  write(dir,'added.png',Buffer.from([0,255,5]));
  const artifacts=finish(job);
  write(dir,'other.txt','外部修改');
  const preview=store.undoWork([job.run],{dryRun:true});
  assert.deepEqual(preview.conflicts,[]);
  assert.deepEqual(preview.files.map(f=>[f.name,f.change]).sort(),[
    ['a.txt','modified'],['added.png','created'],['old/file.txt','deleted']
  ]);
  assert.ok(preview.files.every(f=>!f.shared && f.workerId===a.id));
  function unchanged() {
    assert.equal(read(dir,'a.txt'),'新版');
    assert.deepEqual([...fs.readFileSync(join(dir,'added.png'))],[0,255,5]);
    assert.deepEqual(fs.readdirSync(dir).sort(),['a.txt','added.png','other.txt']);
  }
  unchanged();
  assert.throws(()=>store.tx(()=>{
    assert.deepEqual(store.undoWork([job.run]),preview);
    assert.equal(read(dir,'old/file.txt'),'要恢复');
    throw new Error('模拟事务失败');
  }),/模拟事务失败/);
  unchanged();
  assert.deepEqual(store.tx(()=>store.undoWork([job.run])),preview);
  assert.equal(read(dir,'old/file.txt'),'要恢复');
  assert.equal(read(dir,'a.txt'),'旧版');
  assert.equal(read(dir,'other.txt'),'外部修改');
  assert.deepEqual(fs.readdirSync(dir).sort(),['a.txt','old','other.txt']);
  assert.deepEqual(store.rows('artifacts'),artifacts);
});

test('按需和完整共享副本连续修改、删后重建、净变化为空和同名个人文件相互独立',t=>{
  const {store,a,b,start,finish,shared,personal}=fixture(t);
  write(shared,'script.js','初始');
  write(shared,'untouched.txt','未签出');
  write(shared,'change.txt','修改前');
  const first=start(a,'sparse');
  store.checkout(first.run,{edit:['script.js','change.txt']});
  write(first.dir,'script.js','中间');
  fs.unlinkSync(join(first.dir,'change.txt'));
  write(first.dir,'tmp.txt','临时');
  finish(first);
  const second=start(b,'full');
  write(second.dir,'script.js','最终');
  write(second.dir,'change.txt','修改后');
  fs.unlinkSync(join(second.dir,'tmp.txt'));
  finish(second);
  const mine=start(a);
  write(mine.dir,'script.js','个人版');
  finish(mine);
  const other=start(b);
  write(other.dir,'script.js','保留');
  finish(other);
  write(shared,'untouched.txt','别人的修改');
  assert.ok(store.undoWork([second.run,first.run]).conflicts.includes('script.js'));
  const result=store.undoWork([first.run,second.run,mine.run]);
  assert.deepEqual(result.conflicts,[]);
  assert.equal(result.files.length,3);
  assert.deepEqual(result.files.find(f=>f.shared && f.name==='script.js'),
    {name:'script.js',change:'modified',workerId:b.id,shared:true});
  assert.equal(read(shared,'script.js'),'初始');
  assert.equal(read(shared,'change.txt'),'修改前');
  assert.equal(read(shared,'untouched.txt'),'别人的修改');
  assert.equal(read(personal(b),'script.js'),'保留');
  assert.ok(!fs.existsSync(join(mine.dir,'script.js')));
  assert.ok(!fs.existsSync(join(shared,'tmp.txt')));
});

test('三方合并恢复真实写入前版本，同字节已交付文件不归副本所有',t=>{
  const {store,a,b,start,finish,shared}=fixture(t);
  write(shared,'main.js','a\nb\nc\n');
  const mine=start(a,'full'),other=start(b,'full');
  write(other.dir,'main.js','A\nb\nc\n');
  write(mine.dir,'main.js','a\nb\nC\n');
  for(const job of [mine,other]) write(job.dir,'same.txt','共同版本');
  finish(other);
  const artifacts=finish(mine);
  assert.equal(artifacts.find(a=>a.name==='same.txt').applied,false);
  assert.equal(read(shared,'main.js'),'A\nb\nC\n');
  const {files,conflicts}=store.undoWork([mine.run]);
  assert.deepEqual(conflicts,[]);
  assert.deepEqual(files.map(f=>f.name),['main.js']);
  assert.equal(read(shared,'main.js'),'A\nb\nc\n');
  assert.equal(read(shared,'same.txt'),'共同版本');
  store.patch('runs',mine.run.id,{undone:true});
  assert.deepEqual(store.undoWork([other.run]).conflicts,[]);
  assert.equal(read(shared,'main.js'),'a\nb\nc\n');
  assert.ok(!fs.existsSync(join(shared,'same.txt')));
});

test('后续写入即使恢复相同字节也阻止整组撤销，已撤销的交付不阻塞',t=>{
  const {store,a,b,start,finish,shared}=fixture(t);
  const one=start(a,'sparse');
  write(one.dir,'file.txt','第一版');
  write(one.dir,'safe.txt','保留');
  const [first]=finish(one);
  const two=start(b,'full');
  write(two.dir,'file.txt','第二版');
  finish(two);
  const three=start(b,'full');
  write(three.dir,'file.txt','第一版');
  finish(three);
  assert.deepEqual(store.undoWork([one.run]).conflicts,['file.txt']);
  assert.equal(read(shared,'safe.txt'),'保留');
  assert.deepEqual(store.undoWork([two.run,three.run]),{files:[],conflicts:[]});
  for(const job of [two,three]) store.patch('runs',job.run.id,{undone:true});
  assert.deepEqual(store.undoWork([one.run],{dryRun:true}).conflicts,[]);
  store.restore(first.id);
  assert.deepEqual(store.undoWork([one.run]).conflicts,[first.name]);
});

test('按相反顺序逐次撤销两次真实写入，前一次的预览和执行不误报冲突',t=>{
  const {store,start,finish,a,b,shared}=fixture(t);
  write(shared,'main.js','初始');
  const first=start(a,'full');
  write(first.dir,'main.js','第一次');
  finish(first);
  const last=start(b,'full');
  write(last.dir,'main.js','第二次');
  finish(last);
  const undo=job=>store.tx(()=>{
    const plan=store.undoWork([job.run],{dryRun:true});
    assert.deepEqual(plan.conflicts,[]);
    assert.deepEqual(store.undoWork([job.run]),plan);
    store.patch('runs',job.run.id,{undone:true});
  });
  undo(last);
  assert.equal(read(shared,'main.js'),'第一次');
  undo(first);
  assert.equal(read(shared,'main.js'),'初始');
});

test('跨步版本不连续或当前有外部编辑，预检不缓存外部文件且全部工位不落盘',t=>{
  const {store,root,a,b,start,finish,personal}=fixture(t);
  const one=start(a);
  write(one.dir,'a.txt','v1');
  write(one.dir,'extra.txt','v1');
  finish(one);
  write(one.dir,'a.txt','外部改动');
  const two=start(a);
  write(two.dir,'a.txt','v2');
  finish(two);
  const three=start(b);
  write(three.dir,'other.txt','保留');
  finish(three);
  write(one.dir,'extra.txt','未存档的外部改动');
  const blobs=fs.readdirSync(join(root,'blobs')).sort();
  const runs=[one.run,two.run,three.run];
  for(const dryRun of [true,false]) {
    assert.deepEqual(store.undoWork(runs,{dryRun}).conflicts.sort(),['a.txt','extra.txt']);
    assert.deepEqual(fs.readdirSync(join(root,'blobs')).sort(),blobs);
    assert.equal(read(personal(a),'a.txt'),'v2');
    assert.equal(read(personal(b),'other.txt'),'保留');
  }
});

test('纯文字执行允许空撤销，旧快照、伪造路径和缺少快照证据均拒绝',t=>{
  const {store,start,finish,root,projectId,a}=fixture(t);
  const empty=start();
  finish(empty);
  assert.deepEqual(store.undoWork([empty.run]),{files:[],conflicts:[]});
  const legacy=store.add('runs',{projectId,workerId:a.id,kind:'room-work',status:'completed'});
  store.before(legacy);
  write(empty.dir,'legacy.txt','历史记录');
  store.collect(legacy);
  assert.throws(()=>store.undoWork([legacy]),{code:'undo-unavailable'});
  store.patch('runs',empty.run.id,{undoProof:'0'.repeat(64)});
  assert.throws(()=>store.undoWork([empty.run]),{code:'undo-unavailable'});
  const job=start();
  write(job.dir,'test.txt','保留');
  const [item]=finish(job);
  store.patch('artifacts',item.id,{name:'../outside.txt'});
  assert.throws(()=>store.undoWork([job.run]),{code:'undo-unavailable'});
  store.patch('artifacts',item.id,{name:item.name,hash:'a'.repeat(64)});
  assert.throws(()=>store.undoWork([job.run]),{code:'undo-unavailable'});
  store.patch('artifacts',item.id,{hash:item.hash});
  fs.unlinkSync(join(root,'blobs',item.hash));
  assert.deepEqual(store.undoWork([job.run]).conflicts,[item.name]);
  assert.equal(read(job.dir,item.name),'保留');
});

test('链接目录或硬链接即便目标内容匹配也不执行撤销',t=>{
  const {store,start,finish,root,personal,a}=fixture(t);
  write(root,'original.txt','未被快照读取的历史文件');
  const link=join(personal(a),'before.txt');
  try { fs.linkSync(join(root,'original.txt'),link); }
  catch(error) {
    if(error.code==='EPERM') return t.skip('当前环境不允许创建硬链接');
    throw error;
  }
  const job=start();
  fs.unlinkSync(link);
  write(job.dir,'before.txt','替换为普通文件');
  write(job.dir,'assets/icons.txt','字体');
  write(job.dir,'sound.txt','音效');
  finish(job);
  const outside=join(root,'outside');
  fs.renameSync(join(job.dir,'assets'),outside);
  try {
    fs.symlinkSync(outside,join(job.dir,'assets'),process.platform==='win32'?'junction':'dir');
    fs.linkSync(join(job.dir,'sound.txt'),join(outside,'hard.txt'));
  } catch(error) {
    if(error.code==='EPERM') return t.skip('当前环境不允许创建目录联接或硬链接');
    throw error;
  }
  assert.deepEqual(store.undoWork([job.run]).conflicts.sort(),['assets/icons.txt','before.txt','sound.txt']);
  assert.equal(read(job.dir,'before.txt'),'替换为普通文件');
  assert.equal(read(outside,'icons.txt'),'字体');
  assert.equal(read(outside,'hard.txt'),'音效');
});

test('先撤早交付的分区不改写原件或凭证，失败回滚及继续交付后仍能撤销',t=>{
  const {store,root,shared,a,b,start,finish}=fixture(t);
  const name='Shop.js';
  const original='color=0\nsize=0\nprice=0\nwidth=0\nheight=0\n';
  const first=original.replace('color=0','color=1').replace('height=0','height=1');
  const second=first.replace('price=0','price=2').replace('size=0','size=2');
  const kept=original.replace('price=0','price=2').replace('size=0','size=2');
  write(shared,name,original);
  const x=start(a,'sparse');
  store.checkout(x.run,{edit:[name]});
  write(x.dir,name,first);finish(x);
  const y=start(b,'full');
  write(y.dir,name,second);
  const [artifact]=finish(y);
  const snapshot=()=>store.transfer.read(a.projectId).snapshots;
  const before=snapshot(),proof=store.get('runs',y.run.id).undoProof;
  const blobs=()=>fs.readdirSync(join(root,'blobs')).sort();
  const unchanged=blobs();
  const p=store.undoWork([x.run],{dryRun:true});
  assert.deepEqual(p.files[0].preservedWorkerIds,[b.id]);
  assert.deepEqual(blobs(),unchanged);
  assert.equal(store.get('runs',y.run.id).undoRebases,undefined);
  function undoFirst() {
    assert.deepEqual(store.undoWork([x.run]),p);
    store.patch('runs',x.run.id,{undone:true});
    assert.equal(read(shared,name),kept);
  }
  assert.throws(()=>store.tx(()=>{undoFirst();throw Error('取消本次事务');}),/取消本次事务/);
  assert.equal(read(shared,name),second);
  assert.deepEqual(blobs(),unchanged);
  assert.equal(store.get('runs',y.run.id).undoRebases,undefined);
  store.tx(undoFirst);
  assert.deepEqual(snapshot(),before);
  assert.equal(fs.readFileSync(store.file(artifact.id),'utf8'),second);
  assert.equal(store.get('runs',y.run.id).undoProof,proof);
  const originalRecord=store.get('runs',y.run.id).undoRebases;
  assert.deepEqual(originalRecord[0].removed,[x.run.id]);
  const corrupt=structuredClone(originalRecord);
  corrupt[0].edits[0].before.hash=artifact.hash;
  store.patch('runs',y.run.id,{undoRebases:corrupt});
  assert.throws(()=>store.undoWork([y.run]),{code:'undo-unavailable'});
  assert.equal(read(shared,name),kept);
  store.patch('runs',y.run.id,{undoRebases:originalRecord});
  const z=start(a,'full');
  write(z.dir,name,kept.replace('width=0','width=3'));finish(z);
  assert.deepEqual(store.undoWork([y.run]).conflicts,[]);
  store.patch('runs',y.run.id,{undone:true});
  assert.equal(read(shared,name),original.replace('width=0','width=3'));
  assert.deepEqual(store.undoWork([z.run]).conflicts,[]);
  assert.equal(read(shared,name),original);
});

test('并发正向合入的后来交付可单独保留，连续撤销以实际合入前的版本为准',t=>{
  const {store,shared,a,b,start,finish}=fixture(t);
  write(shared,'a.js','a\nb\nc\n');
  const x=start(a,'full'),y=start(b,'full');
  write(x.dir,'a.js','A\nb\nc\n');
  write(y.dir,'a.js','a\nb\nC\n');
  finish(x);finish(y);
  assert.equal(read(shared,'a.js'),'A\nb\nC\n');
  assert.deepEqual(store.undoWork([x.run]).files[0].preservedWorkerIds,[b.id]);
  assert.equal(read(shared,'a.js'),'a\nb\nC\n');
  store.patch('runs',x.run.id,{undone:true});
  assert.deepEqual(store.undoWork([y.run]).conflicts,[]);
  assert.equal(read(shared,'a.js'),'a\nb\nc\n');
});

test('连续记录含重叠写入又被改回时仍冲突，其他文件不落盘也不写入新的撤销记录',t=>{
  const {store,shared,a,b,start,finish}=fixture(t);
  for(const name of ['ok.js','collision.js']) write(shared,name,'a\nb\nc\n');
  const first=start(a,'full');
  for(const name of ['ok.js','collision.js']) write(first.dir,name,'A\nb\nc\n');
  finish(first);
  const later=start(b,'full');
  write(later.dir,'ok.js','A\nb\nC\n');
  write(later.dir,'collision.js','changed\nb\nc\n');
  finish(later);
  const again=start(b,'full');
  write(again.dir,'collision.js','A\nb\nC\n');
  finish(again);
  assert.deepEqual(store.undoWork([first.run]).conflicts,['collision.js']);
  assert.equal(store.get('runs',later.run.id).undoRebases,undefined);
  for(const name of ['ok.js','collision.js']) assert.equal(read(shared,name),'A\nb\nC\n');
});

test('文件类型、大小与存在状态不符合逐行合并条件时，保留全部后续交付',t=>{
  const {store,shared,a,b,start,finish}=fixture(t);
  const files=['a.json','a.xml','a.yaml','a.csv','art.png','a.prefab','a.unity','a.dat','bad.js','large.md','new.js','deleted.js'];
  const bytes=(name,value)=>name==='bad.js'?Buffer.concat([Buffer.from([255]),Buffer.from(value)]):
    name==='large.md'?value+'f'.repeat(262144):value;
  for(const name of files) if(name!=='new.js') write(shared,name,bytes(name,'a\nb\nc\n'));
  const x=start(a,'full');
  for(const name of files) write(x.dir,name,bytes(name,'A\nb\nc\n'));
  finish(x);
  const y=start(b,'full');
  for(const name of files) {
    if(name==='deleted.js') fs.unlinkSync(join(y.dir,name));
    else write(y.dir,name,bytes(name,'A\nb\nC\n'));
  }
  finish(y);
  assert.deepEqual(store.undoWork([x.run]).conflicts.sort(),files.sort());
  for(const name of files) {
    if(name==='deleted.js') assert.equal(fs.existsSync(join(shared,name)),false);
    else assert.deepEqual(fs.readFileSync(join(shared,name)),Buffer.from(bytes(name,'A\nb\nC\n')));
  }
});

test('中途文件写入失败，内层回滚完成后外层即使捕获异常也没有部分撤销',t=>{
  const {store,start,finish,personal,a}=fixture(t),dir=personal(a);
  for(const name of ['one.txt','two.txt']) write(dir,name,'旧版');
  const job=start();
  for(const name of ['one.txt','two.txt']) write(dir,name,'新版');
  finish(job);
  let count=0;
  const copy=fs.copyFileSync;
  const mock=t.mock.method(fs,'copyFileSync',(...args)=>{
    if(++count===2) throw Object.assign(new Error('busy'),{code:'EBUSY'});
    return copy(...args);
  });
  syncBuiltinESMExports();
  try {
    store.tx(()=>assert.throws(()=>store.undoWork([job.run]),{code:'undo-unavailable'}));
  } finally { mock.mock.restore();syncBuiltinESMExports(); }
  assert.equal(count,2);
  assert.deepEqual(fs.readdirSync(dir).sort(),['one.txt','two.txt']);
  for(const name of ['one.txt','two.txt']) assert.equal(read(dir,name),'新版');
});

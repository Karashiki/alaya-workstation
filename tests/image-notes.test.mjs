import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createImageNotes } from '../image-notes.mjs';
import { createStore } from '../store.mjs';

function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-image-notes-')));
  const store=createStore(root);
  t.after(()=>{
    store.close();
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,force:true});
  });
  const invalid=(message,status=400)=>Object.assign(new Error(message),{status});
  const row=(table,id)=>{
    const result=store.get(table,id);
    if (!result) throw invalid('记录不存在',404);
    return result;
  };
  const api=createImageNotes({store,row,invalid});
  const projectId=store.createProject('画册').id, another=store.createProject('海报').id;
  const run=store.add('runs',{projectId,workerId:'illustrator'});
  const image=(name,fields={})=>store.add('artifacts',{name,kind:'image',hash:'a'.repeat(64),
    projectId,workerId:run.workerId,runId:run.id,change:'created',...fields});
  const notes=()=>store.rows('imageNotes').filter(note=>note.projectId===projectId);
  const edit=(targets,fields)=>api.action({action:'image.annotate',projectId,targets,...fields});
  return {store,api,projectId,another,run,image,notes,edit};
}
const target=a=>({artifactId:a.id});

test('live paths and snapshots share one record per project and content, never per filename',async t=>{
  const {store,projectId,another,api,image,notes,edit}=fixture(t);
  const file=join(store.sharedWorkspace(projectId),'cover.png');
  async function live(content) {
    writeFileSync(file,content);
    const [{path,hash}]=await store.workspaceImages(projectId,{allHashes:true});
    return {path,hash};
  }
  const first=await live('edition one');
  const copy=image('archive.png',{hash:first.hash});
  assert.deepEqual(edit([first,target(copy),first],{purpose:'final',tags:['  Cover  ','cover','2026']}),
    {count:1});
  const other=image('cover.png',{projectId:another,hash:first.hash});
  edit([target(other)],{projectId:another,description:'外部项目'});
  assert.equal(notes().length,1);
  assert.deepEqual(notes()[0].tags,['Cover','2026']);
  assert.deepEqual(api.vocabulary(another),[]);
  const second=await live('different bytes');
  assert.throws(()=>edit([first],{tags:[]}),{status:409});
  assert.throws(()=>edit([{...second,hash:first.hash}],{tags:[]}),{status:409});
  edit([second],{description:'新版'});
  assert.equal(notes().length,2);
  assert.equal(notes()[1].purpose,undefined);
  assert.equal(notes()[0].purpose,'final');
  assert.equal(notes()[0].description,undefined);
});

test('employee notes accept exact current image paths only and ignore untrusted metadata',t=>{
  const {api,run,projectId,another,image,notes}=fixture(t);
  const a=image('one/page.png'), b=image('two/page.png',{hash:'b'.repeat(64),change:'modified'});
  const extras=[image('old.png',{runId:'old'}),image('foreign.png',{projectId:another}),
    image('restored.png',{change:'restored'}),image('ignored.md',{kind:'text'}),
    image('deleted.png',{deleted:true}),image('wrong.png',{workerId:'other'})];
  const images=[a,b,...extras];
  api.record(run,images,[null,{},'invalid',{purpose:'draft'},...extras.map(x=>({path:x.name,purpose:'other'})),
    {path:'page.png',tags:['unqualified']},{path:'./one/page.png',purpose:'other'},
    {path:a.name,tags:['']},{path:b.name,purpose:'bad'},{path:b.name,description:'x'.repeat(501)}]);
  assert.deepEqual(notes(),[]);
  api.record(run,images,[
    {path:a.name,purpose:'draft',description:' 前言 ',tags:['Ink'],runId:'old',workerId:'bad',
      artifactId:b.id,hash:b.hash,projectId:another,manual:{tags:true}},
    {path:b.name,purpose:'preview',tags:['ink','proof']}]);
  const [first,second]=notes();
  assert.deepEqual([first.hash,first.projectId,first.artifactId,first.workerId,first.runId,first.manual],
    [a.hash,projectId,a.id,run.workerId,run.id,undefined]);
  assert.equal(first.description,'前言');
  assert.deepEqual(second.tags,['Ink','proof']);
  assert.equal(second.purpose,'preview');
  assert.equal(second.artifactId,b.id);
  api.record(run,[a,...extras],[{path:'',description:'invalid'},{description:'单张可省略路径'}]);
  assert.equal(notes()[0].description,'单张可省略路径');
});

test('manual locks are per field, including explicit clears, and preserve provenance',t=>{
  const {api,run,image,notes,edit}=fixture(t);
  const original=image('page.png');
  api.record(run,[original],[{purpose:'draft',tags:['pencil'],description:'初稿'}]);
  edit([target(original)],{purpose:'final',tags:[]});
  const next={...run,id:'replacement',workerId:'artist'};
  const copy=image('renamed.png',{runId:next.id,workerId:next.workerId});
  api.record(next,[copy],[{purpose:'other',tags:['ink'],description:'新说明'}]);
  const [note]=notes();
  assert.equal(note.purpose,'final');
  assert.deepEqual(note.tags,[]);
  assert.equal(note.description,'新说明');
  assert.deepEqual(note.manual,{tags:true,purpose:true});
  assert.equal(note.runId,next.id);
  assert.equal(note.artifactId,copy.id);
  edit([target(original)],{description:'  '});
  const locked=notes()[0];
  assert.equal(locked.description,'');
  assert.equal(locked.manual.description,true);
  assert.equal(locked.workerId,next.workerId);
  api.record(run,[original],[{purpose:'draft',description:'员工不能覆盖',tags:['new']}]);
  assert.deepEqual(notes(),[locked]);
});

test('add, remove, case correction and merging use the current project vocabulary only',t=>{
  const {store,api,run,projectId,another,image,notes,edit}=fixture(t);
  const a=image('A.png'), b=image('B.png',{hash:'b'.repeat(64)});
  const other=image('C.png',{projectId:another});
  store.add('policies',{projectId,status:'approved',imageTags:['not a used tag']});
  edit([target(other)],{projectId:another,tags:['INK']});
  api.record(run,[a],[{tags:['Ink','线稿'],purpose:'other'}]);
  edit([target(b)],{tags:['ink','封面']});
  edit([target(b)],{tagMode:'add',tags:['封面','Pencil']});
  assert.deepEqual(api.vocabulary(projectId),['Ink','线稿','封面','Pencil']);
  edit([target(b)],{tagMode:'remove',tags:['PENCIL']});
  const rename=(from,to)=>api.action({action:'image.renameTag',projectId,from,to});
  assert.deepEqual(rename('ink','INK'),{count:2});
  assert.deepEqual(rename('Ink','线稿'),{count:2});
  assert.deepEqual(rename('ink','无'),{count:0});
  assert.deepEqual(notes().map(n=>n.tags),[['线稿'],['线稿','封面']]);
  assert.deepEqual(notes()[0].manual,{tags:true});
  assert.deepEqual(api.vocabulary(projectId),['线稿','封面']);
  assert.deepEqual(api.vocabulary(another),['INK']);
});

test('invalid targets, malformed fields, and late tag overflow leave the entire batch unchanged',t=>{
  const {api,another,image,notes,edit}=fixture(t);
  assert.equal(api.action({action:'project.create'}),undefined);
  const a=target(image('A.png')), b=target(image('B.png',{hash:'b'.repeat(64)}));
  for (const bad of [null,{},target(image('foreign.png',{projectId:another})),
    target(image('readme.md',{kind:'text'})),target(image('deleted.png',{deleted:true})),
    target(image('broken.png',{hash:''})),{artifactId:'gone'},{...a,hash:'a'.repeat(64)},
    {path:'../secret.png',hash:'a'.repeat(64)},{hash:'a'.repeat(64)}]) {
    assert.throws(()=>edit([a,bad],{purpose:'other'}));
  }
  const tags=Array.from({length:16},(_,i)=>'标签'+i);
  for (const fields of [{},{purpose:'invalid'},{tagMode:'bad',tags:[]},{tagMode:'remove'},
    {tags:'tag'},{tags:[1]},{tags:[' ']},{tags:['A、B']},{tags:['x'.repeat(25)]},{tags:[...tags,'超长']},
    {description:false},{description:'字'.repeat(501)}]) assert.throws(()=>edit([a],fields),{status:400});
  assert.throws(()=>edit([],{tags:[]}),{status:400});
  assert.throws(()=>edit(Array(201).fill(a),{purpose:'other'}),{status:400});
  assert.deepEqual(notes(),[]);
  edit([b],{tags,description:'字'.repeat(500)});
  const before=notes();
  assert.throws(()=>edit([a,b],{tags:['新增'],tagMode:'add'}),{status:400});
  assert.deepEqual(notes(),before);
});

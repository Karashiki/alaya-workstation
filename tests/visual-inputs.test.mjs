import assert from 'node:assert/strict';
import test from 'node:test';
import { visualInputs } from '../visual-inputs.mjs';

const hash='ac'.repeat(32);
const record=(id,fields={})=>Object.freeze({
  id,name:'proof/战斗 1280.png',kind:'image',hash,size:1234,runId:'author-run',...fields
});

test('visual handoff keeps every authorized path and submission when sharing identical images',()=>{
  const records=Object.freeze([
    record('build',{name:'v1.zip',kind:'file'}),
    record('first'),
    record('new',{hash:'b'.repeat(64),runId:'fix-run'}),
    record('old-copy',{name:'副本/旧版.PNG',hash:hash.toUpperCase(),runId:'fix-run'}),
    record('old-notes',{name:'启动说明.md',kind:'text'})
  ]);
  const {text,imageIndexes}=visualInputs(records);
  assert.deepEqual(imageIndexes,[1,2]);
  assert.match(text,/同批.*不能证明.*包内/);
  assert.deepEqual(text.split('\n').slice(1),[
    '[批1] .inputs/build/v1.zip',
    '[批1 附图1] .inputs/first/proof/战斗 1280.png',
    '[批2 附图2] .inputs/new/proof/战斗 1280.png',
    '[批2 附图1] .inputs/old-copy/副本/旧版.PNG',
    '[批1] .inputs/old-notes/启动说明.md'
  ]);
  assert.doesNotMatch(text,/inputIds|author-run|fix-run|Workspace/);
});

test('only supported image records are attached, including mixed-case extensions',()=>{
  const names=['x.png','x.jpg','x.JpEg','x.WEBP','x.gif','x.avif','x.bmp','x.jpg.txt','y.png'];
  const records=names.map((name,i)=>record('v'+i,{name,kind:i===8?'text':'image',hash:undefined}));
  const {text,imageIndexes}=visualInputs(records);
  assert.deepEqual(imageIndexes,[0,1,2,3]);
  for(const {id,name} of records) assert.ok(text.includes('.inputs/'+id+'/'+name));
});

test('missing, malformed or conflicting digest metadata cannot merge evidence',()=>{
  const records=[undefined,undefined,null,'','0'.repeat(63),'0'.repeat(63),'x'.repeat(64),'x'.repeat(64),hash,hash]
    .map((digest,i)=>record('v'+i,{hash:digest,size:i===9?4321:1234,runId:null}));
  const {text,imageIndexes}=visualInputs(records);
  assert.deepEqual(imageIndexes,records.map((_,i)=>i));
  assert.match(text,/\[批次未知 附图10\] .inputs\/v9\//);
});

test('skill references are passive and literal full-width currency signs can be restored',()=>{
  const records=[
    record('a',{name:'图案/$imagegen-小图.png'}),
    record('b',{name:'＄price/$my-tool.txt',kind:'text'})
  ];
  const {text,imageIndexes}=visualInputs(records);
  assert.deepEqual(imageIndexes,[0]);
  assert.doesNotMatch(text,/\$[A-Za-z_]/);
  assert.match(text,/还原/);
  assert.ok(text.includes('.inputs/a/图案/＄imagegen-小图.png'));
  const restored=text.split('\n').slice(-2).map(line=>line.split('] ')[1].replaceAll('＄','$').replaceAll('\\uFF04','＄'));
  assert.deepEqual(restored,records.map(r=>'.inputs/'+r.id+'/'+r.name));
});

test('evidence mapping never leaks between turns or invents files for an empty handoff',()=>{
  visualInputs([record('earlier')]);
  const {text,imageIndexes}=visualInputs([record('current')]);
  assert.deepEqual(imageIndexes,[0]);
  assert.doesNotMatch(text,/earlier/);
  assert.deepEqual(visualInputs([]),{text:'',imageIndexes:[]});
});

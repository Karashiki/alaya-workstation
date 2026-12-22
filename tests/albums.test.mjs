import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const browser = {};
runInNewContext(readFileSync(new URL('../public/albums.js',import.meta.url),'utf8'),browser);
const { projectAlbums } = browser;
const snapshot = (name,fields={}) => ({kind:'image',name,...fields});
const names = album => Array.from(album.items,item=>item.name);

test('all four albums are available even for an empty project',()=>{
  const albums=projectAlbums([],[],[]);
  assert.deepEqual(Array.from(albums,a=>[a.id,a.title,a.items.length]),[
    ['final','正式素材',0],['draft','创作稿',0],['preview','预览与测试',0],['other','待整理',0]
  ]);
});

test('explicit purpose wins over old directories, delivery sources and default guesses across projects',()=>{
  const images=[{path:'Tests/hero.png',hash:'1'},{path:'Assets/page.png',hash:'2'},{path:'稿件/logo.png',hash:'3'}];
  const history=[snapshot('approved.png',{hash:'4',adopted:true}),snapshot('cover.png',{hash:'5',runId:'art'})];
  const notes=[{hash:'1',purpose:'final'},{hash:'2',purpose:'preview'},{hash:'3',purpose:'other'},{hash:'5',purpose:'final'}];
  const albums=projectAlbums(images,history,[{kind:'art',id:'art'}],notes);
  assert.deepEqual(Array.from(albums,a=>Array.from(a.items,x=>x.hash)),[['1','4','5'],[],['2'],['3']]);
  assert.equal(projectAlbums(images,history,[])[2].items[0],images[0]);
});

test('keep every workspace path and hide only snapshots matching its content',()=>{
  const first=Object.freeze({path:'Assets/badge.png',hash:'abc',modifiedAt:'2026-01-01'});
  const copy=Object.freeze({path:'Assets/UI/badge.png',hash:'abc',modifiedAt:'2026-01-03'});
  const newFile=Object.freeze({path:'logo.png',size:50,hash:null,modifiedAt:'2026-01-02'});
  const version=snapshot('Assets/badge.png',{hash:'def',shared:true});
  const sameSize=snapshot('logo.png',{size:50,hash:'xyz'});
  const [workspace,draft,preview,other]=projectAlbums(Object.freeze([first,copy,newFile]),Object.freeze([
    snapshot('original.png',{hash:'abc'}),snapshot('Preview/export.png',{hash:'abc'}),
    version,sameSize,snapshot('deleted.png',{deleted:true}),snapshot('text.md',{kind:'text'})
  ]),[]);
  assert.deepEqual(Array.from(workspace.items),[copy,newFile,first]);
  assert.equal(workspace.items[0],copy);
  assert.equal(draft.items.length+preview.items.length,0);
  assert.deepEqual(Array.from(other.items),[version,sameSize]);
});

test('route working drafts and screenshots by purpose without losing live files or their engine copies',()=>{
  const files=['Assets/UI/Button_Preview.png','Source/icons.png','Tests/badge.png','草图/人物.png',
    'art-5a2bf3c5-2f32-4a43-8f65-5656f0c29a26.png','截图/关卡.png'].map((path,i)=>({path,hash:String(i)}));
  const [workspace,draft,preview,other]=projectAlbums(files,[snapshot('copy.png',{hash:'3'})],[]);
  assert.deepEqual(Array.from(workspace.items),[files[0],files[1]]);
  assert.deepEqual(Array.from(draft.items),[files[3],files[4]]);
  assert.deepEqual(Array.from(preview.items),[files[2],files[5]]);
  assert.equal(other.items.length,0);
});

test('group snapshots by known content, keeping the newest record and older purpose clues',()=>{
  const latest=Object.freeze(snapshot('copy.png',{hash:'a',createdAt:'2026-02-01'}));
  const [,draft,preview,other]=projectAlbums([{path:'asset.png',hash:''}],[
    snapshot('page.png',{hash:'a',createdAt:'2026-01-01',runId:'paint'}),
    snapshot('version.png',{hash:'b',createdAt:'2026-01-15',runId:'paint'}),
    snapshot('Tests/copy.png',{hash:'a',createdAt:'2026-02-03',deleted:true}),latest,
    snapshot('old.png',{hash:null,createdAt:'2026-01-01'}),snapshot('new.png',{hash:'',createdAt:'2026-01-02'}),
    snapshot('unknown.png'),snapshot('blank.png',{hash:' '})
  ],[{id:'paint',kind:'art'}]);
  assert.equal(draft.items[0],latest);
  assert.deepEqual(names(draft),['copy.png','version.png']);
  assert.equal(preview.items.length,0);
  assert.deepEqual(names(other),['new.png','old.png','unknown.png','blank.png']);
});

test('explicit review images take precedence over draft folders and art runs',()=>{
  const files=['Drafts\\PREVIEW\\cover.png','Review-UI/Tests/header.jpg','v2-Review/HUD/b.png',
    'Source/Evidence/001.png','proof/start.png','banner_screenshot.png','封面预览.jpg','复审对照/1.png'];
  const [,draft,preview,other]=projectAlbums([],files.map(name=>snapshot(name,{runId:'p'})),[{id:'p',kind:'art'}]);
  assert.deepEqual(names(preview),files);
  assert.equal(draft.items.length+other.items.length,0);
});

test('recognize original artwork across project types without inferring a purpose from a review run alone',()=>{
  const originals=['展板设计稿.png','原稿/1.jpg','Source/zine.svg','storyboard-sketch.png','Drafts/poster.jpg',
    'generated/run/1-photo.png','art-5a2bf3c5-2f32-4a43-8f65-5656f0c29a26.png'];
  const unclear=['Contest/cover.png','Frames/a.jpg','reviewer.png','open-source/icon.png','历史漫画.png'];
  const [,draft,preview,other]=projectAlbums([],[
    ...originals.map(name=>snapshot(name)),snapshot('photo.jpg',{runId:'draw'}),
    ...unclear.map(name=>snapshot(name,{runId:'check'}))
  ],[{id:'draw',kind:'art'},{id:'check',kind:'room-review'}]);
  assert.deepEqual(names(draft),[...originals,'photo.jpg']);
  assert.equal(preview.items.length,0);
  assert.deepEqual(names(other),unclear);
});

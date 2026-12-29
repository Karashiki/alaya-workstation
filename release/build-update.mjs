// Windows only. Build from an explicit allowlist; never recurse into a live installation.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {constants,copyFileSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,relative} from 'node:path';
import assert from 'node:assert/strict';
import {VERSION} from '../version.mjs';
import {archiveName,releaseVersion} from '../update-source.mjs';

const here=import.meta.dirname,root=dirname(here);
const release=VERSION,fresh=process.argv.includes('--fresh');
assert.ok(releaseVersion(release),'发布版本应为 x.y.z，可带预发布标识');
const archive=archiveName(release,fresh);
const name=fresh?'Alaya':archive.slice(0,-4);
const modules=('agents agy-acp antigravity codex-child-usage codex-history codex-runtime comic computer-use deepseek desks execution-monitor explorations folders gemini-tools gemini-usage host-catalog host-lookup image-delivery image-notes knowledge lifecycle meeting-sessions meeting-transfer meeting-usage models project-sync project-tools versions prompt-text providers provider-api provider-cli review-block room-context room run-timing secrets server store studio task-tree topics sync-git sync-snapshot unity-editor unity-stage unity-tool usage-report visual-inputs worker-policy zip').split(' ').map(s=>s+'.mjs');
const assets=('albums.js app.js project-tools.js task-tree.js topics.js topics.css attachments.js brand.svg conversations.css conversations.js image-tags.css image-tags.js index.html library.css library.js people.css people.js room-lists.css room-lists.js room-thread.css room-thread.js style.css sync.css sync.js usage.css usage.js').split(' ').map(s=>'public/'+s);
const allowed=[...modules,'topic-outcomes.mjs','topic-work.mjs','work-match.mjs','work-undo.mjs','undo-history.mjs','version.mjs','update-key.mjs','update-source.mjs','updates.mjs','update-worker.mjs','git-update.mjs',
  'package.json','start.cmd','stop.bat',...assets,'public/updates.js','public/updates.css','public/alaya.ico','public/alaya.png'];
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const json=data=>JSON.stringify(data,null,2)+'\r\n';
const lines=text=>text.replace(/\r?\n/g,'\r\n');
const read=file=>{
  const info=lstatSync(file);
  assert.ok(info.isFile() && info.nlink===1 && !relative(file,realpathSync.native(file)),file);
  return readFileSync(file);
};
const tmp=realpathSync.native(mkdtempSync(join(tmpdir(),'alaya-build-')));
try {
  const bundle=join(tmp,name),payload=fresh?bundle:join(bundle,'program');
  mkdirSync(join(payload,'public'),{recursive:true});
  const files={};
  for(const key of allowed) {
    let data=read(join(root,key));
    if(key==='package.json') {
      const {name,version,private:isPrivate,type,engines,scripts}=JSON.parse(data);
      assert.equal(name,'alaya','package.json 名称与 Alaya 发行包不匹配');
      assert.equal(version,release);
      data=Buffer.from(json({name,version,private:isPrivate,type,engines,scripts:{start:scripts.start}}));
    }
    writeFileSync(join(payload,key),data,{flag:'wx'});
    files[key]=hash(data);
  }
  const baseline=Buffer.from('export default '+json({version:release,files}));
  writeFileSync(join(payload,'build-state.mjs'),baseline,{flag:'wx'});
  files['build-state.mjs']=hash(baseline);
  allowed.push('build-state.mjs');
  if(!fresh) {
    const manifest=json({release,files});
    const script=read(join(here,'update.mjs')).toString();
    assert.equal(script.split('__MANIFEST_SHA256__').length,2);
    writeFileSync(join(bundle,'manifest.json'),manifest);
    writeFileSync(join(bundle,'update.mjs'),script.replace('__MANIFEST_SHA256__',hash(manifest)));
    writeFileSync(join(bundle,'update.cmd'),lines(read(join(here,'update.cmd')).toString()));
  }
  const instructions=join(here,fresh?'新机使用说明.txt':'使用说明.txt');
  writeFileSync(join(bundle,'README.txt'),'\uFEFF'+lines(read(instructions).toString().replaceAll('__VERSION__',release)));
  // Windows TEMP may use the account's short (8.3) path.
  const dist=process.argv.includes('--preview')?mkdtempSync(join(realpathSync.native(tmpdir()),'alaya-preview-')):join(root,'dist');
  mkdirSync(dist,{recursive:true});
  assert.ok(!relative(dist,realpathSync.native(dist)));
  const zip=join(tmp,archive);
  // Explicit UTF-8 for filenames, with an independent readback from the ZIP.
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',[
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "[System.IO.Compression.ZipFile]::CreateFromDirectory($env:SW_BUNDLE,$env:SW_ZIP,[System.IO.Compression.CompressionLevel]::Optimal,$true,[System.Text.Encoding]::UTF8)"
  ].join(';')],{env:{...process.env,SW_BUNDLE:bundle,SW_ZIP:zip},windowsHide:true});
  const entries=execFileSync('tar.exe',['-tf',zip],{encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/).filter(k=>!k.endsWith('/'));
  const expected=fresh?['README.txt',...allowed]:
    ['update.mjs','update.cmd','manifest.json','README.txt',...allowed.map(f=>'program/'+f)];
  assert.deepEqual(entries.sort(),expected.map(f=>name+'/'+f).sort());
  const check=join(tmp,'unpacked');
  mkdirSync(check);
  execFileSync('tar.exe',['-xf',zip,'-C',check],{windowsHide:true});
  for(const key of expected) assert.ok(read(join(check,name,key)).equals(read(join(bundle,key))),key);
  const target=join(dist,archive);
  copyFileSync(zip,target,constants.COPYFILE_EXCL);
  const data=read(target);
  console.log(JSON.stringify({target,files:entries.length,bytes:data.length,sha256:hash(data)}));
} finally {
  assert.equal(realpathSync.native(tmp),tmp);
  rmSync(tmp,{recursive:true,maxRetries:3});
}

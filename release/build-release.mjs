// Windows release build. A private key is never written to dist or passed in
// command line arguments. The updater verifies the same domain and file name.
import {createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {copyFileSync,existsSync,readFileSync,writeFileSync,constants,mkdirSync,realpathSync,rmdirSync,unlinkSync} from 'node:fs';
import {basename,dirname,join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {revealSecret} from '../secrets.mjs';
import {VERSION} from '../version.mjs';
import {PUBLISHER_KEY} from '../update-key.mjs';
import {archiveName,signingMessage,verifyAsset,sha256,signer} from '../update-source.mjs';

const root=dirname(import.meta.dirname),dist=join(root,'dist');
const keyfile=join(root,'.studio-publisher','signing.dpapi');
if(!existsSync(keyfile)) throw Error('请在原始 Windows 发布机和账号下签名。可用 node release/build-update.mjs --preview 进行未签名的本机测试。');
const key=createPrivateKey(revealSecret(readFileSync(keyfile,'utf8')));
if(createPublicKey(key).export({type:'spki',format:'pem'})!==PUBLISHER_KEY) throw Error('本地签名密钥与发布公钥不匹配');
mkdirSync(dist,{recursive:true});
if(relative(dist,realpathSync.native(dist))) throw Error('发布目录包含链接，请核对 dist 路径');
const output=[];
for(const fresh of [false,true]) {
  const name=archiveName(VERSION,fresh);
  if([name,name+'.sig'].some(n=>existsSync(join(dist,n)))) throw Error('已有同版本产物，请先核对版本号。不会覆盖 '+name);
}
for(const fresh of [false,true]) {
  const file=archiveName(VERSION,fresh);
  const task=execFileSync(process.execPath,[join(import.meta.dirname,'build-update.mjs'),'--preview',...(fresh?['--fresh']:[])],
    {encoding:'utf8',windowsHide:true,cwd:root});
  const {target}=JSON.parse(task);
  if(relative(realpathSync.native(tmpdir()),dirname(dirname(target))) || relative(target,realpathSync.native(target)) ||
    !/^alaya-preview-[a-z0-9_-]{6}$/i.test(basename(dirname(target))) || basename(target)!==file)
    throw Error('临时构建路径异常，已停止签名');
  const bytes=readFileSync(target);
  const signature=sign(null,signingMessage(file,bytes),key).toString('base64')+'\n';
  verifyAsset(file,bytes,signature);
  output.push({target,file,signature});
}
for(const {target,file,signature} of output) {
  const dest=join(dist,file);
  copyFileSync(target,dest,constants.COPYFILE_EXCL);
  writeFileSync(dest+'.sig',signature,{flag:'wx'});
  const bytes=readFileSync(dest);
  verifyAsset(file,bytes,readFileSync(dest+'.sig'));
  unlinkSync(target);
  rmdirSync(dirname(target));
  console.log(file,'SHA-256',sha256(bytes),'发布签名',signer);
}

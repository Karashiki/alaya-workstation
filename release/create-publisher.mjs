// One-time bootstrap on the original Windows release workstation. Never
// generate a new signing identity on every build or in a deployment ZIP.
import {generateKeyPairSync} from 'node:crypto';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {protectSecret,revealSecret} from '../secrets.mjs';

if(process.platform!=='win32') throw Error('仅在 Windows 发布机初始化签名');
const root=dirname(import.meta.dirname),home=join(root,'.studio-publisher');
const pub=join(root,'update-key.mjs'),secret=join(home,'signing.dpapi');
if(existsSync(pub)||existsSync(secret)) throw Error('已有签名身份。不能覆盖现有公钥或私钥。');
const pair=generateKeyPairSync('ed25519');
const pem=pair.privateKey.export({type:'pkcs8',format:'pem'});
const encrypted=protectSecret(pem);
if(!encrypted.startsWith('dpapi:') || revealSecret(encrypted)!==pem) throw Error('发布机密钥保护校验失败');
mkdirSync(home,{recursive:true,mode:0o700});
writeFileSync(secret,encrypted,{flag:'wx',flush:true,mode:0o600});
writeFileSync(pub,'// Pinned publisher public key. Keep this stable across releases.\nexport const PUBLISHER_KEY='+
  JSON.stringify(pair.publicKey.export({type:'spki',format:'pem'}))+';\n',{flag:'wx'});
console.log('已在本机初始化发布签名。私钥受当前 Windows 帐号保护，不进入 Git 或发布包。');

// Publishing is a separate, explicit maintainer command. Neither saving the
// update source nor building an installer can push code or create a release.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {VERSION} from '../version.mjs';
import {repositoryName} from '../sync-git.mjs';
import {openSource,archiveName,verifyAsset} from '../update-source.mjs';
const root=dirname(import.meta.dirname);
const args=process.argv.slice(2);
if(args.length!==2 || args[1]!=='--confirm') throw Error('请指定程序仓库并确认发布。用法 npm run release:publish -- owner/repo --confirm');
const repo=repositoryName(args[0]);
const tag='v'+VERSION;
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true,
  env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'}}).trim();
if(git('status','--porcelain')) throw Error('存在未提交的程序改动，请先完成发布提交');
const head=git('rev-parse','HEAD');
if(git('rev-parse',tag+'^{commit}')!==head) throw Error('当前提交与版本标签不一致');
const remote='https://github.com/'+repo+'.git';
if(git('ls-remote','--get-url',remote)!==remote) throw Error('Git 地址被重写，请核对发布源');
const github=await openSource(repo,root,{auth:'publish'});
const ref=git('ls-remote',remote,'refs/tags/'+tag).split(/\s/)[0];
if(ref!==git('rev-parse',tag)) throw Error('远端与本地版本标签不一致，请先推送正确的标签');
const assets=[];
for(const fresh of [false,true]) {
  const name=archiveName(VERSION,fresh);
  const bytes=readFileSync(join(root,'dist',name)),sig=readFileSync(join(root,'dist',name+'.sig'));
  verifyAsset(name,bytes,sig);
  assets.push([name,bytes],[name+'.sig',sig]);
}
const notes=readFileSync(join(root,'CHANGELOG.md'),'utf8').split(/^## /m).slice(1)
  .find(chunk=>chunk.split(/\s/)[0]===VERSION)?.split('\n').slice(1).join('\n').trim();
if(!notes) throw Error('请在 CHANGELOG.md 补充本版发行说明');
await github.publish(VERSION,notes,assets);
console.log('已发布 '+repo+' '+tag);

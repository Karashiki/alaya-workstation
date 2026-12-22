import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../server.mjs';

const pro='deepseek-v4-pro', flash='deepseek-flash';
const worker={engine:'deepseek',name:'写作',role:'撰写文案'};
const publicOnly=value=>assert.doesNotMatch(JSON.stringify(value),/sk-fixture-|dpapi:v1:|local-base64:v1:|"(apiKey|secret)":/);

async function listen(server) {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+server.address().port;
}

async function fixture(t,{environmentKey=false}={}) {
  const dataDir=await mkdtemp(join(tmpdir(),'alaya-deepseek-'));
  const requests=[];
  const upstream=httpServer(async(req,res)=>{
    const parts=[];
    for await (const chunk of req) parts.push(chunk);
    const body=parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null;
    const authorization=req.headers.authorization;
    requests.push({method:req.method,url:req.url,authorization,body});
    res.setHeader('Content-Type','application/json');
    if(authorization==='Bearer sk-fixture-invalid') {
      res.statusCode=401;
      return res.end(JSON.stringify({error:authorization}));
    }
    if(req.url==='/redirect/models') {
      res.writeHead(302,{Location:'/unexpected/models'});
      return res.end();
    }
    if(req.url.endsWith('/models')) {
      const data=authorization==='Bearer sk-fixture-limited' ? [{id:flash}] : [{id:flash},{id:pro}];
      return res.end(JSON.stringify({data}));
    }
    if(req.url.endsWith('/chat/completions')) {
      res.setHeader('Content-Type','text/event-stream');
      const event={choices:[{delta:{content:'已完成测试稿'},finish_reason:'stop'}]};
      return res.end('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n');
    }
    res.writeHead(404).end();
  });
  const origin=await listen(upstream);
  const defaults=origin+'/default', custom=origin+'/gateway/v1';
  // Keep both the client and the real driver on loopback even if a URL regresses.
  const nativeFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,options)=>{
    assert.equal(new URL(url).hostname,'127.0.0.1');
    return nativeFetch(url,options);
  });
  process.env.DEEPSEEK_BASE_URL=defaults;
  process.env.DEEPSEEK_MODEL=flash;
  process.env.DEEPSEEK_API_KEY=environmentKey ? 'sk-fixture-default' : '';
  process.env.CODEX_HOME=dataDir;
  process.env.CODEX_BIN=join(dataDir,'no-codex');
  let app,base;
  async function restart() {
    if(app) await app.close();
    app=createServer({dataDir,availability:()=>({deepseek:environmentKey})});
    base=await listen(app.server);
  }
  t.after(async()=>{
    await app?.close();
    await new Promise(resolve=>upstream.close(resolve));
    await rm(dataDir,{recursive:true,force:true});
  });
  await restart();
  async function request(path,options,status=200) {
    const response=await fetch(base+path,options);
    const result=await response.json();
    publicOnly(result);
    publicOnly(app.store.rows('requests'));
    assert.equal(response.status,status,JSON.stringify(result));
    return result;
  }
  const act=(action,fields={},status)=>request('/api/action',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action,requestId:randomUUID(),...fields})
  },status);
  const state=()=>request('/api/state');
  return {act,state,restart,origin,custom,defaults,requests,rows:table=>app.store.rows(table)};
}

test('连接测试只读取可用模型，不保存草稿或上游错误，也不跟随重定向',async t=>{
  const {act,state,requests,origin,custom,rows}=await fixture(t);
  const before=await state();
  const testKey=(apiKey,status=200,baseUrl=custom)=>act('deepseek.test',{model:pro,deepseek:{baseUrl,apiKey}},status);
  assert.deepEqual(await testKey('sk-fixture-draft'),{ok:true,model:pro});
  assert.deepEqual(requests,[{method:'GET',url:'/gateway/v1/models',authorization:'Bearer sk-fixture-draft',body:null}]);
  assert.match((await testKey('sk-fixture-invalid',400)).error,/401/);
  assert.match((await testKey('sk-fixture-limited',400)).error,/模型/);
  assert.match((await testKey('sk-fixture-draft',400,origin+'/redirect')).error,/无法连接/);
  assert.match((await act('deepseek.test',{},400)).error,/API Key/);
  assert.equal(requests.length,4);
  assert.deepEqual(await state(),before);
  assert.deepEqual(rows('requests'),[]);
  assert.deepEqual(rows('deepseek'),[]);
});

test('无效地址、密钥或数值参数不能发起请求，也不会留下未完成的员工记录',async t=>{
  const {act,state,requests,custom,rows}=await fixture(t);
  const {id:projectId}=await act('project.create',{name:'参数校验',pm:worker});
  const before=await state();
  for(const fields of [
    {baseUrl:'http://example.invalid/v1'},{baseUrl:custom+'?api_key=sk-fixture-writer'},
    {timeoutSeconds:0},{timeoutSeconds:1.2},{maxTokens:-1},{maxTokens:'十'},
    {apiKey:'sk-fixture-invalid key'},{clearKey:true}
  ]) {
    const deepseek={baseUrl:custom,apiKey:'sk-fixture-writer',...fields};
    await act('deepseek.test',{deepseek},400);
    await act('worker.create',{...worker,projectId,deepseek},400);
  }
  assert.deepEqual(requests,[]);
  assert.deepEqual(await state(),before);
  assert.deepEqual(rows('deepseek'),[]);
  assert.equal(rows('requests').length,1);
});

test('员工连接重启后仍独立可用，试填密钥不覆盖已保存的密钥，聊天使用保存的参数',async t=>{
  const {act,state,restart,custom,requests,rows}=await fixture(t);
  const deepseek={baseUrl:custom+'/chat/completions/',apiKey:'sk-fixture-writer',timeoutSeconds:30,maxTokens:400};
  const {id:projectId,pmId:workerId}=await act('project.create',{name:'接口测试',pm:{...worker,model:pro,reasoningEffort:'high',deepseek}});
  await act('worker.create',{...worker,projectId,name:'审阅'});
  await act('worker.configure',{workerId,deepseek:{apiKey:'',maxTokens:800}});
  assert.doesNotMatch(JSON.stringify(rows('deepseek')),/sk-fixture-/);
  await restart();
  const {workers}=await state();
  assert.deepEqual(workers[0].deepseek,{baseUrl:custom,timeoutSeconds:30,maxTokens:800,configured:true,hasKey:true});
  assert.equal(workers[1].deepseek.configured,false);
  await act('deepseek.test',{workerId,deepseek:{apiKey:'sk-fixture-draft'}});
  assert.equal(requests.at(-1).authorization,'Bearer sk-fixture-draft');
  assert.deepEqual(await act('deepseek.test',{workerId}),{ok:true,model:pro});
  assert.equal(requests.at(-1).authorization,'Bearer sk-fixture-writer');
  const run=await act('chat.send',{workerId,mode:'chat',text:'给我一份测试稿'});
  for(let i=0;i<250 && !rows('runs').some(r=>r.id===run.id && r.status==='completed');i++) await delay(20);
  const result=await state();
  assert.equal(result.runs[0].status,'completed',result.runs[0].error);
  assert.equal(result.messages.at(-1).content,'已完成测试稿');
  const {method,url,authorization,body}=requests.at(-1);
  assert.equal(method,'POST');
  assert.equal(url,'/gateway/v1/chat/completions');
  assert.equal(authorization,'Bearer sk-fixture-writer');
  assert.equal(body.model,pro);
  assert.equal(body.reasoning_effort,'high');
  assert.equal(body.max_tokens,800);
  assert.equal(body.stream,true);
  assert.match(body.messages[0].content,/给我一份测试稿/);
  publicOnly(body);
});

test('更换地址不会转发原密钥，清除员工密钥后仅默认地址可回退到环境密钥',async t=>{
  const {act,state,custom,defaults,origin,requests}=await fixture(t,{environmentKey:true});
  const {id:projectId}=await act('project.create',{name:'密钥测试',pm:worker});
  const workerId=(await state()).projects[0].pmId;
  const baseUrl=origin+'/different';
  await act('deepseek.test',{workerId,deepseek:{baseUrl}},400);
  await act('worker.configure',{workerId,deepseek:{baseUrl:custom,apiKey:'sk-fixture-editor'}});
  await act('deepseek.test',{workerId,deepseek:{baseUrl}},400);
  await act('worker.configure',{workerId,deepseek:{baseUrl}},400);
  await act('worker.configure',{workerId,deepseek:{clearKey:true}});
  const cleared=(await state()).workers[0].deepseek;
  assert.equal(cleared.hasKey,false);
  assert.equal(cleared.configured,false);
  await act('deepseek.test',{workerId},400);
  assert.deepEqual(requests,[]);
  await act('worker.configure',{workerId,deepseek:{baseUrl:defaults}});
  const fallback=(await state()).workers[0].deepseek;
  assert.equal(fallback.hasKey,false);
  assert.equal(fallback.configured,true);
  assert.deepEqual(await act('deepseek.test',{workerId}),{ok:true,model:flash});
  assert.deepEqual(requests,[{method:'GET',url:'/default/models',authorization:'Bearer sk-fixture-default',body:null}]);
});

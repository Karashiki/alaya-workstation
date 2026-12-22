import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { deepSeekConnections, testProvider } from '../deepseek.mjs';
import { runProviderApi } from '../provider-api.mjs';
import { getEngine } from '../providers.mjs';
import { createServer } from '../server.mjs';

const config = {baseUrl:'http://127.0.0.1:11434/v1',timeoutSeconds:5,maxTokens:300,apiKey:'sk-fixture'};
const prompt = '请给出文字回复';
const chatReply = {choices:[{message:{content:'完成'},finish_reason:'stop'}]};
const execute = (engine, options={}) => runProviderApi({engine,prompt,deepseekConfig:config,...options});

function connections() {
  const rows = new Map();
  const records = deepSeekConnections({
    get:(_,id)=>rows.get(id),
    add:(_,row)=>rows.set(row.id,row),
    patch:(_,id,fields)=>Object.assign(rows.get(id),fields)
  });
  return {rows,...records};
}

test('API 凭证只跟随当前员工、供应商和地址，兼容 0.2.1 的私密记录',t=>{
  const {rows,save,resolve,describe} = connections();
  const old = process.env.OPENAI_API_KEY;
  t.after(()=>{ if (old == null) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = old; });
  process.env.OPENAI_API_KEY = 'sk-fixture-env';
  save('a',config);
  delete rows.get('a').engine;
  assert.equal(resolve('a').apiKey,config.apiKey);
  assert.equal(resolve('a',{},'openai-api').apiKey,'sk-fixture-env');
  assert.equal(resolve('a',{baseUrl:config.baseUrl},'ollama-api').apiKey || '','');
  assert.throws(()=>resolve('a',{baseUrl:config.baseUrl},'openai-api'),/重新输入/);
  assert.equal(resolve('a').apiKey,config.apiKey);
  save('a',{...config,apiKey:'sk-new-provider'},'openai-api');
  assert.equal(resolve('a',{},'openai-api').apiKey,'sk-new-provider');
  assert.equal(resolve('b',{},'openai-api').apiKey,'sk-fixture-env');
  assert.equal(describe('a',{},'deepseek').hasKey,false);
  assert.equal(describe('a',{},'google-api').hasKey,false);
  assert.doesNotMatch(JSON.stringify(rows.get('a')),/sk-new-provider|sk-fixture/);
  assert.doesNotMatch(JSON.stringify(describe('a',{},'openai-api')),/sk-|secret|apiKey/);
  save('a',{clearKey:true},'openai-api');
  assert.equal(describe('a',{'openai-api':true},'openai-api').configured,false);
  assert.equal(resolve('a',{},'openai-api').apiKey,'');
});

test('兼容端点只允许 HTTPS 或回环 HTTP，清理末尾路径并隔离本地服务的凭证',()=>{
  const {save,resolve,describe} = connections();
  for (const baseUrl of ['','http://example.invalid','https://name:secret@example.invalid/','https://api.example/?secret=key',
    'https://api.anthropic.com/v1','https://api.claude.ai']) {
    assert.throws(()=>save('a',{...config,baseUrl},'custom-api'));
  }
  save('a',{baseUrl:config.baseUrl+'/chat/completions/',providerName:'本地服务'},'custom-api');
  assert.deepEqual(describe('a',{},'custom-api'),{
    baseUrl:config.baseUrl,providerName:'本地服务',configured:true,hasKey:false,timeoutSeconds:600,maxTokens:null
  });
  save('a',{...config,baseUrl:config.baseUrl+'/responses'},'openai-api');
  assert.equal(resolve('a',{},'openai-api').baseUrl,config.baseUrl);
  for (const engine of ['ollama-api','lmstudio-api']) {
    assert.equal(describe('b',{},engine).configured,true);
    assert.equal(resolve('a',{baseUrl:'http://localhost:5678/v1'},engine).apiKey,'');
  }
});

test('连接测试不生成文字，过滤不支持的模型；未列出当前型号时返回实际目录',async t=>{
  const request = t.mock.method(globalThis,'fetch',async()=>Response.json({
    data:[{id:'gemini-4-neon'},{id:'models/gemini-4-neon'},{id:'anthropic/claude-sonnet'},{id:'Claude-4'},null,{id:config.apiKey}]
  }));
  assert.deepEqual(await testProvider(config,'gemini-helium','google-api'),{
    ok:true,model:'gemini-helium',matched:false,models:['gemini-4-neon']
  });
  const [url,init] = request.mock.calls[0].arguments;
  assert.equal(url,config.baseUrl+'/models');
  assert.equal(init.method,'GET');
  assert.equal(init.redirect,'error');
  assert.equal(init.body,undefined);
  assert.equal(init.headers.authorization,'Bearer '+config.apiKey);
  request.mock.mockImplementation(async()=>new Response(config.apiKey,{status:404}));
  await assert.rejects(testProvider(config,'demo','custom-api'),/手动填写/);
  request.mock.mockImplementation(async()=>new Response(config.apiKey,{status:401}));
  await assert.rejects(testProvider(config,'demo','custom-api'),error=>/401/.test(error.message) && !error.message.includes(config.apiKey));
});

test('兼容 Chat Completions 的云端和本地供应商均可生成文字，本地未配置密钥时省略认证头',async t=>{
  const request = t.mock.method(globalThis,'fetch',async()=>Response.json(chatReply));
  const engines = ['google-api','qwen-api','kimi-api','glm-api','minimax-api','doubao-api','hunyuan-api',
    'custom-api','openrouter-api','ollama-api','lmstudio-api'];
  for (const engine of engines) {
    const apiKey = ['ollama-api','lmstudio-api'].includes(engine) ? '' : config.apiKey;
    const model = getEngine(engine).defaultModel || 'qwen3-coder:30b';
    assert.deepEqual(await execute(engine,{model,deepseekConfig:{...config,apiKey}}),{text:'完成'});
    const [url,init] = request.mock.calls.at(-1).arguments;
    assert.equal(url,config.baseUrl+'/chat/completions');
    assert.equal(init.headers.authorization,apiKey ? 'Bearer '+apiKey : undefined);
    assert.equal(init.redirect,'error');
    assert.deepEqual(JSON.parse(init.body),{model,messages:[{role:'user',content:prompt}],max_tokens:300});
  }
  for (const id of ['claude-sonnet','anthropic/claude','openrouter/auto']) {
    await assert.rejects(execute('openrouter-api',{model:id}),/模型/);
  }
  assert.equal(request.mock.callCount(),engines.length);
});

test('Responses 按协议映射推理强度和输出限制，只提取最终文字和数值用量',async t=>{
  const usage = {input_tokens:8,output_tokens:6,total_tokens:14,input_tokens_details:{cached_tokens:3},output_tokens_details:{reasoning_tokens:2}};
  const request = t.mock.method(globalThis,'fetch',async()=>Response.json({
    status:'completed', model:'actual-model',usage,output:[{type:'reasoning',content:[{type:'output_text',text:'隐藏'}]},
      {type:'message',content:[{type:'output_text',text:'结'},{type:'output_text',text:'果'}]}]
  }));
  for (const engine of ['openai-api','grok-api']) {
    const deltas = [];
    assert.deepEqual(await execute(engine,{reasoningEffort:'high',onDelta:d=>deltas.push(d)}),{
      text:'结果',modelUsage:{model:'actual-model',input_tokens:8,output_tokens:6,total_tokens:14,cached_input_tokens:3,reasoning_output_tokens:2}
    });
    assert.deepEqual(deltas,['结果']);
    const [url,init] = request.mock.calls.at(-1).arguments;
    assert.equal(url,config.baseUrl+'/responses');
    assert.deepEqual(JSON.parse(init.body),{model:getEngine(engine).defaultModel,stream:true,input:prompt,
      store:false,reasoning:{effort:'high'},max_output_tokens:300});
  }
});

function sse(parts) {
  const bytes = new TextEncoder().encode(': ready\r\n\r\n'+parts.map(event=>'data: '+JSON.stringify(event)+'\r\n\r\n').join('')+'data: [DONE]\n\n');
  // One byte at a time forces split UTF-8 characters and record boundaries.
  return new Response(new ReadableStream({start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  }}),{headers:{'content-type':'text/event-stream; charset=utf-8'}});
}

test('Responses 与 Chat 流忽略推理内容，记录最终计数，拒绝未完成及中断的输出',async t=>{
  const parts = [{type:'response.reasoning_text.delta',delta:'推理'},
    {type:'response.output_text.delta',delta:'完成'}];
  const usage = {input_tokens:4,output_tokens:2,total_tokens:6};
  const request = t.mock.method(globalThis,'fetch',async()=>sse([...parts,{type:'response.completed',response:{status:'completed',usage}}]));
  const deltas = [];
  const onDelta = delta=>deltas.push(delta);
  assert.deepEqual(await execute('openai-api',{onDelta}),{text:'完成',modelUsage:usage});
  request.mock.mockImplementation(async()=>sse([{choices:[{delta:{content:'完成'},finish_reason:'stop'}]},
    {choices:[],usage:{prompt_tokens:4,completion_tokens:2,total_tokens:6}}]));
  assert.deepEqual(await execute('kimi-api',{onDelta}),{text:'完成',modelUsage:usage});
  assert.deepEqual(deltas,['完成','完成']);
  request.mock.mockImplementation(async()=>sse([...parts,{type:'response.incomplete',response:{error:config.apiKey}}]));
  await assert.rejects(execute('grok-api',{onDelta}),/未完成/);
  request.mock.mockImplementation(async()=>sse(parts));
  await assert.rejects(execute('openai-api',{onDelta}),/中断|断开/);
  request.mock.mockImplementation(async()=>new Response(config.apiKey));
  await assert.rejects(execute('kimi-api'),error=>!error.message.includes(config.apiKey));
  request.mock.mockImplementation(async()=>new Response('data: '+config.apiKey,{headers:{'content-type':'text/event-stream'}}));
  await assert.rejects(execute('kimi-api',{onDelta}),error=>!error.message.includes(config.apiKey));
});

test('取消 API 请求时沿用调用方取消原因，不触发第二次调用',async t=>{
  const controller = new AbortController();
  const request = t.mock.method(globalThis,'fetch',async(_,init)=>{
    controller.abort(new Error('取消此任务'));
    init.signal.throwIfAborted();
  });
  await assert.rejects(execute('qwen-api',{signal:controller.signal}),/取消此任务/);
  assert.equal(request.mock.callCount(),1);
});

test('百炼商业模型支持非流式调用，手填开源型号即使未订阅增量也能接收流式结果',async t=>{
  const engine = 'qwen-api';
  const deepseekConfig = {...config,baseUrl:getEngine(engine).baseUrl};
  const request = t.mock.method(globalThis,'fetch',async()=>Response.json(chatReply));
  assert.deepEqual(await execute(engine,{deepseekConfig}),{text:'完成'});
  const first = JSON.parse(request.mock.calls[0].arguments[1].body);
  assert.equal(first.stream,undefined);
  assert.equal(first.stream_options,undefined);
  request.mock.mockImplementation(async()=>sse([{choices:[{delta:{content:'完成'},finish_reason:'stop'}]}]));
  assert.deepEqual(await execute(engine,{deepseekConfig,model:'qwen3.5-27b'}),{text:'完成'});
  const second = JSON.parse(request.mock.calls[1].arguments[1].body);
  assert.equal(second.stream,true);
  assert.equal(second.stream_options.include_usage,true);
});

test('新建 API 项目经理并切换至本地模型，连接探测、派单和回执均不串用凭证',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'alaya-providers-'));
  const calls = [];
  const upstream = httpServer(async(req,res)=>{
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    calls.push({url:req.url,auth:req.headers.authorization,model:body.model});
    res.setHeader('content-type','application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:'gpt-6.2-sol'},{id:'local-coder'}]}));
    if (req.url === '/v1/responses') return res.end(JSON.stringify({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'云端回答'}]}]}));
    if (req.url === '/v1/chat/completions') return res.end(JSON.stringify(chatReply));
    res.writeHead(404).end();
  });
  const app = createServer({dataDir:dir,availability:()=>({})});
  t.after(async()=>{
    await app.close();
    await new Promise(resolve=>upstream.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  async function listen(server) {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    return 'http://127.0.0.1:'+server.address().port;
  }
  const origin = await listen(upstream);
  const baseUrl = origin+'/v1';
  const studio = await listen(app.server);
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,init)=>{
    assert.ok([origin,studio].includes(new URL(url).origin));
    return nativeFetch(url,init);
  });
  async function act(action,fields,status=200) {
    const response = await fetch(studio+'/api/action',{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({action,requestId:randomUUID(),...fields})
    });
    const value = await response.json();
    assert.doesNotMatch(JSON.stringify([value,app.store.rows('requests')]),/sk-fixture|dpapi:v1:|local-base64:v1:|"(apiKey|secret)":/);
    assert.equal(response.status,status,JSON.stringify(value));
    return value;
  }
  const engine = 'openai-api', model = 'gpt-6.2-sol';
  const {pmId:workerId} = await act('project.create',{name:'供应商测试',pm:{
    name:'统筹',engine,model,deepseek:{...config,baseUrl}
  }});
  const chat = async expected=>{
    const {id} = await act('chat.send',{workerId,mode:'chat',text:prompt});
    for (let i=0;i<500 && ['running','queued'].includes(app.store.get('runs',id)?.status);i++) await delay(20);
    const run = app.store.get('runs',id);
    assert.equal(run.status,'completed',run.error);
    const state = await (await fetch(studio+'/api/state')).json();
    assert.doesNotMatch(JSON.stringify(state),/sk-fixture|dpapi:v1:|local-base64:v1:|"(apiKey|secret)":/);
    assert.equal(state.messages.at(-1).content,expected);
  };
  assert.equal((await act('deepseek.test',{engine,workerId,model})).matched,true);
  await chat('云端回答');
  await act('deepseek.test',{engine,workerId,deepseek:{baseUrl:origin+'/other'}},400);
  const local = {workerId,engine:'lmstudio-api',model:'local-coder',deepseek:{baseUrl}};
  assert.equal((await act('deepseek.test',local)).matched,true);
  await act('worker.configure',local);
  await chat('完成');
  assert.deepEqual(calls,[
    {url:'/v1/models',auth:'Bearer sk-fixture',model:undefined},
    {url:'/v1/responses',auth:'Bearer sk-fixture',model},
    {url:'/v1/models',auth:undefined,model:undefined},
    {url:'/v1/chat/completions',auth:undefined,model:'local-coder'}
  ]);
});

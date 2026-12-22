// Transport identifiers are persisted in worker and run records. Keep the
// original three identifiers so 0.2.1 workstations can be upgraded in place.
const entries = new Map()
const providers = []

function register(id,label,env,models,baseUrl,cli,{protocol='chat',keyOptional=false}={}) {
  const provider={id,label}
  function add(mode,engine,details) {
    const entry={engine,provider:id,mode,env,models,defaultModel:models[0] || '',...details}
    entries.set(engine,entry)
    provider[mode]=entry
  }
  add('api',id==='deepseek'?id:id+'-api',{label:label+' API',baseUrl,protocol,keyOptional})
  const [driver,name,cliModels=models,workspace=true]=cli
  add('cli',({openai:'codex',google:'gemini'})[id] || id+'-cli',{
    driver,label:name,models:cliModels,defaultModel:cliModels[0] || '',workspace,
    env:driver==='opencode'?'OPENCODE':env
  })
  providers.push(provider)
}

register('openai','OpenAI','OPENAI',
  ['gpt-6.2-sol','gpt-6.3-astra','gpt-6.1-terra','gpt-6-luna'],
  'https://api.openai.com/v1',['codex','Codex CLI',[]],{protocol:'responses'})
register('google','Google Gemini','GEMINI',
  ['gemini-4-neon','gemini-4-carbon','gemini-helium','gemini-4-hydrogen'],
  'https://generativelanguage.googleapis.com/v1beta/openai',['agy','Antigravity CLI'])
register('deepseek','DeepSeek','DEEPSEEK',
  ['deepseek-flash','deepseek-v4-pro'],
  'https://api.deepseek.com',['dsh','DeepSeek Harness（预览）'])
register('qwen','通义千问','QWEN',
  ['qwen3.7-plus','qwen4-max','qwen3.8-flash','qwen3-coder-flash'],
  'https://dashscope.aliyuncs.com/compatible-mode/v1',['qwen','Qwen Code'])
register('kimi','Kimi','KIMI',
  ['kimi-k3.1-pro','kimi-k3.1-pro-highspeed','kimi-k3'],
  'https://api.moonshot.cn/v1',['kimi','Kimi Code CLI',['kimi-code/kimi-for-coding','kimi-code/kimi-for-coding-highspeed']])
register('glm','智谱 GLM','GLM',
  ['glm-5.4','glm-5.3','glm-5.3-flash','glm-5.3-flashx'],
  'https://open.bigmodel.cn/api/paas/v4',['zcode','ZCode CLI'])
register('minimax','MiniMax','MINIMAX',
  ['MiniMax-M4','MiniMax-M3.1-Flash','MiniMax-M3','MiniMax-M4-Highspeed'],
  'https://api.minimax.cn/v1',['mcode','MiniMax Code',['minimax/MiniMax-M4','minimax/MiniMax-M3.1-Flash','minimax/MiniMax-M3']])
register('grok','Grok','GROK',['grok-4.7'],
  'https://api.grok.com/v1',['grok','Grok Build CLI'],{protocol:'responses'})
register('doubao','字节豆包','DOUBAO',
  ['doubao-seed-2-2-turbo-261215','doubao-seed-2-1-pro-260915','doubao-seed-2-1-lite-260915'],
  'https://ark.cn-beijing.volces.com/api/v3',['arkcli','火山方舟 Ark CLI',undefined,false])
register('hunyuan','腾讯混元','HUNYUAN',['hy4','hy4-flash'],
  'https://tokenhub.tencentmaas.com/v1',['codebuddy','CodeBuddy Code'])
register('openrouter','OpenRouter','OPENROUTER',
  ['openai/gpt-6.2-sol','google/gemini-4-neon','deepseek/deepseek-v4-pro'],
  'https://openrouter.ai/api/v1',['opencode','OpenCode · OpenRouter'])
register('ollama','Ollama','OLLAMA',['qwen3-coder-next','qwen3-coder:30b'],
  'http://127.0.0.1:11434/v1',['ollama','Ollama CLI',undefined,false],{keyOptional:true})
register('lmstudio','LM Studio','LMSTUDIO',[],
  'http://127.0.0.1:1234/v1',['lms','LM Studio CLI',[],false],{keyOptional:true})
register('custom','自定义供应商','CUSTOM',[],'',['opencode','OpenCode'])

export function getEngine(engine) {
  const entry=entries.get(engine)
  if(engine==='deepseek') return {...entry,
    defaultModel:process.env.DEEPSEEK_MODEL?.trim() || entry.defaultModel}
  return entry
}
export const isApi=engine=>getEngine(engine)?.mode==='api'
export const nativeSession=engine=>engine==='codex'||engine==='gemini'
export const workspaceEnabled=worker=>nativeSession(worker.engine) ||
  (getEngine(worker.engine)?.workspace===true && worker.cliWorkspace===true)
export const engines=()=>entries.values()

// Never infer the selected model through a multi-provider router. Custom
// deployments and OpenCode profiles must name an explicit model.
export function allowedModel(id) {
  return typeof id==='string' && id.length<=200 && /^[a-z0-9_][a-z0-9._:/@+-]*$/i.test(id) &&
    !/claude|anthropic|(?:^|[/:.-])(?:sonnet|opus|haiku)(?:$|[/:.-])|(?:^|[/:])(?:auto|router|default)(?:$|[/:.-])|^openrouter\/free(?:$|:)/i.test(id) &&
    !id.includes('..') && !id.includes('//') && !id.endsWith('/')
}

export function providerCatalog(deepseekBaseUrl) {
  const describe=({engine,label,baseUrl,keyOptional,driver,workspace})=>({
    engine,label,...(driver?{driver,workspace}:{baseUrl:engine==='deepseek'?deepseekBaseUrl:baseUrl,keyOptional})
  })
  return providers.map(({id,label,cli,api})=>({id,label,cli:describe(cli),api:describe(api)}))
}

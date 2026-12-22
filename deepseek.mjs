import { allowedModel, getEngine } from './providers.mjs';
import { protectSecret, revealSecret } from './secrets.mjs';

const loopback = hostname => ['localhost','127.0.0.1','[::1]'].includes(hostname);

function apiDriver(engine) {
  const driver = getEngine(engine);
  if (driver?.mode !== 'api') throw new Error('请选择 API 供应商。');
  return driver;
}

function baseAddress(value) {
  if (typeof value !== 'string' || value.length > 1024 || !URL.canParse(value)) throw new Error('请填写有效的 API 基础地址。');
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(loopback(url.hostname) && url.protocol === 'http:')) throw new Error('API 基础地址需要 HTTPS，本机回环地址可使用 HTTP。');
  if (url.username || url.password || /[?#]/.test(value)) throw new Error('API 基础地址不能包含凭据、查询参数或片段。');
  if (/(^|\.)(anthropic\.com|claude\.ai)\.?$/i.test(url.hostname)) throw new Error('不支持此供应商。');
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/, '');
  return url.origin + path;
}

function integer(value, label, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(label+'应为 1 至 '+max+' 的整数。');
  return value;
}

export function deepSeekDefaults() {
  return defaults(apiDriver('deepseek'));
}

function defaults(driver) {
  const override = driver.engine === 'deepseek' && process.env.DEEPSEEK_BASE_URL?.trim();
  const url = override || driver.baseUrl;
  return {baseUrl:url ? baseAddress(url) : '',timeoutSeconds:600,maxTokens:null};
}

function keyOptional(driver,baseUrl) {
  return driver.keyOptional || (driver.engine === 'custom-api' && loopback(new URL(baseUrl).hostname));
}

// The process key belongs exclusively to the provider's configured endpoint.
export function environmentConnection(engine) {
  const driver = apiDriver(engine);
  return {...defaults(driver),apiKey:process.env[driver.env+'_API_KEY']?.trim()};
}

// Keep the credential in a private collection. Only explicitly selected fields
// may enter /api/state, worker responses, request receipts or queued runs.
export function deepSeekConnections(store) {
  // Pre-0.2.2 rows were always DeepSeek. Even two providers sharing the same
  // gateway must never implicitly inherit each other's connection or key.
  function load(id, driver) {
    const saved = id && store.get('deepseek',id);
    return saved && (saved.engine ?? 'deepseek') === driver.engine ? saved : defaults(driver);
  }
  function prepare(id, fields = {}, engine) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('API 连接参数无效。');
    const driver = apiDriver(engine);
    const current = load(id,driver);
    const baseUrl = baseAddress(fields.baseUrl ?? current.baseUrl);
    const timeoutSeconds = integer(fields.timeoutSeconds ?? current.timeoutSeconds, '超时时间（秒）', 3600);
    let maxTokens = fields.maxTokens === undefined ? current.maxTokens : fields.maxTokens;
    if (maxTokens !== null) maxTokens = integer(maxTokens,'最大输出 Token 数', 393216);
    if (fields.apiKey !== undefined && typeof fields.apiKey !== 'string') throw new Error('API Key 格式无效。');
    const apiKey = fields.apiKey?.trim() || '';
    if (apiKey && !/^[!-~]{1,2048}$/.test(apiKey)) throw new Error('API Key 不能包含空格或非英文符号，最长 2048 个字符。');
    if (fields.clearKey === true && apiKey) throw new Error('请取消清除密钥选项后再输入新密钥。');
    // Neither an employee key nor the environment key can follow an edited URL.
    if (baseUrl !== current.baseUrl && !apiKey && baseUrl !== defaults(driver).baseUrl && !keyOptional(driver,baseUrl)) {
      throw new Error('更换 API 基础地址后，请为新地址重新输入 API Key。');
    }
    const secret = apiKey || fields.clearKey === true || baseUrl !== current.baseUrl ? null : current.secret;
    const name = engine === 'custom-api' ? (fields.providerName ?? current.providerName ?? '') : '';
    if (typeof name !== 'string' || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('自定义供应商名称需为 60 字以内的单行文字。');
    if (/claude|anthropic/i.test(name)) throw new Error('不支持此供应商。');
    return {engine,baseUrl,timeoutSeconds,maxTokens,providerName:name.trim(),secret,apiKey};
  }
  function save(id, fields, engine='deepseek') {
    const {apiKey,secret,...settings} = prepare(id,fields,engine);
    const value = {...settings,secret:apiKey ? protectSecret(apiKey) : secret || null};
    if (store.get('deepseek',id)) store.patch('deepseek',id,value);
    else store.add('deepseek',{id,...value});
  }
  function describe(id, ready, engine='deepseek') {
    const driver = apiDriver(engine);
    const {baseUrl,timeoutSeconds,maxTokens,secret,providerName} = load(id,driver);
    const configured = Boolean(baseUrl && (secret || keyOptional(driver,baseUrl) || (ready[engine] && baseUrl === defaults(driver).baseUrl)));
    return {baseUrl,timeoutSeconds,maxTokens,hasKey:Boolean(secret),configured,
      ...(engine === 'custom-api' ? {providerName:providerName || ''} : {})};
  }
  function resolve(id, fields, engine='deepseek') {
    const {baseUrl,timeoutSeconds,maxTokens,apiKey,secret} = prepare(id,fields,engine);
    const env = environmentConnection(engine);
    const key = apiKey || (secret ? revealSecret(secret) : baseUrl === env.baseUrl ? env.apiKey : '');
    return {baseUrl,timeoutSeconds,maxTokens,apiKey:key};
  }
  return {save,describe,resolve};
}

export async function requestApi(engine, config, path, {body,signal} = {}) {
  const driver = apiDriver(engine);
  const baseUrl = baseAddress(config.baseUrl);
  const {apiKey,timeoutSeconds=600} = config;
  if (!apiKey && !keyOptional(driver,baseUrl)) {
    const hint = baseUrl === defaults(driver).baseUrl ? '，或在服务端配置 '+driver.env+'_API_KEY' : '';
    throw new Error('请填写员工 API Key'+hint+'。');
  }
  const timeout = AbortSignal.timeout(1000 * (body ? timeoutSeconds : Math.min(timeoutSeconds,15)));
  let response;
  try {
    response = await fetch(baseUrl + path, {
      method:body ? 'POST' : 'GET', redirect:'error',
      headers:{...(apiKey ? {authorization:'Bearer '+apiKey} : {}),...(body ? {'content-type':'application/json'} : {})},
      body:body ? JSON.stringify(body) : undefined,
      signal:signal ? AbortSignal.any([signal,timeout]) : timeout
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error(timeout.aborted ? 'API 请求超时，请检查网络和超时时间。' : '无法连接 '+driver.label+'，请检查 API 基础地址、网络和证书。');
  }
  if (!response.ok) {
    const hints = {401:'请检查 API Key',402:'请检查 API 余额',403:'无权访问，请检查密钥权限',404:'请检查 API 基础地址',429:'请求过于频繁，请稍后重试'};
    await response.body?.cancel().catch(()=>{});
    if (!body && [404,405,501].includes(response.status) && engine !== 'deepseek') {
      throw new Error('模型目录不可用（HTTP '+response.status+'）。请核对基础地址。如服务不提供 /models，可手动填写模型 ID 后保存。');
    }
    throw new Error(driver.label+' 返回 '+response.status+'，'+(hints[response.status] || '请稍后重试或检查模型设置')+'。');
  }
  return response;
}

export async function testProvider(config, model, engine='deepseek') {
  const driver = apiDriver(engine);
  const selected = model || driver.defaultModel;
  if (selected && !allowedModel(selected)) throw new Error('不支持此模型，请重新选择。');
  const response = await requestApi(engine,config,'/models');
  const result = await response.json().catch(error=>{
    throw new Error(error.name === 'TimeoutError' ? 'API 连接测试超时。' : '无法读取模型列表，请检查 API 基础地址。');
  });
  const entries = result?.data ?? result?.models;
  if (!Array.isArray(entries)) throw new Error('未返回有效的模型列表，请核对地址或手动填写模型 ID。');
  const models = [...new Set(entries.map(entry=>typeof entry === 'string' ? entry : entry?.id ?? entry?.name)
    .filter(id=>typeof id === 'string')
    .map(id=>engine === 'google-api' ? id.replace(/^models\//,'') : id)
    .filter(id=>allowedModel(id) && id !== config.apiKey))];
  if (engine !== 'deepseek') return {ok:true,model:selected || '',models,matched:models.includes(selected)};
  const aliases = ['deepseek-v4-flash','deepseek-v4-flash-vision-exp'];
  if (!models.includes(selected) && !(aliases.includes(selected) && models.includes('deepseek-flash'))) {
    throw new Error('连接成功，但可用模型列表中没有所选模型，请检查模型与密钥权限。');
  }
  return {ok:true,model:selected};
}

export const testDeepSeek = testProvider;
export const requestDeepSeek = (config,path,options)=>requestApi('deepseek',config,path,options);

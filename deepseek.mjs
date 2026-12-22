import { defaultDeepSeekModel } from './models.mjs';
import { protectSecret, revealSecret } from './secrets.mjs';

const official = 'https://api.deepseek.com';

function baseAddress(value) {
  if (typeof value !== 'string' || value.length > 1024 || !URL.canParse(value)) throw new Error('请填写有效的 API 基础地址。');
  const url = new URL(value);
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('API 基础地址需要 HTTPS，本机回环地址可使用 HTTP。');
  if (url.username || url.password || /[?#]/.test(value)) throw new Error('API 基础地址不能包含凭据、查询参数或片段。');
  return url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
}

function integer(value, label, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(label+'应为 1 至 '+max+' 的整数。');
  return value;
}

export function deepSeekDefaults() {
  return {baseUrl:baseAddress(process.env.DEEPSEEK_BASE_URL?.trim() || official),timeoutSeconds:600,maxTokens:null};
}

// Keep the credential in a private collection. Only explicitly selected fields
// may enter /api/state, worker responses, request receipts or queued runs.
export function deepSeekConnections(store) {
  const load = id => (id && store.get('deepseek',id)) || deepSeekDefaults();
  function prepare(id, fields = {}) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('DeepSeek 连接参数无效。');
    const current = load(id);
    const baseUrl = baseAddress(fields.baseUrl ?? current.baseUrl);
    const timeoutSeconds = integer(fields.timeoutSeconds ?? current.timeoutSeconds, '超时时间（秒）', 3600);
    let maxTokens = fields.maxTokens === undefined ? current.maxTokens : fields.maxTokens;
    if (maxTokens !== null) maxTokens = integer(maxTokens,'最大输出 Token 数', 393216);
    if (fields.apiKey !== undefined && typeof fields.apiKey !== 'string') throw new Error('API Key 格式无效。');
    const apiKey = fields.apiKey?.trim() || '';
    if (apiKey && !/^[!-~]{1,2048}$/.test(apiKey)) throw new Error('API Key 不能包含空格或非英文符号，最长 2048 个字符。');
    if (fields.clearKey === true && apiKey) throw new Error('请取消清除密钥选项后再输入新密钥。');
    // Neither an employee key nor the environment key can follow an edited URL.
    if (baseUrl !== current.baseUrl && !apiKey && baseUrl !== deepSeekDefaults().baseUrl) {
      throw new Error('更换 API 基础地址后，请为新地址重新输入 API Key。');
    }
    const secret = apiKey || fields.clearKey === true || baseUrl !== current.baseUrl ? null : current.secret;
    return {baseUrl,timeoutSeconds,maxTokens,secret,apiKey};
  }
  function save(id, fields) {
    const {apiKey,secret,...settings} = prepare(id,fields);
    const value = {...settings,secret:apiKey ? protectSecret(apiKey) : secret || null};
    if (store.get('deepseek',id)) store.patch('deepseek',id,value);
    else store.add('deepseek',{id,...value});
  }
  function describe(id, ready) {
    const {baseUrl,timeoutSeconds,maxTokens,secret} = load(id);
    const configured = Boolean(secret || (ready.deepseek && baseUrl === deepSeekDefaults().baseUrl));
    return {baseUrl,timeoutSeconds,maxTokens,hasKey:Boolean(secret),configured};
  }
  function resolve(id, fields) {
    const {baseUrl,timeoutSeconds,maxTokens,apiKey,secret} = prepare(id,fields);
    const key = apiKey || (secret ? revealSecret(secret) : baseUrl === deepSeekDefaults().baseUrl ? process.env.DEEPSEEK_API_KEY?.trim() : '');
    return {baseUrl,timeoutSeconds,maxTokens,apiKey:key};
  }
  return {save,describe,resolve};
}

export async function requestDeepSeek(config, path, {body,signal} = {}) {
  const {baseUrl,apiKey,timeoutSeconds} = config;
  if (!apiKey) throw new Error('请填写员工 API Key，或在服务端配置 DEEPSEEK_API_KEY。');
  const timeout = AbortSignal.timeout(1000 * (body ? timeoutSeconds : Math.min(timeoutSeconds,15)));
  let response;
  try {
    response = await fetch(baseUrl + path, {
      method:body ? 'POST' : 'GET', redirect:'error',
      headers:{authorization:'Bearer '+apiKey,...(body ? {'content-type':'application/json'} : {})},
      body:body ? JSON.stringify(body) : undefined,
      signal:signal ? AbortSignal.any([signal,timeout]) : timeout
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error(timeout.aborted ? 'DeepSeek 请求超时，请检查网络和超时时间。' : '无法连接 DeepSeek，请检查 API 基础地址、网络和证书。');
  }
  if (!response.ok) {
    const hints = {401:'请检查 API Key',402:'请检查 API 余额',403:'无权访问，请检查密钥权限',404:'请检查 API 基础地址',429:'请求过于频繁，请稍后重试'};
    await response.body?.cancel().catch(()=>{});
    throw new Error('DeepSeek API 返回 '+response.status+'，'+(hints[response.status] || '请稍后重试或检查模型设置')+'。');
  }
  return response;
}

export async function testDeepSeek(config, model) {
  const selected = model || defaultDeepSeekModel();
  const response = await requestDeepSeek(config,'/models');
  const result = await response.json().catch(error=>{
    throw new Error(error.name === 'TimeoutError' ? 'DeepSeek 连接测试超时。' : '无法读取模型列表，请检查 API 基础地址。');
  });
  if (!Array.isArray(result?.data)) throw new Error('DeepSeek 未返回有效的模型列表。');
  const aliases = ['deepseek-v4-flash','deepseek-v4-flash-vision-exp'];
  if (!result.data.some(item=>item?.id === selected || (aliases.includes(selected) && item?.id === 'deepseek-flash'))) {
    throw new Error('连接成功，但可用模型列表中没有所选模型，请检查模型与密钥权限。');
  }
  return {ok:true,model:selected};
}

import { allowedModel, getEngine } from './providers.mjs';
import { environmentConnection, requestApi } from './deepseek.mjs';

// Keep protocol-specific options out of requests to arbitrary compatible
// servers. In particular, some gateways reject even an empty stream_options.
function requestBody(driver, config, model, prompt, reasoningEffort, stream) {
  const body = {model,...(stream ? {stream:true} : {})};
  if (driver.protocol === 'responses') {
    body.input = prompt;
    body.store = false;
    if (config.maxTokens) body.max_output_tokens = config.maxTokens;
    if (reasoningEffort) body.reasoning = {effort:reasoningEffort};
  } else {
    body.messages = [{role:'user',content:prompt}];
    if (config.maxTokens) body.max_tokens = config.maxTokens;
    if (reasoningEffort) body.reasoning_effort = reasoningEffort;
    const usage = driver.engine === 'deepseek'
      ? /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(config.baseUrl)
      : ['qwen-api','kimi-api','doubao-api'].includes(driver.engine) && config.baseUrl === driver.baseUrl;
    if (stream && usage) body.stream_options = {include_usage:true};
  }
  return body;
}

function modelUsage(usage, model) {
  if (!usage) return;
  const input = usage.input_tokens ?? usage.prompt_tokens;
  const output = usage.output_tokens ?? usage.completion_tokens;
  const total = usage.total_tokens;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (![input,output,total].every(count) || total !== input + output) return;
  const result = {input_tokens:input,output_tokens:output,total_tokens:total};
  const details = usage.input_tokens_details ?? usage.prompt_tokens_details;
  const cached = usage.prompt_cache_hit_tokens ?? details?.cached_tokens;
  const reasoning = usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens;
  if (count(cached) && cached <= input) result.cached_input_tokens = cached;
  if (count(details?.cache_write_tokens) && details.cache_write_tokens + (result.cached_input_tokens ?? 0) <= input) {
    result.cache_write_input_tokens = details.cache_write_tokens;
  }
  if (count(reasoning) && reasoning <= output) result.reasoning_output_tokens = reasoning;
  if (typeof model === 'string' && allowedModel(model)) result.model = model;
  return result;
}

function readError(error, signal) {
  signal?.throwIfAborted();
  // Neither JSON parser diagnostics nor untrusted upstream messages may
  // appear in an employee's timeline or project transfer.
  return new Error(error?.name === 'TimeoutError' ? 'API 回复超时，请检查超时设置。' : '无法读取 API 回复，请检查网络与接口格式。');
}

// Decode complete SSE records even when UTF-8 characters, CRLF pairs or
// JSON payloads span multiple chunks. Ignore comments and event metadata.
async function* events(response, signal) {
  try {
    let pending = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const records = (pending + chunk).split(/\r?\n\r?\n/);
      pending = records.pop();
      for (const record of records) {
        const data = eventData(record);
        if (data === '[DONE]') return;
        if (data) yield JSON.parse(data);
      }
    }
    const tail = eventData(pending);
    if (tail && tail !== '[DONE]') yield JSON.parse(tail);
  } catch (error) {
    throw readError(error,signal);
  }
}

function eventData(record) {
  return record.split(/\r?\n/).filter(line=>line.startsWith('data:'))
    .map(line=>line.slice(5).trimStart()).join('\n');
}

function responseText(reply) {
  if (typeof reply?.output_text === 'string') return reply.output_text;
  if (!Array.isArray(reply?.output)) return '';
  return reply.output.filter(item=>item?.type === 'message' && Array.isArray(item.content))
    .flatMap(item=>item.content).filter(part=>part?.type === 'output_text' && typeof part.text === 'string')
    .map(part=>part.text).join('');
}

function validateReply(reply) {
  if (!reply || reply.error || ['error','response.failed','response.incomplete'].includes(reply.type)) {
    throw new Error('API 回复失败或未完成，请检查模型设置和输出上限。');
  }
  if (/claude|anthropic/i.test(reply.model || reply.response?.model || '')) {
    throw new Error('接口返回了不支持的模型，请检查服务端的路由设置。');
  }
}

async function streamedReply(response, responses, onDelta, signal) {
  let text = '', finish, usage, model;
  for await (const event of events(response,signal)) {
    validateReply(event);
    let delta;
    if (responses) {
      if (event.type === 'response.output_text.delta') delta = event.delta;
      if (event.type === 'response.completed') {
        const reply = event.response;
        validateReply(reply);
        if (reply.status && reply.status !== 'completed') throw new Error('API 回复未完成。');
        // Some servers only populate output on the terminal event.
        if (!text) delta = responseText(reply);
        model = reply.model;
        usage = reply.usage;
        finish = 'stop';
      }
    } else {
      const choice = event.choices?.[0];
      delta = choice?.delta?.content;
      if (event.model) model = event.model;
      if (choice?.finish_reason) finish = choice.finish_reason;
      // Usage may arrive in a choice-less trailer. Never sum partial snapshots.
      if (finish && event.usage) usage = event.usage;
    }
    if (typeof delta === 'string' && delta) {
      text += delta;
      await onDelta?.(delta);
    }
    if (responses && finish) break;
  }
  if (!finish) throw new Error('API 回复途中断开，请重试。');
  return {text,finish,usage,model};
}

async function jsonReply(response, responses, signal) {
  const reply = await response.json().catch(error=>{ throw readError(error,signal); });
  validateReply(reply);
  const {usage,model} = reply;
  if (responses) {
    return {text:responseText(reply),finish:reply.status === 'completed' ? 'stop' : reply.status,usage,model};
  }
  const choice = reply.choices?.[0];
  return {text:choice?.message?.content,finish:choice?.finish_reason,usage,model};
}

export async function runProviderApi({engine,prompt,signal,onEvent,onDelta,model,reasoningEffort,deepseekConfig}) {
  signal?.throwIfAborted();
  const driver = getEngine(engine);
  if (driver?.mode !== 'api') throw new Error('请选择 API 供应商。');
  const selected = model || driver.defaultModel;
  if (!allowedModel(selected)) throw new Error('请填写支持的模型 ID。');
  const config = deepseekConfig ?? environmentConnection(engine);
  const responses = driver.protocol === 'responses';
  await onEvent?.('正在请求 '+driver.label);
  // Some additional DashScope open models only accept streaming requests,
  // even for a job whose caller only consumes the finished reply.
  const streamOnly = engine === 'qwen-api' && !driver.models.includes(selected) && config.baseUrl === driver.baseUrl;
  const body = requestBody(driver,config,selected,prompt,reasoningEffort,Boolean(onDelta) || streamOnly);
  const response = await requestApi(engine,config,responses ? '/responses' : '/chat/completions',{signal,body});
  const streaming = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
  const reply = streaming ? await streamedReply(response,responses,onDelta,signal) : await jsonReply(response,responses,signal);
  signal?.throwIfAborted();
  if (reply.finish && reply.finish !== 'stop') throw new Error('API 回复未完成，请检查模型设置和输出上限。');
  const text = typeof reply.text === 'string' && reply.text.trim();
  if (!text) throw new Error('API 没有返回文字。');
  if (onDelta && !streaming) await onDelta(text);
  const usage = modelUsage(reply.usage,reply.model);
  return usage ? {text,modelUsage:usage} : {text};
}

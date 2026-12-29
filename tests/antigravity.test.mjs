import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { agentAvailability, runAgent } from '../agents.mjs'
import { runGemini } from '../antigravity.mjs'
import { modelCatalog, normalizeModelSettings } from '../models.mjs'

function env(t, key, value) {
  const original = process.env[key]
  process.env[key] = value
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original })
}

function mockProcess(t, name, fn) {
  const mock = t.mock.method(childProcess, name, fn)
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
}

test('Gemini 检测独立于 Codex 并缓存结果，模型和推理强度相互匹配', t => {
  env(t, 'AGY_BIN', 'test-agy')
  env(t, 'CODEX_BIN', 'test-codex')
  env(t, 'AGY_MODEL', 'gemini-4-carbon-medium')
  env(t, 'DEEPSEEK_API_KEY', 'must-not-inherit')
  const probes = []
  mockProcess(t, 'spawnSync', (binary, args, opts) => {
    assert.equal(opts.env.DEEPSEEK_API_KEY, undefined)
    if (args[0] === '--version') probes.push(binary)
    return { status: binary === 'test-agy' ? 0 : 1 }
  })
  assert.equal(agentAvailability().gemini, true)
  assert.equal(agentAvailability().codex, false)
  process.env.AGY_BIN = 'missing'
  assert.equal(agentAvailability().gemini, false)
  assert.deepEqual(probes, ['test-codex', 'test-agy', 'missing'])
  assert.match(modelCatalog().gemini[0].label, /gemini-4-carbon-medium/)
  const neon = { model: 'gemini-4-neon', reasoningEffort: 'xhigh' }
  assert.deepEqual(normalizeModelSettings('gemini', neon), neon)
  assert.throws(() => normalizeModelSettings('gemini', { reasoningEffort: 'xhigh' }), /不支持/)
  assert.throws(() => normalizeModelSettings('gemini', { model: 'example' }), /没有这个模型/)
})

async function fakeCli(t, replies, { logSupport = true, settingsSupport = true } = {}) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'alaya-agy-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const cli = 'fake-agy-' + logSupport + '-' + settingsSupport
  env(t, 'AGY_BIN', cli)
  env(t, 'AGY_MODEL', '')
  env(t, 'DEEPSEEK_API_KEY', 'must-not-inherit')
  const calls = [], closed = [], children = []
  const spawn = childProcess.spawn
  mockProcess(t, 'execFile', (binary, args, opts, callback) => {
    assert.equal(binary, cli)
    assert.deepEqual(args, ['--help'])
    assert.equal(opts.env.DEEPSEEK_API_KEY, undefined)
    callback(null, settingsSupport ? '  --settings  Session settings' : 'Usage: agy',
      logSupport ? '  --log-file  Override CLI log file path' : '')
  })
  mockProcess(t, 'spawn', (binary, args, options) => {
    assert.equal(binary, cli)
    assert.equal(options.cwd, cwd)
    assert.equal(options.env.DEEPSEEK_API_KEY, undefined)
    assert.ok(!args.includes('--dangerously-skip-permissions'))
    assert.ok(!args.includes('--continue'))
    assert.equal(args.includes('--log-file'), logSupport)
    const script = `
      import { readFileSync, writeFileSync } from 'node:fs'
      writeFileSync('input.json', readFileSync(0))
      if (process.argv[2]) writeFileSync('observed.json', readFileSync(process.argv[2]))
      const send = event => console.log(JSON.stringify(event))
    ` + replies[calls.length]
    calls.push(args)
    const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : ''
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, value('--log-file'), value('--settings')], options)
    children.push(child)
    child.once('close', () => closed.push(args))
    return child
  })
  const execute = args => runAgent({ engine: 'gemini', cwd, prompt: '任务', signal: AbortSignal.timeout(10000), ...args })
  const direct = args => runGemini({ cwd, prompt: '任务', signal: AbortSignal.timeout(10000), onThread: () => {}, onEvent: () => {}, ...args })
  return { cwd, calls, closed, children, execute, direct }
}

test('会话权限逐轮采用独立文件，不暴露在命令行，成功、失败和取消都会清理', async t => {
  const { direct, calls, cwd } = await fakeCli(t, [
    "send({event:'result', result:{status:'SUCCESS',response:'完成'}})",
    "console.log('invalid protocol')",
    "send({event:'init',conversation_id:'c'});setInterval(()=>{},1000)"
  ], { logSupport: false })
  const policy = { permissions: { allow: ['read_file(策划文档)', ...Array(2000).fill('read_file(very-long-private-path)')] } }
  const transfer = { permissions: { deny: ['command(*)'] } }
  await direct({ geminiSettings: policy })
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, 'observed.json'), 'utf8')), policy)
  await assert.rejects(direct({ geminiSettings: transfer }), { code: 'protocol' })
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, 'observed.json'), 'utf8')), transfer)
  const controller = new AbortController()
  await assert.rejects(direct({ geminiSettings: transfer, signal: controller.signal, onThread: () => controller.abort() }), { name: 'AbortError' })
  const files = calls.map(args => {
    assert.doesNotMatch(args.join(' '), /very-long-private-path|command\(\*\)/)
    assert.ok(args.includes('--settings') && args.includes('--sandbox'))
    const file = args[args.indexOf('--settings') + 1]
    assert.ok(path.isAbsolute(file))
    return file
  })
  assert.equal(new Set(files).size, 3)
  for (const file of files) await assert.rejects(readFile(file), { code: 'ENOENT' })
})

test('Gemini 探索执行在发送前再次收窄权限，启用沙箱并保留用户拒绝规则',async t=>{
  const reply = "send({event:'result',result:{status:'SUCCESS',response:'完成'}})"
  const {execute,calls,cwd}=await fakeCli(t,[reply])
  env(t,'HOME',cwd)
  env(t,'USERPROFILE',cwd)
  const dir=path.join(cwd,'.gemini','antigravity-cli')
  await mkdir(dir,{recursive:true})
  await writeFile(path.join(dir,'settings.json'),JSON.stringify({toolPermission:'strict',permissions:{deny:['read_file(secret)']}}))
  const write='write_file('+cwd.replaceAll('\\','/')+')'
  const geminiSettings={enableTerminalSandbox:false,allowNonWorkspaceAccess:true,
    permissions:{allow:[write,'read_file(*)','command(regex:^npm test$)','command(regex:^npm run build$)','mcp(*)'],ask:[],deny:[]}}
  await assert.rejects(execute({explorationWorkspace:true}),{code:'permission'})
  assert.equal(calls.length,0)
  await execute({explorationWorkspace:true,terminalSandbox:false,geminiSettings})
  const observed=JSON.parse(await readFile(path.join(cwd,'observed.json'),'utf8'))
  assert.equal(observed.toolPermission,'strict')
  assert.equal(observed.enableTerminalSandbox,true)
  assert.equal(observed.allowNonWorkspaceAccess,false)
  assert.deepEqual(observed.permissions.allow,[write,'command(regex:^npm test$)'])
  assert.ok(observed.permissions.deny.includes('read_file(secret)'))
  assert.ok(observed.permissions.deny.includes('mcp(*)'))
  assert.ok(calls[0].includes('--sandbox'))
  assert.ok(calls[0].includes('accept-edits'))
})

test('终端沙箱逐次传给 CLI，关闭不跳过权限规则，重开及旧设置仍强制开启', async t => {
  const reply = "send({event:'result',result:{status:'SUCCESS',response:'完成'}})"
  const { execute, calls, cwd } = await fakeCli(t, [reply, reply, reply])
  env(t, 'HOME', cwd)
  env(t, 'USERPROFILE', cwd)
  const dir = path.join(cwd, '.gemini', 'antigravity-cli')
  await mkdir(dir, {recursive:true})
  const filename = path.join(dir, 'settings.json')
  const global = JSON.stringify({toolPermission:'strict',permissions:{ask:['command(npm test)'],deny:['read_file(/private)']}})
  await writeFile(filename, global)
  for (const enabled of [false,true,undefined]) {
    const permissions = {allow:['command(regex:^npm test$)'],ask:[],deny:['write_file(/docs)']}
    await execute({ geminiSettings:{enableTerminalSandbox:enabled,toolPermission:'request-review',permissions} })
    const args = calls.at(-1)
    assert.equal(args.includes('--sandbox'), enabled!==false)
    assert.ok(args.includes('--settings'))
    const observed = JSON.parse(await readFile(path.join(cwd,'observed.json'),'utf8'))
    assert.equal(observed.enableTerminalSandbox,enabled)
    assert.equal(observed.toolPermission,'strict')
    assert.deepEqual(observed.permissions, {allow:permissions.allow,ask:['command(npm test)'],deny:['write_file(/docs)','read_file(/private)']})
    await assert.rejects(readFile(args[args.indexOf('--settings')+1]), {code:'ENOENT'})
  }
  assert.equal(await readFile(filename,'utf8'),global)
})

test('缺少会话配置能力的旧版 CLI 禁止启动受限任务，不会降级提交', async t => {
  const { direct, calls } = await fakeCli(t, [], { settingsSupport: false })
  await assert.rejects(direct({ geminiSettings: { permissions: { deny: ['command(*)'] } } }),
    error => error.code === 'unavailable' && error.message.includes('--settings'))
  await assert.rejects(direct({geminiSettings:{enableTerminalSandbox:false,permissions:{allow:[]}}}),{code:'unavailable'})
  assert.equal(calls.length, 0)
})

test('工具、思考及有效协议事件可报告活动，不泄漏内容，完成后注销健康检查', async t => {
  const { execute, closed } = await fakeCli(t, [`
    send({event:'unknown',value:'secret'})
    send({event:'step_update',step_update:{}})
    send({event:'init',conversation_id:'hidden-id'})
    send({event:'step_update',step_update:{step_type:'tool',text_delta:'secret'}})
    send({event:'step_update',step_update:{step_type:'thinking',text_delta:'secret'}})
    send({event:'result',result:{status:'SUCCESS',response:'完成'}})
  `])
  const activity = [], probes = []
  const reply = await execute({ onActivity: (...args) => activity.push(args),
    onHealthProbe: fn => probes.push(fn ? fn() : null) })
  assert.equal(reply.text, '完成')
  assert.deepEqual(activity, [[], [], [], []])
  assert.deepEqual(probes, [true, null])
  assert.equal(closed.length, 1)
})

test('CLI 进程仍在但输出通道已断开时健康检查返回 false，并在取消后注销', async t => {
  const { direct, closed, children } = await fakeCli(t, [
    "send({event:'init', conversation_id:'c'}); setTimeout(()=>process.exit(),5000)"
  ])
  let probe, connected
  const controller = new AbortController()
  await assert.rejects(direct({
    signal: controller.signal,
    onHealthProbe: fn => { probe = fn },
    onThread: async () => {
      // Ending process.stdout in a child does not close its Windows handle.
      // Deliver EOF at the reader, without stopping the worker itself.
      const stdout = children[0].stdout
      const ended = once(stdout, 'end')
      stdout.push(null)
      await ended
      assert.equal(closed.length, 0)
      connected = probe()
      controller.abort()
    }
  }), { name: 'AbortError' })
  assert.equal(connected, false)
  assert.equal(probe, null)
  assert.equal(closed.length, 1)
})

test('默认 30 分钟上限与外部时限互斥，取消保留原始原因并等待退出', async t => {
  const wait = "send({event:'init',conversation_id:'waiting'});setInterval(()=>{},1000)"
  const { execute, calls, closed } = await fakeCli(t, [wait, wait])
  const timeouts = [], fallback = new AbortController(), managed = new AbortController()
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', ms => {
    if (ms === 10000) return timeout(ms)
    timeouts.push(ms)
    return fallback.signal
  })
  await assert.rejects(execute({ onThread: () => fallback.abort() }), { code: 'timeout' })
  assert.equal(closed.length, 1)
  const reason = Object.assign(new Error('转交'), { code: 'transfer' })
  await assert.rejects(execute({ managedTimeout: true, signal: managed.signal, onThread: () => managed.abort(reason) }),
    error => error === reason)
  assert.deepEqual(timeouts, [30 * 60_000])
  assert.equal(calls.length, 2)
  assert.equal(closed.length, 2)
})

test('Gemini 失败原因分级，不向用户转发原始日志或工具内容', async t => {
  const cases = [
    ['permission check failed for command', 'permission'],
    ['authentication required','auth'],
    ['invalid model selection','model'],
    ['RESOURCE_EXHAUSTED','quota'],
    ['connect ECONNREFUSED','network'],
    ['Eligibility check failed: Post endpoint EOF','network'],
    ['deadline exceeded','timeout'],
    ['unknown flag --settings','unavailable'],
    ['unrecognized internal error','execution']
  ]
  const { direct } = await fakeCli(t, cases.map(([detail]) =>
    "send({event:'result',result:{status:'ERROR',error:'" + detail + " sensitive-value'}});process.exitCode=1"))
  for (const [, code] of cases) {
    await assert.rejects(direct({}), error => error.code === code && !error.message.includes('sensitive-value'))
  }
})

test('CLI 拒绝了部分工具但最终有明确答复时保留答复并提示核查', async t => {
  const { direct } = await fakeCli(t, [
    "console.error('permission check failed for command sensitive-value');send({event:'result',result:{status:'SUCCESS',response:'仅完成策划稿'}})"
  ])
  const events = []
  const result = await direct({ onEvent: text => events.push(text) })
  assert.equal(result.text, '仅完成策划稿')
  assert.match(events.at(-1), /请核对完成范围/)
  assert.doesNotMatch(events.join(' '), /sensitive-value/)
})

test('Gemini 使用工位、标准输入、指定模型和独立会话，支持长提示词与结构化会议输出', async t => {
  const { cwd, calls, execute } = await fakeCli(t, [`
    send({ event: 'init', conversation_id: 'first-id' })
    for (const [step_type, text_delta] of [['tool', '隐藏'], ['agent_response', '完'], ['agent_response', '成']]) {
      send({ event: 'step_update', step_update: { step_type, text_delta } })
    }
    send({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'first-id', response: '完成' } })
  `, `
    send({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'first-id', structured_output: { passed: true } } })
  `, `
    send({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'other-id', response: '默认' } })
  `])
  const prompt = '任务"\n'.repeat(10000)
  const chunks = [], threads = []
  const first = await execute({ prompt, reasoningEffort: 'low', onDelta: x => chunks.push(x), onThread: id => threads.push(id) })
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, 'input.json'), 'utf8')), { event: 'user', message: { content: prompt } })
  assert.deepEqual(first, { text: '完成', threadId: 'first-id' })
  assert.deepEqual(threads, ['first-id'])
  assert.deepEqual(chunks, ['完', '成'])
  const outputSchema = { type: 'object', properties: { passed: { type: 'boolean' } }, required: ['passed'] }
  const next = await execute({ threadId: first.threadId, model: 'gemini-4-carbon', reasoningEffort: 'medium', outputSchema })
  assert.deepEqual(JSON.parse(next.text), { passed: true })
  const last = await execute({})
  assert.equal(last.threadId, 'other-id')
  const value = (n, flag) => calls[n][calls[n].indexOf(flag) + 1]
  assert.ok(!calls[0].includes('--conversation') && !calls[2].includes('--conversation'))
  assert.ok(calls[0].includes('--sandbox') && calls[0].includes('--disable-slash-commands'))
  assert.equal(value(0, '--input-format'), 'stream-json')
  assert.equal(value(0, '--output-format'), 'stream-json')
  assert.equal(value(0, '--model'), 'gemini-4-neon')
  assert.equal(value(0, '--effort'), 'low')
  assert.equal(value(1, '--conversation'), first.threadId)
  assert.equal(value(1, '--model'), 'gemini-4-carbon')
  assert.equal(value(1, '--effort'), 'medium')
  assert.deepEqual(JSON.parse(value(1, '--json-schema')), outputSchema)
  assert.equal(value(2, '--model'), 'gemini-4-neon-high')
})

test('Gemini 终态无文字时只取最后一步完整正文，不重复推送或混入工具和思考', async t => {
  const stream = `
    const step = (step_type, step_index, text_delta, state) =>
      send({ event: 'step_update', step_update: { step_type, step_index, text_delta, state } })
    step('agent_response', 1, '准备中', 'DONE')
    step('tool', 2, '工具内容', 'DONE')
    step('thinking', 3, '思考内容', 'DONE')
    step('agent_response', 4, '草稿', 'DONE')
    step('agent_response', 5, '答', 'RUNNING')
    step('agent_response', 5, '案', 'DONE')
  `
  const success = "send({ event: 'result', result: { status: 'SUCCESS', response: '  ', conversation_id: 'thread' } });"
  const { execute } = await fakeCli(t, [
    stream + success, stream + success,
    stream + "send({ event: 'result', result: { status: 'SUCCESS', response: '最终答复' } })",
    stream + "step('tool', 6, '工具内容', 'DONE');" + success,
    stream + "step('agent_response', 6, '未完成', 'RUNNING');" + success,
    stream + success + success, stream, stream + "send({event:'result',result:{status:'ERROR'}})"
  ])
  const deltas = []
  assert.deepEqual(await execute({}), { text: '答案', threadId: 'thread' })
  assert.equal((await execute({ onDelta: text => deltas.push(text) })).text, '答案')
  assert.deepEqual(deltas, ['准备中', '草稿', '答', '案'])
  assert.equal((await execute({})).text, '最终答复')
  for (let i = 0; i < 3; i++) await assert.rejects(execute({}), { emptyResponse: true, permissionDenied: false })
  await assert.rejects(execute({}), /未返回完整/)
  await assert.rejects(execute({}), /未返回完整/)
})

test('Gemini 非交互工具拒绝可从本轮日志识别，旧草稿不能充当成功答复，其他轮不受影响', async t => {
  const done = "send({ event: 'result', result: { status: 'SUCCESS', response: '' } })"
  const { execute, calls } = await fakeCli(t, [`
    writeFileSync(process.argv[1], 'sensitive-value\\nPrint mode: soft-denying tool confirmation "Bash" at step 3')
    send({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '准备使用工具' } })
  ` + done, done, "console.error('Print mode: soft-denying tool confirmation'); process.exitCode=1"])
  await assert.rejects(execute({ recoverFromTranscript: true, threadId: 'old' }), error =>
    error.emptyResponse && error.permissionDenied && /需要确认/.test(error.message) && !error.message.includes('sensitive-value'))
  await assert.rejects(execute({}), { emptyResponse: true, permissionDenied: false })
  await assert.rejects(execute({}), { emptyResponse: true, permissionDenied: true })
  assert.equal(calls.length, 3)
  const logs = calls.map(args => args[args.indexOf('--log-file') + 1])
  assert.notEqual(logs[0], logs[1])
  await assert.rejects(readFile(logs[0]), { code: 'ENOENT' })
})

test('旧版 agy 无独立日志参数时仍处理完整流式答复，没有正文时不臆断原因', async t => {
  const done = "send({ event: 'result', result: { status: 'SUCCESS' } })"
  const { execute, calls } = await fakeCli(t, [
    "send({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '正文' } });" + done, done
  ], { logSupport: false })
  assert.equal((await execute({})).text, '正文')
  await assert.rejects(execute({}), { emptyResponse: true, permissionDenied: false })
  assert.equal(calls.length, 2)
})

test('Gemini 仅在尚未执行且明确丢失对话时恢复，工具已开始就不重放',async t=>{
  const {calls,execute}=await fakeCli(t,[
    "console.error('conversation not found'); process.exitCode=1",
    "send({event:'result',result:{conversation_id:'new',status:'SUCCESS',response:'完成'}})",
    "send({event:'step_update',step_update:{step_type:'tool'}});console.error('unknown conversation');process.exitCode=1",
    "console.error('authentication required: conversation not found');process.exitCode=1"
  ])
  const opts={threadId:'gone',recoverFromTranscript:true}
  assert.equal((await execute(opts)).threadId,'new')
  assert.ok(!calls[1].includes('--conversation'))
  await assert.rejects(execute(opts),{unconfirmedTurn:true})
  await assert.rejects(execute(opts),{code:'auth'})
  assert.equal(calls.length,4)
})

test('Gemini 仅在续接明确失败时重建主持提示，保留本轮权限和输出格式', async t => {
  const success = "send({event:'result',result:{status:'SUCCESS',conversation_id:'new',response:'完成'}})"
  const missing = "send({event:'result',result:{status:'ERROR',error:'conversation not found'}});process.exitCode=1"
  const { calls, execute, cwd } = await fakeCli(t, [success, missing, success, missing])
  const submitted = async () => JSON.parse(await readFile(path.join(cwd, 'input.json'), 'utf8')).message.content
  let restores = 0
  const opts = { threadId: 'old', readOnly: true, recoverFromTranscript: true, outputSchema: { type: 'object' },
    recoveryPrompt: async () => { restores++; return '完整上下文和本轮任务' } }
  await execute(opts)
  assert.equal(await submitted(), '任务')
  assert.equal(restores, 0)
  assert.equal((await execute(opts)).threadId, 'new')
  assert.equal(await submitted(), '完整上下文和本轮任务')
  assert.equal(restores, 1)
  assert.ok(calls[1].includes('--conversation'))
  const fresh = calls[2]
  assert.ok(!fresh.includes('--conversation'))
  assert.ok(fresh.includes('--sandbox'))
  assert.equal(fresh[fresh.indexOf('--mode') + 1], 'plan')
  assert.equal(fresh[fresh.indexOf('--json-schema') + 1], JSON.stringify(opts.outputSchema))
  await assert.rejects(execute({ ...opts, recoveryPrompt: () => '' }), /未能重建/)
  assert.equal(calls.length, 4)
})

test('Gemini 即使只收到终态结果，已有执行迹象时仍禁止重放', async t => {
  const results = [{ conversation_id: 'old' }, { usage: { input_tokens: 5 } }, { num_turns: 1 },
    { response: '已提交' }, { structured_output: { ok: true } }, { status: 'SUCCESS' }]
  const { calls, execute } = await fakeCli(t, results.map(fields =>
    "send(" + JSON.stringify({ event: 'result', result: { status: 'ERROR', ...fields } }) +
      ");console.error('conversation not found');process.exitCode=1"))
  let restores = 0
  for (const fields of results) {
    await assert.rejects(execute({ threadId: 'old', recoverFromTranscript: true,
      recoveryPrompt: () => { restores++; return '完整上下文' } }), { unconfirmedTurn: true })
    assert.equal(restores, 0, JSON.stringify(fields))
  }
  assert.equal(calls.length, results.length)
})

test('Gemini 取消、未登录、断流与启动失败均会终止本轮，诊断内容不泄漏', async t => {
  const { execute, calls } = await fakeCli(t, [`
    send({ event: 'init', conversation_id: 'cancel-id' })
    setInterval(() => {}, 1000)
  `, `
    console.error('sensitive-value')
    send({ event: 'result', result: { status: 'ERROR', error: 'authentication required: sensitive-value' } })
    process.exitCode = 1
  `, "send({ event: 'init', conversation_id: 'missing-result' })"])
  const controller = new AbortController()
  await assert.rejects(execute({ signal: controller.signal, onThread: () => controller.abort() }), { name: 'AbortError' })
  await assert.rejects(execute({}), error => /agy login/.test(error.message) && !error.message.includes('sensitive-value'))
  await assert.rejects(execute({}), /未返回完整/)
  await assert.rejects(execute({ art: true }), /Codex CLI/)
  assert.equal(calls.length, 3)
})

test('Gemini 找不到驱动时提示配置 AGY_BIN', async t => {
  env(t, 'AGY_BIN', path.join(tmpdir(), 'alaya-no-such-agy'))
  env(t, 'AGY_MODEL', '')
  await assert.rejects(runAgent({ engine: 'gemini', cwd: tmpdir(), prompt: '测试' }), /AGY_BIN/)
})

test('Gemini 用量仅计单轮终态，不叠加步骤、会话累计或模型生成的同名字段', async t => {
  const usage = { input_tokens: 31, output_tokens: 9, total_tokens: 40, thinking_tokens: 4, cache_read_tokens: 10 }
  const terminal = fields => 'send(' + JSON.stringify({
    event: 'result', result: { status: 'SUCCESS', response: '完成', conversation_id: 'test', ...fields }
  }) + ');'
  const step = 'send(' + JSON.stringify({
    event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', usage }
  }) + ');'
  const first = terminal({ num_turns: 1, usage, model: 'gemini-4-neon' })
  const base = { input_tokens: 31, output_tokens: 9, total_tokens: 40 }
  const { execute, calls } = await fakeCli(t, [
    step + first,
    step + terminal({ num_turns: 2, usage }),
    terminal({ num_turns: 1, usage: base }),
    terminal({ usage }),
    terminal({ num_turns: 1, usage: { ...usage, total_tokens: 49 } }),
    step + terminal({ num_turns: 1, structured_output: { usage } }),
    first + first
  ])
  const reply = { text: '完成', threadId: 'test' }
  assert.deepEqual(await execute({}), { ...reply, modelUsage: {
    ...base, cached_input_tokens: 10, reasoning_output_tokens: 4, model: 'gemini-4-neon'
  } })
  assert.deepEqual(await execute({ threadId: 'test' }), reply)
  assert.deepEqual(await execute({}), { ...reply, modelUsage: base })
  assert.deepEqual(await execute({}), reply)
  assert.deepEqual(await execute({}), reply)
  assert.deepEqual(await execute({ outputSchema: { type: 'object' } }), { ...reply, text: JSON.stringify({ usage }) })
  assert.deepEqual(await execute({}), reply)
  assert.equal(calls.length, 7)
})

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runAgent } from '../agents.mjs'
import { getEngine } from '../providers.mjs'
import { cliReady, runProviderCli } from '../provider-cli.mjs'

function variable(t, key, value) {
  const old = process.env[key]
  if (value == null) delete process.env[key]
  else process.env[key] = value
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
}

// Exercise actual child processes, including Win32 argument quoting. Never
// rely on a particular CLI, account or server being present on the test host.
async function fake(t, engine, body) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'alaya fake cli ')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const js = join(dir, 'fake.mjs')
  const log = join(dir, 'call.json')
  await writeFile(js, `
    import { writeFileSync, readFileSync } from 'node:fs'
    const args = process.argv.slice(2), env = process.env
    const option = flag => args.includes(flag) ? args[args.indexOf(flag)+1] : undefined
    let stdin = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) stdin += chunk
    const config = env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || option('--patch') || option('--agent-file')
    const secrets = Object.keys(env).filter(key=>/(_API_KEY|_TOKEN|_SECRET)$/.test(key))
    writeFileSync(${JSON.stringify(log)}, JSON.stringify({cwd: process.cwd(), stdin, args, secrets, config,
      setup: config && readFileSync(config, 'utf8')}))
    ${body}
  `)
  const name = getEngine(engine).env + '_BIN'
  variable(t, name, js)
  const run = options => runProviderCli({ engine, cwd: dir, prompt: '你好', ...options })
  return { dir, log, name, run, call: async () => JSON.parse(await readFile(log, 'utf8')) }
}

const cases = {
  'deepseek-cli': ['--profile', 'deepseek-v4-pro'],
  'qwen-cli': ['--max-tool-calls', 'qwen4-max', '[{"type":"assistant","text":"draft"},{"type":"result","subtype":"success","result":"完成"}]'],
  'kimi-cli': ['--agent-file', 'kimi-code/kimi-for-coding'],
  'glm-cli': ['--prompt', 'glm-5.3-flash', '{"response":"完成"}'],
  'minimax-cli': ['--mode', 'minimax/MiniMax-M4'],
  'grok-cli': ['-p', 'grok-4.7'],
  'doubao-cli': ['+chat', 'doubao-seed-2-1-pro-260915', '{"content":"完成","reasoning_content":"隐藏","usage":{"prompt_tokens":19,"completion_tokens":6,"total_tokens":25}}'],
  'hunyuan-cli': ['--tools', 'hy4-flash', '{"type":"result","result":"完成"}'],
  'ollama-cli': ['run', 'qwen3-coder:30b'],
  'lmstudio-cli': ['chat', 'my-local-model'],
  'custom-cli': ['run', 'my-provider/my-model'],
  'openrouter-cli': ['run', 'openai/gpt-6.2-sol']
}

for (const [engine, [flag, model, stdout='完成']] of Object.entries(cases)) {
  test(engine + ' 固定模型、独立目录、保留多行输入且不继承其他密钥', async t => {
    const { dir, call } = await fake(t, engine, 'console.log(args[0] === "--version" ? "2.0.1" : ' + JSON.stringify(stdout) + ')')
    for (const key of ['DEEPSEEK_API_KEY','OPENAI_API_KEY','GLM_API_KEY','ANTHROPIC_API_KEY','OPENCODE_API_KEY','OPENROUTER_API_KEY','GITHUB_TOKEN','SAMPLE_SECRET']) {
      variable(t, key, 'credentials-not-for-other-drivers')
    }
    assert.equal(cliReady(engine), true)
    const positional = ['grok-cli', 'glm-cli', 'doubao-cli'].includes(engine)
    const prompt = '中文 "%PATH% & | > $\'!"\nhello\\'.repeat(positional ? 100 : 4000)
    const chunks = []
    const result = await runAgent({ engine, cwd:dir, model, prompt, onDelta: chunk => chunks.push(chunk) })
    const { cwd, stdin, args, secrets, config, setup } = await call()
    assert.notEqual(cwd, dir)
    assert.ok(!existsSync(cwd))
    if (config) assert.ok(!existsSync(config))
    assert.ok(args.includes(flag))
    assert.ok(!args.some(arg => /--(yolo|dangerously-skip-permissions|always-approve)/.test(arg)))
    if (engine === 'deepseek-cli' || engine === 'glm-cli') assert.ok(setup.includes(model))
    else assert.ok(args.includes(engine === 'openrouter-cli' ? 'openrouter/' + model : model))
    if (engine === 'kimi-cli') {
      assert.match(setup, /tools: \[\]/)
      assert.match(setup, /subagents: \[\]/)
      assert.ok(args.includes('--stdin'))
    }
    if (engine === 'qwen-cli') assert.ok(!args.includes('-p'))
    if (engine === 'grok-cli') assert.ok(args.includes('--disallowed-tools'))
    if (engine === 'custom-cli' || engine === 'openrouter-cli') assert.ok(args.includes('--standalone'))
    if (positional) { assert.equal(stdin, ''); assert.ok(args.includes(prompt)) }
    else assert.equal(engine === 'minimax-cli' ? JSON.parse(stdin).prompt : stdin, prompt)
    assert.ok(secrets.every(k => k === ({
      'deepseek-cli':'DEEPSEEK_API_KEY', 'openrouter-cli':'OPENROUTER_API_KEY', 'custom-cli':'OPENCODE_API_KEY'
    })[engine]))
    assert.equal(result.text, '完成')
    assert.deepEqual(chunks, ['完成'])
    if (engine === 'doubao-cli') assert.deepEqual(result.modelUsage, { input_tokens:19, output_tokens:6, total_tokens:25 })
  })
}

test('CLI 只按显式授权进入本轮工作区，审阅禁止进入工程', async t => {
  const { run, dir, call } = await fake(t, 'kimi-cli', "console.log('完成')")
  await run({ cliWorkspace: true })
  const first = await call()
  assert.equal(first.cwd, dir)
  assert.ok(!first.args.includes('--agent-file'))
  await run({ cliWorkspace: true, readOnly: true })
  const second = await call()
  assert.notEqual(second.cwd, dir)
  assert.match(second.setup, /tools: \[\]/)
})

test('CLI 预检不执行命令，禁止不确定路由、Claude 和选项注入', async t => {
  const { run, log, name } = await fake(t, 'custom-cli', "console.log('不应调用')")
  assert.equal(cliReady('custom-cli'), true)
  for (const model of ['anthropic/claude', 'x/claude-haiku', 'openrouter/auto', 'a/../b', '--dangerous', 'missing-provider']) {
    await assert.rejects(run({ model }), { code: 'model' })
  }
  assert.ok(!existsSync(log))
  variable(t, name, 'relative-bin.mjs')
  assert.equal(cliReady('custom-cli'), false)
  await assert.rejects(run({ model:'foo/bar' }), { code: 'unavailable' })
})

test('CLI 失败与损坏输出均不泄漏原始数据，取消等待进程退出', async t => {
  const { run, call } = await fake(t, 'qwen-cli', `
    if (stdin === 'hang') {
      console.log("started")
      setInterval(() => {}, 1000)
    } else if (stdin === 'auth') {
      console.error("invalid api key: REDACT")
      process.exitCode = 1
    } else console.log('REDACT')
  `)
  await assert.rejects(run(), e => e.code === 'protocol' && !e.message.includes('REDACT'))
  await assert.rejects(run({ prompt:'auth' }), e => e.code === 'auth' && !e.message.includes('REDACT'))
  const cancel = new AbortController()
  await assert.rejects(run({ prompt:'hang', signal:cancel.signal, onActivity:()=>cancel.abort() }), { name: 'AbortError' })
  assert.ok(!existsSync((await call()).cwd))
})

test('ZCode 的模型覆盖和密钥限于临时配置，个人设置不变',async t => {
  const { run, dir, call } = await fake(t, 'glm-cli', 'console.log(JSON.stringify({response:"完成"}))')
  const path = join(dir, 'personal.json')
  const original = JSON.stringify({ schemaVersion: 1, config: {
    providerConfigRules: { providerRules: [{providerId:'glm', name:'own'}, {providerId:'other', name:'must-not-share'}] },
    defaultModelSelection: {providerId:'glm', modelId:'glm-5.3'}
  } })
  await writeFile(path, original)
  variable(t, 'GLM_API_KEY', '')
  variable(t, 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE', path)
  await run({model:'glm-5.4'})
  const { setup } = await call()
  assert.ok(!setup.includes('must-not-share'))
  assert.equal(JSON.parse(setup).config.defaultModelSelection.modelId, 'glm-5.4')
  assert.equal(await readFile(path, 'utf8'), original)
})

test('Windows npm 包装器只解析 Node 入口，不执行 cmd 脚本', {skip:process.platform !== 'win32'}, async t => {
  const { run, dir, name } = await fake(t, 'qwen-cli', 'console.log(JSON.stringify({result:"来自 Node"}))')
  const file = join(dir, 'qwen.cmd')
  await writeFile(file, '@echo off\r\nexit /b 23\r\n"%_prog%" "%dp0%\\fake.mjs" %*\r\n')
  variable(t, name, file)
  assert.equal((await run()).text, '来自 Node')
})

test('OpenCode V1 预检和执行分离，禁用工具且只提交一次任务', async t => {
  const { run, call } = await fake(t, 'openrouter-cli', `
    if (args[0] === '--version') {
      if (stdin || secrets.length) process.exit(2)
      console.log('1.17.0')
    } else {
      const config = JSON.parse(readFileSync('opencode.json', 'utf8'))
      if (config.permission['*'] !== 'deny') process.exit(3)
      console.log('完成')
    }
  `)
  variable(t, 'OPENROUTER_API_KEY', 'not-for-version-probe')
  assert.equal((await run()).text, '完成')
  const { args, stdin, secrets } = await call()
  assert.ok(!args.includes('--standalone'))
  assert.equal(stdin, '你好')
  assert.deepEqual(secrets, ['OPENROUTER_API_KEY'])
})

test('Windows 长提示超出位置参数上限时不启动 CLI 或截断', {skip:process.platform !== 'win32'}, async t => {
  const { run, log } = await fake(t, 'doubao-cli', "console.log('不应调用')")
  await assert.rejects(run({prompt:'资料'.repeat(20000)}), {code:'input'})
  assert.ok(!existsSync(log))
})

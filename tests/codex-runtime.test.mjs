import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { codexEnvironment } from '../models.mjs'
import { checkCodexRuntime, codexSandboxMode, codexSandboxStatus, createCodexTemp, isProvisioningFailure } from '../codex-runtime.mjs'

test('Codex replaces mixed-case temp aliases only in the child and removes nested scratch files', async t => {
  const parent = Object.freeze({ Temp: 'old', TMP: 'old', tmpdir: 'old', tMp: 'old', CODEX_HOME: 'profile', TEMP_DATA: 'keep' })
  const temp = createCodexTemp(parent)
  t.after(temp.cleanup)
  const path = temp.env.TEMP
  assert.equal(dirname(path), realpathSync.native(tmpdir()))
  assert.deepEqual(temp.env, { TEMP: path, TMP: path, TMPDIR: path, CODEX_HOME: 'profile', TEMP_DATA: 'keep' })
  mkdirSync(join(path, 'nested'))
  writeFileSync(join(path, 'nested', 'probe.txt'), 'test')
  await temp.cleanup()
  assert.equal(existsSync(path), false)
})

test('a replacement directory at a former Codex temp path is left intact', async t => {
  const temp = createCodexTemp({})
  const path = temp.env.TEMP
  const saved = path + '-saved'
  const marker = join(path, 'owner.txt')
  renameSync(path, saved)
  t.after(() => {
    if (existsSync(marker)) unlinkSync(marker)
    if (existsSync(path)) rmdirSync(path)
    rmdirSync(saved)
  })
  mkdirSync(path)
  temp.discardEmpty()
  assert.ok(existsSync(path))
  writeFileSync(marker, 'replacement')
  await temp.cleanup()
  assert.equal(readFileSync(marker, 'utf8'), 'replacement')
})

test('standalone Codex processes drop desktop registration without changing the parent or sandbox settings', () => {
  const keep = {
    CODEX_HOME: 'user-config', CODEX_BIN: 'codex.exe', CODEX_PERMISSION_PROFILE: 'managed',
    CODEX_SANDBOX_NETWORK_DISABLED: '1', CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY: 'installed-package',
    PATH: 'tools', SystemRoot: 'system'
  }
  const parent = Object.freeze({
    ...keep, CODEX_WINDOWS_REGISTERED_CORE: '1', codex_windows_registered_core: '1',
    CODEX_THREAD_ID: 'thread', CODEX_TOOL_CALL_ID: 'tool', CODEX_SESSION_ID: 'session',
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'desktop', CODEX_APP_TOOLS_PIPE_PATH: 'pipe',
    CODEX_MCP_PARENT_BINDING: 'binding', CODEX_MCP_PARENT_PID: '123', DEEPSEEK_API_KEY: 'private'
  })
  assert.deepEqual(codexEnvironment(parent), keep)
  assert.equal(parent.CODEX_WINDOWS_REGISTERED_CORE, '1')
})

test('the startup check runs a constant no-op inside the selected Windows sandbox in the actual work directory', async () => {
  const cwd = 'D:\\测试 项目\\Shared\\Workspace'
  for (const readOnly of [false,true]) {
    const calls = []
    const client = { async request(...args) { calls.push(args); return {exitCode:0} } }
    assert.equal(await checkCodexRuntime(client,cwd,readOnly),true)
    assert.equal(calls.length,1)
    const [[method,params,limit]] = calls
    assert.equal(method,'command/exec')
    assert.equal(params.cwd,cwd)
    assert.equal(params.sandboxPolicy.type,readOnly?'readOnly':'workspaceWrite')
    assert.equal(params.sandboxPolicy.networkAccess,false)
    assert.deepEqual(params.sandboxPolicy.writableRoots ?? [],[])
    assert.ok(win32.isAbsolute(params.command[0]))
    assert.equal(win32.basename(params.command[0]),'cmd.exe')
    assert.deepEqual(params.command.slice(1),['/d','/q','/c','exit 0'])
    assert.ok(params.timeoutMs>0 && limit>params.timeoutMs)
  }
})

test('Codex 的只读边界优先于员工开关，关闭时启动自检同步，失败时不替换权限', async () => {
  for (const [readOnly,enabled,mode,type] of [
    [false,undefined,'workspace-write','workspaceWrite'],
    [false,'false','workspace-write','workspaceWrite'],
    [false,false,'danger-full-access','dangerFullAccess'],
    [true,false,'read-only','readOnly']
  ]) {
    assert.equal(codexSandboxMode(readOnly,enabled),mode)
    const calls=[]
    const client={async request(method,params) {calls.push([method,params.sandboxPolicy]); return {exitCode:0}}}
    assert.equal(await checkCodexRuntime(client,'work',readOnly,enabled),true)
    assert.equal(calls.length,1)
    assert.equal(calls[0][0],'command/exec')
    assert.equal(calls[0][1].type,type)
    if(type==='dangerFullAccess') assert.deepEqual(calls[0][1],{type})
    else assert.equal(calls[0][1].networkAccess,false)
  }
  let attempts=0
  const failed={async request() {attempts++; throw new Error('private')}}
  await assert.rejects(checkCodexRuntime(failed,'work',false,false),{code:'unavailable'})
  assert.equal(attempts,1)
})

test('Codex 报告更严格的权限时据实显示，扩大权限或无法确认关闭时停止提交',()=>{
  assert.match(codexSandboxStatus('workspace-write','readOnly'),/只读沙箱/)
  assert.match(codexSandboxStatus('danger-full-access','workspaceWrite'),/已开启/)
  assert.match(codexSandboxStatus('workspace-write',undefined),/已请求开启/)
  for (const [mode,type] of [['danger-full-access',undefined],['read-only','workspaceWrite'],['workspace-write','dangerFullAccess'],['read-only','dangerFullAccess']]) {
    assert.throws(()=>codexSandboxStatus(mode,type),{code:'permission'})
  }
})

test('startup checks tolerate a missing RPC only and never retry with expanded permissions', async () => {
  const legacy = { async request() { throw Object.assign(new Error('unknown method'),{rpcCode:-32601}) } }
  assert.equal(await checkCodexRuntime(legacy,'work',false),false)
  for (const failure of [{exitCode:1,stderr:'private'},undefined,new Error('private')]) {
    let count=0
    const client={ async request() {
      count++
      if (failure instanceof Error) throw failure
      return failure
    } }
    await assert.rejects(checkCodexRuntime(client,'work',false),err=>{
      assert.equal(err.code,'CODEX_RUNTIME_UNAVAILABLE')
      assert.doesNotMatch(err.message,/private/)
      return true
    })
    assert.equal(count,1)
  }
  assert.equal(isProvisioningFailure('windows sandbox: APP runtime provisioning service is unavailable'),true)
  assert.equal(isProvisioningFailure('Build failed: Compiler error'),false)
})

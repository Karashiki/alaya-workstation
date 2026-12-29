import { lstatSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs'
import { lstat, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Windows sandbox setup grants access to the child process's temp directory.
// Give each app-server a small, independent root before its first command.
// The caller supplies an already sanitized environment, never process.env.
export function createCodexTemp(environment) {
  let name, root, owner
  try {
    const base = tmpdir()
    if (!isAbsolute(base)) throw new Error('Invalid system temporary directory')
    // Canonicalize short Windows paths such as ADMINI~1 before creating the leaf.
    root = realpathSync.native(base)
    name = mkdtempSync(join(root, 'alaya-codex-'))
    owner = lstatSync(name, { bigint: true })
    if (!owner.isDirectory() || owner.isSymbolicLink() || dirname(name) !== root ||
        relative(name, realpathSync.native(name))) throw new Error('Unexpected temporary directory')
  } catch (cause) {
    throw new Error('无法创建 Codex 独立临时目录，请检查系统临时目录和可用磁盘空间。', { cause })
  }
  const env = { ...environment }
  // On Windows Node passes only the first case-insensitive spelling.
  for (const key of Object.keys(env)) if (/^(?:temp|tmp|tmpdir)$/i.test(key)) delete env[key]
  env.TEMP = env.TMP = env.TMPDIR = name

  function owned(info) {
    return info.isDirectory() && !info.isSymbolicLink() && info.dev === owner.dev &&
      info.ino === owner.ino && info.birthtimeNs === owner.birthtimeNs
  }
  // No process was started. Only remove the empty directory we just created.
  function discardEmpty() {
    try {
      if (owned(lstatSync(name, { bigint: true })) && !relative(name, realpathSync.native(name))) rmdirSync(name)
    } catch { /* Keep anything whose ownership changed. */ }
  }
  async function cleanup() {
    // Recheck identity on every attempt. Never sweep other clients' folders
    // or turn a locked temp file into a failed (and possibly repeated) turn.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        if (!owned(await lstat(name, { bigint: true })) || relative(name, await realpath(name))) return
        await rm(name, { recursive: true })
        return
      } catch (error) {
        if (attempt === 3 || !['EBUSY','EPERM','EACCES','ENOTEMPTY'].includes(error.code)) return
        await delay(100 * (attempt + 1))
      }
    }
  }
  return { env, cleanup, discardEmpty }
}

export function isProvisioningFailure(text) {
  return /app runtime provisioning service is unavailable/i.test(String(text ?? ''))
}

export function runtimeUnavailable(cause) {
  return Object.assign(new Error('Codex 的 Windows 沙箱无法启动执行进程。', { cause }), {
    code: 'CODEX_RUNTIME_UNAVAILABLE'
  })
}

// Read-only decisions cannot inherit a production worker's expanded access.
export function codexSandboxMode(readOnly, terminalSandbox) {
  return readOnly ? 'read-only' : terminalSandbox === false ? 'danger-full-access' : 'workspace-write'
}

// Local trust rules can narrow access. Do not override the effective policy
// at turn/start, or submit a turn if the CLI returned a wider policy.
export function codexSandboxStatus(mode, type) {
  if (type === 'readOnly') return 'Codex 本轮使用只读沙箱'
  if (mode !== 'read-only' && type === 'workspaceWrite') return 'Codex 本轮终端沙箱已开启，允许工作区写入'
  if (mode === 'danger-full-access' && type === 'dangerFullAccess') return 'Codex 本轮终端沙箱已关闭，可访问项目外文件和网络'
  // Older CLIs may omit the policy in the reply. Distinguish requested and confirmed modes.
  if (!type && mode !== 'danger-full-access') return mode === 'read-only' ? 'Codex 本轮已请求只读沙箱' : 'Codex 本轮已请求开启终端沙箱'
  throw Object.assign(new Error('Codex 返回的沙箱权限与本轮设置不符，已停止提交任务。'), { code: 'permission' })
}

// Probe the same app-server and working directory that will run the turn.
// No profile/AutoRun scripts, files, model request or additional access.
export async function checkCodexRuntime(client, cwd, readOnly, terminalSandbox = true) {
  const shell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  const mode = codexSandboxMode(readOnly, terminalSandbox)
  const sandboxPolicy = mode === 'danger-full-access' ? { type: 'dangerFullAccess' }
    : mode === 'read-only' ? { type: 'readOnly', networkAccess: false }
    : { type: 'workspaceWrite', writableRoots: [], networkAccess: false }
  const failure = cause => mode === 'danger-full-access'
    ? Object.assign(new Error('Codex 无法启动 Windows 执行进程。', { cause }), { code: 'unavailable' })
    : runtimeUnavailable(cause)
  let result
  try {
    result = await client.request('command/exec', {
      command: [shell, '/d', '/q', '/c', 'exit 0'], cwd, sandboxPolicy, timeoutMs: 10000
    }, 15000)
  } catch (error) {
    // Older app-servers may lack this RPC. Never retry using a weaker sandbox.
    if (error.rpcCode === -32601) return false
    throw failure(error)
  }
  if (result?.exitCode !== 0) throw failure()
  return true
}

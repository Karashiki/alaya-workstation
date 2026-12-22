import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const windows = process.platform === 'win32';
// On other platforms this is local storage only. Base64 provides no encryption.
const prefix = windows ? 'dpapi:v1:' : 'local-base64:v1:';
const readError = '无法读取已保存的 API Key，请重新输入并保存。';

function validBase64(value) {
  return Boolean(value) && Buffer.from(value, 'base64').toString('base64') === value;
}

function dpapi(method, input) {
  // Only the fixed operation goes into the command. Base64 over the pipes
  // keeps arbitrary UTF-8 data independent of the Windows console code page.
  // The v1 DPAPI entropy is part of the storage format. Changing it would
  // invalidate existing credentials, pairing secrets and the publisher key.
  const command = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $purpose = [Text.Encoding]::UTF8.GetBytes('Sworld-Studio/DeepSeek/v1')
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $result = [Security.Cryptography.ProtectedData]::${method}($bytes, $purpose, $scope)
    [Console]::Out.Write([Convert]::ToBase64String($result))
  `;
  try {
    const systemRoot = process.env.SystemRoot;
    const exe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', command], {
      input, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 128 * 1024,
      cwd: systemRoot, env: { SystemRoot: systemRoot, WINDIR: systemRoot, USERPROFILE: process.env.USERPROFILE }
    });
    if (result.status === 0 && !result.error && validBase64(result.stdout)) return result.stdout;
  } catch { /* Never forward subprocess diagnostics or input to the client. */ }
  throw new Error(method === 'Protect' ? 'Windows 无法安全保存 API Key，请检查当前账户和 PowerShell。' : readError);
}

export function protectSecret(plaintext) {
  if (typeof plaintext !== 'string' || !plaintext) throw new Error('请输入 API Key。');
  const input = Buffer.from(plaintext, 'utf8').toString('base64');
  return prefix + (windows ? dpapi('Protect', input) : input);
}

export function revealSecret(stored) {
  if (typeof stored !== 'string' || !stored.startsWith(prefix)) throw new Error(readError);
  const input = stored.slice(prefix.length);
  if (!validBase64(input)) throw new Error(readError);
  const bytes = Buffer.from(windows ? dpapi('Unprotect', input) : input, 'base64');
  if (!isUtf8(bytes) || !bytes.length) throw new Error(readError);
  return bytes.toString('utf8');
}

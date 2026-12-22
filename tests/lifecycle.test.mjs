import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const serverEntry = fileURLToPath(new URL('../server.mjs', import.meta.url));
const localAddress = /http:\/\/(?:localhost|127\.0\.0\.1):\d+\/?/;

function options(dataDir) {
  return {
    windowsHide: true,
    env: { ...process.env, ALAYA_DATA_DIR: dataDir, ALAYA_PORT: '0' }
  };
}

function command(dataDir, ...args) {
  const result = spawnSync(process.execPath, [serverEntry, ...args], {
    ...options(dataDir), encoding: 'utf8', timeout: 12000, killSignal: 'SIGKILL'
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

async function start(dataDir, children) {
  const child = spawn(process.execPath, [serverEntry], {
    ...options(dataDir), stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  children.push({ child, closed });
  let output = '';
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No startup address: ' + output)), 12000);
    child.once('error', reject);
    closed.then(code => {
      clearTimeout(timer);
      reject(new Error('Server exited during startup (' + code + '): ' + output));
    });
    child.stderr.setEncoding('utf8').on('data', text => { output += text; });
    child.stdout.setEncoding('utf8').on('data', text => {
      output += text;
      const url = output.match(localAddress)?.[0];
      if (url) {
        clearTimeout(timer);
        resolve(new URL(url).origin);
      }
    });
  });
  return { address, closed };
}

async function firstProject(address) {
  const result = await fetch(address + '/api/state', { signal: AbortSignal.timeout(5000) });
  assert.equal(result.status, 200);
  return (await result.json()).projects[0]?.id;
}

async function createProject(address, name) {
  assert.equal(await firstProject(address), undefined);
  const response = await fetch(address + '/api/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'project.create', name, pm:{name:'项目经理',engine:'codex'} }), signal: AbortSignal.timeout(5000)
  });
  assert.equal(response.status, 200);
  const project = await response.json();
  assert.ok(project.id);
  return project.id;
}

async function assertStopped(server) {
  const code = await Promise.race([server.closed, delay(5000, 'still running', { ref: false })]);
  assert.equal(code, 0, 'The intended server process must stop cleanly');
}

test('console address, repeat start and stop, immediate restart, and isolated data directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'alaya-lifecycle-'));
  const a = join(root, '工作站 A'), b = join(root, '工作站 B');
  const children = [];
  try {
    const first = await start(a, children);
    const project = await createProject(first.address, '测试 A');
    const second = await start(b, children);
    assert.notEqual(second.address, first.address);
    const otherProject = await createProject(second.address, '测试 B');
    assert.notEqual(otherProject, project);

    const duplicateOutput = command(a);
    assert.equal(new URL(duplicateOutput.match(localAddress)?.[0]).origin, first.address);
    assert.equal(await firstProject(first.address), project);

    command(a, '--stop');
    // A successful stop means the data-directory lock is already released.
    const restarted = await start(a, children);
    assert.equal(await firstProject(restarted.address), project);
    await assertStopped(first);
    command(a, '--stop');
    await assertStopped(restarted);
    command(a, '--stop');

    assert.equal(await firstProject(second.address), otherProject);
    command(b, '--stop');
    await assertStopped(second);
  } finally {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.all(children.map(({ closed }) => closed));
    await rm(root, { recursive: true, force: true });
  }
});

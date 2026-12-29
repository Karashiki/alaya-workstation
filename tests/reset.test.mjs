import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runWorkstation } from '../lifecycle.mjs';
import { createStore } from '../store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'alaya reset 测试-'));
  t.after(() => {
    assert.equal(realpathSync.native(root), root);
    rmSync(root, { recursive: true, force: true });
  });
  for (const file of ['reset.mjs', 'store.mjs', 'explorations.mjs', 'undo-history.mjs', 'versions.mjs', 'lifecycle.mjs', '恢复初始化.bat']) {
    copyFileSync(new URL('../' + file, import.meta.url), join(root, file));
  }
  const env = { ...process.env };
  delete env.ALAYA_DATA_DIR;
  delete env.SWORLD_DATA_DIR;
  function reset(answer, batch = false, ...options) {
    const [cmd, ...args] = batch && process.platform === 'win32'
      ? ['cmd.exe', '/d', '/c', '恢复初始化.bat'] : [process.execPath, ...options, 'reset.mjs'];
    return new Promise((resolve, reject) => {
      const child = execFile(cmd, args, { cwd: root, env, windowsHide: true, timeout: 30000 }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
      child.stdin.end(answer + '\n');
    });
  }
  return { root, dir: join(root, '.studio'), backups: join(root, '.studio-backups'), reset };
}

test('reset needs explicit confirmation, stops the target server and preserves a restorable copy', async t => {
  const { root, dir, backups, reset } = fixture(t);
  const config = join(root, '.env');
  writeFileSync(config, 'SWORLD_DATA_DIR=.studio');
  const store = createStore(dir);
  const project = store.createProject('保留测试');
  writeFileSync(join(store.projectDir(project.id), '交付.txt'), '原文件');
  let stopped = false;
  const server = createServer();
  await runWorkstation({ dir, port: 0, open: () => ({ server, async close() {
    await new Promise(resolve => server.close(resolve));
    store.close();
    stopped = true;
  } }) });
  try {
    assert.match(await reset(''), /已取消/);
    assert.equal(stopped, false);
    assert.equal(existsSync(backups), false);
    assert.match(await reset('y', true), /已备份至/);
    assert.equal(stopped, true);
    assert.equal(existsSync(dir), false);
    assert.equal(readFileSync(config, 'utf8'), 'SWORLD_DATA_DIR=.studio');
    const entries = readdirSync(backups);
    assert.equal(entries.length, 1);
    const archived = createStore(join(backups, entries[0]));
    try {
      assert.deepEqual(archived.get('projects', project.id), project);
      assert.equal(readFileSync(join(archived.projectDir(project.id), '交付.txt'), 'utf8'), '原文件');
    } finally { archived.close(); }
    assert.match(await reset('Y'), /没有工作站数据/);
    assert.deepEqual(readdirSync(backups), entries);
  } finally {
    if (!stopped) await runWorkstation({ dir, stopOnly: true });
  }
});

test('reset archives only registered default Projects folders and preserves all other files', async t => {
  const { root, dir, backups, reset } = fixture(t);
  const projects = join(root, 'Projects'), custom = join(root, 'custom');
  const store = createStore(dir);
  const first = store.createProject('默认项目');
  const second = store.createProject('默认项目二');
  const external = store.createProject('自定义', custom);
  const incomplete = store.add('projects', { name: '未指定位置' });
  store.add('projects', { name: '尚无目录', baseDir: '' });
  store.close();

  const unknown = randomUUID();
  for (const id of [first.id, second.id, external.id, incomplete.id, unknown]) {
    mkdirSync(join(projects, id), { recursive: true });
    writeFileSync(join(projects, id, '稿件.txt'), id);
  }
  writeFileSync(join(custom, external.id, '资料.txt'), '保留');
  writeFileSync(join(projects, '笔记.txt'), '其他文件');
  assert.match(await reset('N'), /已取消/);
  assert.ok(existsSync(join(projects, first.id, '稿件.txt')));
  assert.match(await reset('Y'), /已备份至/);
  const archived = join(backups, readdirSync(backups)[0]);
  assert.deepEqual(readdirSync(join(archived, 'Projects')).sort(), [first.id, second.id].sort());
  for (const id of [first.id, second.id]) {
    assert.equal(existsSync(join(projects, id)), false);
    assert.equal(readFileSync(join(archived, 'Projects', id, '稿件.txt'), 'utf8'), id);
  }
  for (const id of [external.id, incomplete.id, unknown]) {
    assert.equal(readFileSync(join(projects, id, '稿件.txt'), 'utf8'), id);
  }
  assert.equal(readFileSync(join(custom, external.id, '资料.txt'), 'utf8'), '保留');
  assert.equal(readFileSync(join(projects, '笔记.txt'), 'utf8'), '其他文件');
});

test('reset refuses a conflicting staging directory without overwriting either project', async t => {
  const { root, dir, reset } = fixture(t);
  const store = createStore(dir);
  const { id } = store.createProject('文件冲突');
  store.close();
  mkdirSync(join(dir, 'Projects', id), { recursive: true });
  writeFileSync(join(dir, 'Projects', id, '记录.txt'), '已存在');
  writeFileSync(join(root, 'Projects', id, '记录.txt'), '项目文件');
  await assert.rejects(reset('Y'), /不能覆盖/);
  assert.equal(readFileSync(join(dir, 'Projects', id, '记录.txt'), 'utf8'), '已存在');
  assert.equal(readFileSync(join(root, 'Projects', id, '记录.txt'), 'utf8'), '项目文件');
});

test('a failed final rename returns already staged projects to their original locations', async t => {
  const { root, dir, backups, reset } = fixture(t);
  const store = createStore(dir);
  const ids = [1, 2].map(n => store.createProject('项目' + n).id);
  store.close();
  for (const id of ids) {
    writeFileSync(join(root, 'Projects', id, '原稿.txt'), id);
  }
  writeFileSync(join(root, 'fail.mjs'), `
    import fs from 'node:fs';
    import { basename } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (basename(src) === '.studio') throw new Error('模拟归档失败');
      rename(src, dst);
    };
    syncBuiltinESMExports();
  `);
  await assert.rejects(reset('Y', false, '--import', './fail.mjs'), /模拟归档失败/);
  for (const id of ids) assert.equal(readFileSync(join(root, 'Projects', id, '原稿.txt'), 'utf8'), id);
  assert.equal(existsSync(join(dir, 'Projects')), false);
  assert.ok(existsSync(join(dir, 'studio.sqlite')));
  assert.deepEqual(readdirSync(backups), []);
});

test('a custom project under a default project prevents an ambiguous move', async t => {
  const { root, dir, reset } = fixture(t);
  const store = createStore(dir);
  const parent = store.createProject('默认项目');
  const baseDir = join(root, 'Projects', parent.id, 'custom');
  const nested = store.add('projects', { name: '自定义', baseDir });
  store.close();
  mkdirSync(join(baseDir, nested.id), { recursive: true });
  await assert.rejects(reset('Y'), /自定义项目位置位于待归档目录内/);
  assert.ok(existsSync(join(baseDir, nested.id)));
  assert.ok(existsSync(join(dir, 'studio.sqlite')));
});

test('reset refuses custom data directories and unrelated files', async t => {
  const { root, dir, backups, reset } = fixture(t);
  const other = join(root, 'other');
  createStore(other).close();
  for (const option of ['ALAYA_DATA_DIR','SWORLD_DATA_DIR']) {
    writeFileSync(join(root, '.env'), option+'=other');
    await assert.rejects(reset('Y'), /自定义 ALAYA_DATA_DIR/);
  }
  assert.ok(existsSync(join(other, 'studio.sqlite')));
  writeFileSync(join(root, '.env'), '');
  mkdirSync(dir);
  writeFileSync(join(dir, '保留.txt'), '原文件');
  await assert.rejects(reset('Y'), /无法确认工作站数据文件/);
  assert.equal(readFileSync(join(dir, '保留.txt'), 'utf8'), '原文件');
  assert.equal(existsSync(backups), false);
});

test('reset refuses directory junctions at both ends', async t => {
  const { root, dir, backups, reset } = fixture(t);
  const other = join(root, 'other');
  createStore(other).close();
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try { symlinkSync(other, dir, linkType); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接');
    throw error;
  }
  await assert.rejects(reset('Y'), /链接/);
  unlinkSync(dir);
  const store = createStore(dir);
  const project = store.add('projects', { name: '默认项目', baseDir: '' });
  store.close();
  symlinkSync(other, backups, linkType);
  await assert.rejects(reset('Y'), /链接/);
  unlinkSync(backups);
  symlinkSync(other, join(root, 'Projects'), linkType);
  await assert.rejects(reset('Y'), /链接/);
  unlinkSync(join(root, 'Projects'));
  mkdirSync(join(root, 'Projects'));
  symlinkSync(other, join(root, 'Projects', project.id), linkType);
  await assert.rejects(reset('Y'), /链接/);
  assert.ok(existsSync(join(dir, 'studio.sqlite')));
  assert.ok(existsSync(join(other, 'studio.sqlite')));
});

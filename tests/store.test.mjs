import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStore } from '../store.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'alaya-storage-'));
  const store = createStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const project = store.createProject('Alaya');
  const worker = store.createWorkspace(store.add('workers', { projectId: project.id, employeeNo:store.nextEmployeeNo() }));
  const directory = store.runDir({projectId:project.id, workerId:worker.id});
  const run = () => store.add('runs', { projectId: project.id, workerId: worker.id });
  return { store, root, project, worker, directory, run };
}

test('transactions, stable records and restart', t => {
  const { store, root, project } = fixture(t);
  assert.throws(() => store.tx(() => {
    store.patch('projects', project.id, { name: 'discarded' });
    store.tx(() => store.add('tasks', { projectId: project.id }));
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(store.get('projects', project.id).name, 'Alaya');
  assert.deepEqual(store.rows('tasks'), []);
  assert.throws(() => createStore(root), /已有工作站/);
  store.close();
  const reopened = createStore(root);
  try { assert.deepEqual(reopened.get('projects', project.id), project); }
  finally { reopened.close(); }
});

test('snapshots retain old bytes, deletion, nested HTML dependencies and revision identity', t => {
  const { store, directory, run } = fixture(t);
  const r1 = run();
  store.before(r1);
  mkdirSync(path.join(directory, 'site'));
  writeFileSync(path.join(directory, 'site', 'index.html'), '<img src="../cover.png">');
  writeFileSync(path.join(directory, 'cover.png'), 'first');
  const first = store.collect(r1);
  assert.equal(store.collect(r1).length, first.length);
  const html = first.find(a => a.kind === 'html');
  const cover = first.find(a => a.name === 'cover.png');
  assert.equal(readFileSync(store.preview(html.id, 'cover.png'), 'utf8'), 'first');
  assert.equal(store.relative(html.id, '../cover.png'), store.file(cover.id));
  assert.throws(() => store.relative(html.id, '../../outside.txt'));
  assert.throws(() => store.preview(html.id, '__proto__'));
  assert.throws(() => store.preview(html.id, 'site/file.txt:stream'));
  const r2 = run();
  store.before(r2);
  writeFileSync(path.join(directory, 'cover.png'), 'second');
  rmSync(path.join(directory, 'site', 'index.html'));
  const second = store.collect(r2);
  assert.equal(second.find(a => a.name === 'cover.png').change, 'modified');
  const removed = second.find(a => a.name === 'site/index.html');
  assert.equal(removed.change, 'deleted');
  assert.equal(readFileSync(store.relative(removed.id, '../cover.png'), 'utf8'), 'first');
  assert.equal(readFileSync(store.restore(removed.id), 'utf8'), '<img src="../cover.png">');
  assert.equal(readFileSync(store.restore(cover.id), 'utf8'), 'first');
  const restored = store.rows('artifacts').at(-1);
  assert.equal(restored.hash, cover.hash);
  assert.equal(restored.change, 'restored');
  assert.equal(restored.sourceArtifactId, cover.id);
  assert.equal(store.get('runs', restored.runId).kind, 'restore');
});

test('a separate server process cannot open the same store and a terminated owner releases the lock', t => {
  const { store, root } = fixture(t);
  const program = `import { createStore } from ${JSON.stringify(new URL('../store.mjs', import.meta.url).href)};
    const s = createStore(process.argv[1]); process.exit(0);`;
  const launch = () => spawnSync(process.execPath, ['--input-type=module', '-e', program, root], {
    timeout: 10000, encoding: 'utf8', windowsHide: true
  });
  const blocked = launch();
  assert.equal(blocked.status, 1, blocked.stderr || blocked.error?.message);
  assert.match(blocked.stderr, /已有工作站/);
  store.close();
  const success = launch();
  assert.equal(success.status, 0, success.stderr);
  const reopened = createStore(root);
  reopened.close();
});

test('worker handoff materializes only explicit same-project snapshots and skips unchanged inputs', t => {
  const { store, project, directory, run } = fixture(t);
  const source = run();
  store.before(source);
  writeFileSync(path.join(directory, 'brief.md'), 'v1');
  const [brief] = store.collect(source);
  writeFileSync(path.join(directory, 'brief.md'), 'v2');
  const target = store.createWorkspace(store.add('workers', { projectId: project.id, employeeNo:store.nextEmployeeNo() }));
  const [staged] = store.stage(target, [brief.id, brief.id]);
  assert.equal(readFileSync(staged, 'utf8'), 'v1');
  const next = store.add('runs', { workerId: target.id, projectId: project.id });
  store.before(next);
  assert.deepEqual(store.collect(next), []);
  assert.throws(() => store.stage({ id: target.id, projectId: 'other' }, [brief.id]));
  assert.throws(() => store.workerDir('..', target.id));
});

test('共享工程下载清单只读列出当前工程，不打包其他工位、交接附件和临时目录', t => {
  const { store, root, project, worker, directory } = fixture(t);
  const shared = path.join(project.workspace, 'Shared', 'Workspace');
  const scope = { projectId:project.id, workerId:worker.id, shared:true };
  assert.equal(store.sharedWorkspace(project.id), shared);
  assert.equal(store.runDir(scope), shared);
  assert.deepEqual(store.workspaceFiles(project.id), []);
  const other = store.createProject('另一个项目');
  assert.throws(() => store.runDir({ ...scope, projectId:other.id }), /不属于/);
  assert.throws(() => store.workspaceFiles('missing'), /项目不存在/);
  assert.throws(() => store.workspaceFiles('../other'), /编号/);
  writeFileSync(path.join(directory, 'private.md'), 'private');
  writeFileSync(path.join(project.workspace, 'Shared', 'draft.txt'), 'draft');
  writeFileSync(path.join(store.sharedWorkspace(other.id), 'other.md'), 'other');
  const expected = ['Assets/源文件.cs', 'Library/ordinary.txt', 'main.js'];
  for (const name of [...expected, '.inputs/id/draft.txt', '.alaya-tmp/scratch.txt', '.sworld-tmp/scratch.txt', '.git/HEAD',
    'nested/.svn/info', '.hg/state', 'node_modules/pkg/index.js', 'browser/Local State', 'browser/Default/Preferences']) {
    const filename = path.join(shared, name);
    mkdirSync(path.dirname(filename), { recursive:true });
    writeFileSync(filename, name);
  }
  const revision = store.revision();
  const files = store.workspaceFiles(project.id);
  assert.deepEqual(files.map(f => f.name).sort(), expected);
  for (const file of files) assert.equal(file.path, path.join(shared, file.name));
  fs.unlinkSync(path.join(shared, 'main.js'));
  assert.deepEqual(store.workspaceFiles(project.id).map(f => f.name).sort(), expected.slice(0, 2));
  assert.equal(store.revision(), revision);
  assert.deepEqual(fs.readdirSync(path.join(root, 'blobs')), []);
});

test('共享工程根目录缺失或被替换时拒绝列出，子目录中的链接和硬链接不进入清单', t => {
  const { store, root, project, worker } = fixture(t);
  const job = store.add('runs', { projectId:project.id, workerId:worker.id, shared:true });
  const game = store.runDir(job);
  fs.rmdirSync(game);
  assert.throws(() => store.workspaceFiles(project.id), /不存在/);
  assert.ok(!existsSync(game));
  writeFileSync(game, 'keep');
  assert.throws(() => store.workspaceFiles(project.id), /链接或文件/);
  assert.equal(readFileSync(game, 'utf8'), 'keep');
  fs.unlinkSync(game);
  mkdirSync(game);
  const external = path.join(root, 'outside');
  mkdirSync(external);
  writeFileSync(path.join(external, 'main.cs'), 'outside');
  const link = name => symlinkSync(external, name, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    fs.linkSync(path.join(external, 'main.cs'), path.join(game, 'hardlink.cs'));
    link(path.join(game, 'linked'));
  }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接'); throw error; }
  assert.deepEqual(store.workspaceFiles(project.id), []);
  fs.renameSync(game, path.join(root, 'saved'));
  link(game);
  assert.throws(() => store.runDir(job), /链接或文件/);
  assert.throws(() => store.workspaceFiles(project.id), /链接或文件/);
});

test('Unity 工程只忽略根目录缓存，快照与回滚保留 Assets、元数据、配置和包', t => {
  const { store, project, worker } = fixture(t);
  const next = () => store.add('runs', { projectId:project.id, workerId:worker.id, shared:true });
  const game = store.sharedWorkspace(project.id);
  const marker = path.join(game, 'ProjectSettings', 'ProjectVersion.txt');
  mkdirSync(path.dirname(marker));
  writeFileSync(marker, 'version');
  const caches = ['Library', 'Temp', 'Logs', 'obj', 'UserSettings'];
  for (const folder of caches) mkdirSync(path.join(game, folder));
  const sources = ['Assets/Library/main.cs', 'Assets/Library/main.cs.meta', 'Packages/manifest.json', 'ProjectSettings/ProjectSettings.asset'];
  const readdir = fs.readdirSync;
  const hook = t.mock.method(fs, 'readdirSync', (name, ...args) => {
    if (caches.includes(path.relative(game, name))) assert.fail('不应进入 Unity 缓存 ' + name);
    return readdir(name, ...args);
  });
  syncBuiltinESMExports();
  try {
    const job = next();
    store.before(job);
    for (const folder of caches) writeFileSync(path.join(game, folder, 'live.tmp'), 'editor');
    for (const name of sources) {
      mkdirSync(path.dirname(path.join(game, name)), { recursive:true });
      writeFileSync(path.join(game, name), 'first');
    }
    assert.deepEqual(store.collect(job).map(a => a.name).sort(), [...sources].sort());
    assert.deepEqual(store.workspaceFiles(project.id).map(f => f.name).sort(), [...sources, 'ProjectSettings/ProjectVersion.txt'].sort());
    const failed = next();
    store.before(failed);
    fs.unlinkSync(marker);
    writeFileSync(path.join(game, 'Temp', 'live.tmp'), 'changed');
    writeFileSync(path.join(game, sources[0]), 'partial');
    assert.deepEqual(store.rollbackRun(failed), { restored:2, removed:0, quarantined:0 });
    assert.equal(readFileSync(marker, 'utf8'), 'version');
    assert.equal(readFileSync(path.join(game, sources[0]), 'utf8'), 'first');
    assert.equal(readFileSync(path.join(game, 'Temp', 'live.tmp'), 'utf8'), 'changed');
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('初始化 Unity 时已纳入快照的同名目录仍可回滚，普通工程和私人工作区不忽略同名文件', t => {
  const { store, project, worker, directory, run } = fixture(t);
  const next = () => store.add('runs', { projectId:project.id, workerId:worker.id, shared:true });
  const game = store.sharedWorkspace(project.id);
  const normal = next();
  store.before(normal);
  mkdirSync(path.join(game, 'Library'));
  const prior = path.join(game, 'Library', 'design.md');
  writeFileSync(prior, 'original');
  assert.deepEqual(store.collect(normal).map(a => a.name), ['Library/design.md']);
  for (const root of [game, directory]) {
    mkdirSync(path.join(root, 'ProjectSettings'));
    mkdirSync(path.join(root, 'Temp'));
  }
  const marker = path.join(game, 'ProjectSettings', 'ProjectVersion.txt');
  const failed = next();
  store.before(failed);
  writeFileSync(marker, 'version');
  writeFileSync(prior, 'partial');
  writeFileSync(path.join(game, 'Temp', 'external.lock'), 'live');
  assert.deepEqual(store.rollbackRun(failed), { restored:1, removed:1, quarantined:0 });
  assert.equal(readFileSync(prior, 'utf8'), 'original');
  assert.ok(!existsSync(marker));
  assert.ok(existsSync(path.join(game, 'Temp', 'external.lock')));
  const created = next();
  store.before(created);
  writeFileSync(marker, 'version');
  assert.deepEqual(store.collect(created).map(a => a.name), ['ProjectSettings/ProjectVersion.txt']);
  writeFileSync(path.join(directory, 'ProjectSettings', 'ProjectVersion.txt'), 'version');
  const privateJob = run();
  store.before(privateJob);
  writeFileSync(path.join(directory, 'Temp', 'example.txt'), 'content');
  assert.deepEqual(store.collect(privateJob).map(a => a.name), ['Temp/example.txt']);
});

test('restore rejects directory junctions and collector skips external targets', t => {
  const { store, directory, run, root } = fixture(t);
  const segment = path.join(directory, 'design');
  mkdirSync(segment);
  const source = run();
  store.before(source);
  writeFileSync(path.join(segment, 'memo.md'), 'original');
  const [memo] = store.collect(source);
  rmSync(segment, { recursive: true });
  const other = path.join(root, 'elsewhere');
  mkdirSync(other);
  writeFileSync(path.join(other, 'memo.md'), 'outside');
  try { symlinkSync(other, segment, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接'); throw error; }
  assert.throws(() => store.restore(memo.id));
  assert.equal(readFileSync(path.join(other, 'memo.md'), 'utf8'), 'outside');
  const next = run();
  store.before(next);
  assert.deepEqual(store.collect(next), []);
});

test('rollback reverts partial edits, deletions and creations; skips queued and finalized runs', t => {
  const { store, directory, run } = fixture(t);
  const a = path.join(directory, 'a.md');
  const b = path.join(directory, 'b.md');
  const c = path.join(directory, 'c.md');
  writeFileSync(a, 'a');
  writeFileSync(b, 'b');
  const r = run();
  assert.deepEqual(store.rollbackRun(r), { restored: 0, removed: 0, quarantined: 0 });
  store.before(r);
  writeFileSync(a, 'partial');
  rmSync(b);
  writeFileSync(c, 'new partial');
  assert.deepEqual(store.rollbackRun(r), { restored: 2, removed: 1, quarantined: 0 });
  assert.equal(readFileSync(a, 'utf8'), 'a');
  assert.equal(readFileSync(b, 'utf8'), 'b');
  assert.equal(existsSync(c), false);
  assert.deepEqual(store.collect(r), []);
  const finished = run();
  store.before(finished);
  writeFileSync(a, 'delivered');
  store.collect(finished);
  store.rollbackRun(finished);
  store.rollbackRun(r);
  assert.equal(readFileSync(a, 'utf8'), 'delivered');
});

test('rollback recovers a directory replaced by a junction without touching its target', t => {
  const { store, root, directory, run } = fixture(t);
  const original = path.join(directory, 'design');
  const external = path.join(root, 'external');
  mkdirSync(original);
  mkdirSync(external);
  writeFileSync(path.join(original, 'memo.txt'), 'original');
  writeFileSync(path.join(external, 'memo.txt'), 'external');
  const r = run();
  store.before(r);
  rmSync(original, { recursive: true });
  try { symlinkSync(external, original, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建测试链接'); throw error; }
  assert.deepEqual(store.rollbackRun(r), { restored: 1, removed: 0, quarantined: 1 });
  assert.equal(readFileSync(path.join(original, 'memo.txt'), 'utf8'), 'original');
  assert.equal(readFileSync(path.join(external, 'memo.txt'), 'utf8'), 'external');
  assert.equal(store.rows('artifacts').length, 0);
});

test('browser profiles and workstation scratch are excluded while reports and game files are collected', t => {
  const { store, directory, run } = fixture(t);
  const write = (name, value) => {
    const file = path.join(directory, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  write('qa-profile-animation-Edge/component_crx_cache/first.tmp', 'old');
  const r = run();
  store.before(r);
  write('qa-profile-animation-Edge/component_crx_cache/first.tmp', 'new');
  write('浏览器数据/Local State', '{}');
  write('浏览器数据/Default/Preferences', '{}');
  write('.alaya-tmp/evidence-in-progress.txt', 'working');
  write('.sworld-tmp/legacy.txt', 'working');
  const outputs = ['profile/portrait.png', 'qa-results/report.md', 'qa-results/screenshot.png', '游戏/index.html', '模型.tmp'];
  for (const name of outputs) write(name, 'final');
  const artifacts = store.collect(r);
  assert.deepEqual(artifacts.map(a => a.name).sort(), [...outputs].sort());
  assert.equal(readFileSync(store.preview(artifacts[0].id, 'qa-results/report.md'), 'utf8'), 'final');
  assert.throws(() => store.preview(artifacts[0].id, '浏览器数据/Local State'));

  const retry = run();
  store.before(retry);
  rmSync(path.join(directory, '浏览器数据/Local State'));
  write('.alaya-tmp/evidence-in-progress.txt', 'later');
  write('.sworld-tmp/legacy.txt', 'later');
  write('浏览器数据/Default/Before Exit', 'later');
  write('qa-results/report.md', 'partial');
  assert.deepEqual(store.rollbackRun(retry), { restored: 1, removed: 0, quarantined: 0 });
  assert.equal(readFileSync(path.join(directory, '.alaya-tmp/evidence-in-progress.txt'), 'utf8'), 'later');
  assert.equal(readFileSync(path.join(directory, '.sworld-tmp/legacy.txt'), 'utf8'), 'later');
  assert.equal(readFileSync(path.join(directory, '浏览器数据/Default/Before Exit'), 'utf8'), 'later');
  assert.equal(existsSync(path.join(directory, '浏览器数据/Local State')), false);
  assert.equal(readFileSync(path.join(directory, 'qa-results/report.md'), 'utf8'), 'final');
});

test('legacy baselines skip removed and partially cleaned browser profiles during collection and rollback', t => {
  const { store, root, directory, run } = fixture(t);
  const initial = run();
  store.before(initial);
  writeFileSync(path.join(directory, 'report.md'), 'original');
  const [report] = store.collect(initial);
  const legacy = {};
  for (const name of ['report.md','qa-profile-animation-Edge/component_crx_cache/abc.tmp',
    'browser-scratch/Local State','browser-scratch/Default/Preferences','.sworld-tmp/old.log']) {
    legacy[name] = { hash: report.hash, size: report.size };
  }
  const db = new DatabaseSync(path.join(root, 'studio.sqlite'));
  const residue = path.join(directory, 'browser-scratch', 'pending-cleanup.log');
  try {
    const setLegacy = db.prepare('INSERT INTO snapshots(run,baseline) VALUES(?,?)');
    const succeeded = run();
    setLegacy.run(succeeded.id, JSON.stringify(legacy));
    mkdirSync(path.dirname(residue));
    writeFileSync(residue, 'still in use');
    writeFileSync(path.join(directory, 'report.md'), 'changed');
    assert.deepEqual(store.collect(succeeded).map(a => [a.name, a.change]), [['report.md','modified']]);

    const interrupted = run();
    setLegacy.run(interrupted.id, JSON.stringify(legacy));
    assert.deepEqual(store.rollbackRun(interrupted), { restored: 1, removed: 0, quarantined: 0 });
    assert.equal(readFileSync(path.join(directory, 'report.md'), 'utf8'), 'original');
    assert.equal(readFileSync(residue, 'utf8'), 'still in use');
    for (const name of ['qa-profile-animation-Edge','browser-scratch/Local State','browser-scratch/Default','.sworld-tmp']) {
      assert.equal(existsSync(path.join(directory, name)), false, name);
    }
  } finally { db.close(); }
});

test('a source disappearing after enumeration does not lose the other files in that snapshot', t => {
  const { store, directory, run } = fixture(t);
  const r = run();
  store.before(r);
  const vanishing = path.join(directory, 'volatile.tmp');
  writeFileSync(vanishing, 'temporary');
  writeFileSync(path.join(directory, 'review.md'), 'actual handoff');
  const readdir = fs.readdirSync;
  const hook = t.mock.method(fs, 'readdirSync', (name, ...args) => {
    const result = readdir(name, ...args);
    if (name === directory && existsSync(vanishing)) rmSync(vanishing);
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(store.collect(r).map(a => a.name), ['review.md']);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('a locked deliverable fails collection cleanly and can be collected after release', t => {
  const { store, root, directory, run } = fixture(t);
  const r = run();
  store.before(r);
  writeFileSync(path.join(directory, 'release.zip'), 'final');
  const hook = t.mock.method(fs, 'readSync', () => {
    throw Object.assign(new Error('resource busy or locked, read'), { code: 'EBUSY' });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.collect(r), { code: 'EBUSY' });
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(store.rows('artifacts'), []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'blobs')).filter(name => name.endsWith('.tmp')), []);
  const [released] = store.collect(r);
  assert.equal(readFileSync(store.file(released.id), 'utf8'), 'final');
});

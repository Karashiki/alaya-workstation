import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStore } from '../store.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'sw-incremental-')));
  let store = createStore(root);
  t.after(() => {
    store.close();
    assert.equal(fs.realpathSync.native(root), root);
    fs.rmSync(root, {recursive:true, force:true, maxRetries:3});
  });
  const project = store.createProject('快照测试');
  const worker = store.createWorkspace(store.add('workers', {projectId:project.id, employeeNo:store.nextEmployeeNo()}));
  const scope = {projectId:project.id, workerId:worker.id};
  const blobs = path.join(root, 'blobs');
  return {
    store, blobs,
    run: (fields={}) => store.add('runs', {...scope, ...fields}),
    filename: (name,shared=false) => path.join(store.runDir({...scope,shared}), name),
    blob: bytes => path.join(blobs, createHash('sha256').update(bytes).digest('hex')),
    restart() { store.close(); store = createStore(root); return store; }
  };
}

function hookFs(t, name, replacement, check) {
  const hook = t.mock.method(fs, name, replacement(fs[name]));
  syncBuiltinESMExports();
  try { check(); } finally { hook.mock.restore(); syncBuiltinESMExports(); }
}

test('调度查询按插入顺序返回完整排队记录，立即反映事务内变更、回滚和重启', t => {
  const {store,run,restart} = fixture(t);
  const first = run({id:'z',status:'queued',prompt:'上下文'.repeat(10000),queueOrder:5});
  const finished = run({id:'b',status:'completed',prompt:'已完成'});
  const second = run({id:'a',status:'queued',adjustment:true,queueOrder:1});
  store.add('messages', {status:'queued'});
  const rows = store.queuedRuns();
  assert.deepEqual(rows,[first, second]);
  rows[0].prompt = '改动副本';
  assert.throws(() => store.tx(() => {
    store.patch('runs', first.id, {status:'running'});
    const retry = store.patch('runs', finished.id, {status:'queued'});
    assert.deepEqual(store.queuedRuns(),[retry, second]);
    throw new Error('回滚');
  }), /回滚/);
  assert.deepEqual(store.queuedRuns(),[first, second]);
  assert.deepEqual(restart().queuedRuns(),[first, second]);
});

test('相同内容只写入一个对象，重复扫描与交付均不创建临时文件，工作区内容始终重新校验', t => {
  const {store,run,filename,blobs,blob} = fixture(t);
  const a = filename('a.bin'), b = filename('b.bin');
  fs.writeFileSync(a,'abcd');
  fs.writeFileSync(b,'abcd');
  fs.writeFileSync(filename('empty.bin'),'');
  const stamp = new Date(1700000000000);
  fs.utimesSync(a, stamp, stamp);
  const first = run();
  assert.deepEqual(store.before(first),{files:3, written:2, bytes:8, writtenBytes:4});
  assert.deepEqual(store.before(first),{files:0, written:0, bytes:0, writtenBytes:0});
  const second = run();
  hookFs(t,'openSync', open => (name,...args) => {
    if (path.dirname(name) === blobs && name.endsWith('.tmp')) assert.fail('重复快照写入临时对象');
    return open(name,...args);
  }, () => {
    assert.deepEqual(store.collect(first),[]);
    assert.deepEqual(store.before(second),{files:3, written:0, bytes:8, writtenBytes:0});
  });
  fs.writeFileSync(a,'efgh');
  fs.utimesSync(a,stamp,stamp);
  const [changed] = store.collect(second);
  assert.equal(changed.name,'a.bin');
  assert.equal(store.file(changed.id),blob('efgh'));
  assert.equal(fs.readFileSync(store.preview(changed.id,'b.bin'),'utf8'),'abcd');
  fs.unlinkSync(blob('abcd'));
  assert.deepEqual(store.before(run()),{files:3, written:1, bytes:8, writtenBytes:4});
  assert.equal(fs.readFileSync(blob('abcd'),'utf8'),'abcd');
});

test('重开存储后恢复共享工程，保留开工前的同长度修改并还原被删除的文件', t => {
  const {store,run,filename,restart} = fixture(t);
  const a = filename('a.txt',true), b = filename('b.txt',true), c = filename('c.txt',true);
  fs.writeFileSync(a,'one');
  fs.writeFileSync(b,'two');
  const warm = run({shared:true});
  store.before(warm);
  assert.deepEqual(store.collect(warm),[]);
  fs.writeFileSync(a,'new');
  const interrupted = run({shared:true});
  assert.deepEqual(store.before(interrupted),{files:2, written:1, bytes:6, writtenBytes:3});
  fs.writeFileSync(a,'bad');
  fs.unlinkSync(b);
  fs.writeFileSync(c,'new');
  assert.deepEqual(restart().rollbackRun(interrupted),{restored:2,removed:1,quarantined:0});
  assert.equal(fs.readFileSync(a,'utf8'),'new');
  assert.equal(fs.readFileSync(b,'utf8'),'two');
  assert.equal(fs.existsSync(c),false);
});

test('重启后拒绝同长度损坏的对象，回滚校验失败不得删改工作区', t => {
  const {store,run,filename,blob,restart} = fixture(t);
  const a = filename('a.bin'), b = filename('b.bin');
  fs.writeFileSync(a,'good');
  const job = run();
  store.before(job);
  fs.writeFileSync(blob('good'),'evil');
  const reopened = restart();
  assert.throws(() => reopened.before(run()), /快照内容损坏/);
  fs.writeFileSync(a,'edit');
  fs.writeFileSync(b,'other');
  assert.throws(() => reopened.rollbackRun(job), /快照内容损坏/);
  assert.equal(fs.readFileSync(a,'utf8'),'edit');
  assert.equal(fs.readFileSync(b,'utf8'),'other');
});

test('大对象第二次读取有变化时不发布错误内容，清除临时文件后可重试', t => {
  const {store,run,filename,blob,blobs} = fixture(t);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 11,7);
  fs.writeFileSync(filename('large.bin'),bytes);
  const job = run();
  let pass = 0;
  hookFs(t,'readSync', read => (fd, buffer, offset, count, position) => {
    const n = read(fd,buffer,offset,Math.min(count,65536),position);
    if (position === 0 && ++pass === 2) buffer[offset] ^= 1;
    return n;
  }, () => assert.throws(() => store.before(job), /写入期间文件已发生变化/));
  assert.deepEqual(fs.readdirSync(blobs),[]);
  assert.deepEqual(store.before(job),{files:1, written:1, bytes:bytes.length, writtenBytes:bytes.length});
  assert.deepEqual(fs.readFileSync(blob(bytes)),bytes);
  assert.deepEqual(store.collect(job),[]);
});

test('缓存命中后也拒绝新增的对象硬链接，并跳过工作区硬链接', t => {
  const {store,run,filename,blob} = fixture(t);
  fs.writeFileSync(filename('a.txt'),'safe');
  store.before(run());
  const extra = filename('linked.txt');
  try { fs.linkSync(blob('safe'),extra); }
  catch (error) {
    if (['EPERM','EACCES'].includes(error.code)) return t.skip('当前文件系统无法创建硬链接');
    throw error;
  }
  assert.throws(() => store.before(run()),/链接/);
  fs.unlinkSync(extra);
  fs.linkSync(filename('a.txt'),extra);
  assert.deepEqual(store.before(run()),{files:0, written:0, bytes:0, writtenBytes:0});
});

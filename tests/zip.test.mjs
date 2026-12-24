import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { streamZip } from '../zip.mjs';

async function zip(entries,options) {
  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, done) { chunks.push(Buffer.from(chunk)); done(); }
  });
  await streamZip(output, entries,options);
  return Buffer.concat(chunks);
}

test('ZIP directory identifies the nested Unicode entry, original bytes and CRC', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'alaya-zip-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'input.bin');
  const original = Buffer.alloc(300000, 0xc9);
  await writeFile(file, original);
  const name = '项目A/第一版/成片.mp4';
  const packed=await zip([{name,path:file}],{compress:true});
  const index=packed.readUInt32LE(packed.length-6);
  assert.equal(packed.readUInt16LE(index+10),8);
  const start=30+Buffer.byteLength(name),length=packed.readUInt32LE(index+20);
  assert.ok(length<original.length);
  assert.deepEqual(inflateRawSync(packed.subarray(start,start+length)),original);
  assert.equal(packed.readUInt32LE(index+16),crc32(original));
  const data = await zip([{ name, path: file }]);
  const end = data.length - 22;
  assert.equal(data.readUInt32LE(end), 0x06054b50);
  assert.equal(data.readUInt16LE(end + 10), 1);
  const central = data.readUInt32LE(end + 16);
  assert.equal(data.readUInt32LE(central), 0x02014b50);
  const nameLength = data.readUInt16LE(central + 28);
  assert.equal(data.subarray(central + 46, central + 46 + nameLength).toString(), name);
  assert.equal(data.readUInt32LE(central + 16), crc32(original));
  assert.equal(data.readUInt32LE(central + 24), original.length);
  const local = data.readUInt32LE(central + 42);
  const payload = local + 30 + nameLength;
  assert.deepEqual(data.subarray(payload, payload + original.length), original);
  assert.equal(data.readUInt32LE(payload + original.length), 0x08074b50);
  await assert.rejects(zip([{ name: '../over.txt', path: file }]));
  await assert.rejects(zip([{ name:'input.bin', path:file }],{workspaceRoot:path.join(root,'other')}),/变更或包含链接/);
  await assert.rejects(zip([{ name: 'Cover.md', path: file }, { name: 'cover.md', path: file }]));
  assert.equal((await zip([])).readUInt16LE(10), 0);
});

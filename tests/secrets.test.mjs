import assert from 'node:assert/strict';
import test from 'node:test';
import { protectSecret, revealSecret } from '../secrets.mjs';

const windows = process.platform === 'win32';
const secret = 'sk-test-仅供测试-$&\n"\'';

test('local secrets round trip and identify the storage format', () => {
  const stored = protectSecret(secret);
  const encoded = Buffer.from(secret).toString('base64');
  if (windows) {
    assert.match(stored, /^dpapi:v1:/);
    assert.ok(!stored.includes(encoded));
    assert.notEqual(protectSecret(secret), stored);
  } else {
    assert.equal(stored, 'local-base64:v1:' + encoded);
  }
  assert.ok(!stored.includes(secret));
  assert.equal(revealSecret(stored), secret);
});

test('invalid, foreign and damaged secrets never fall back to plaintext or echo inputs', () => {
  for (const value of [undefined, null, '', 123]) assert.throws(() => protectSecret(value), /请输入 API Key/);
  const prefix = windows ? 'dpapi:v1:' : 'local-base64:v1:';
  const foreign = windows ? 'local-base64:v1:' : 'dpapi:v1:';
  for (const value of [undefined, null, '', 123, secret, prefix, prefix + secret, foreign + 'YWJj', prefix + '/w==']) {
    assert.throws(() => revealSecret(value), { message: '无法读取已保存的 API Key，请重新输入并保存。' });
  }
});

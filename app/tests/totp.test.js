import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyTotp } from '../src/totp.js';

test('verifies the RFC 6238 SHA-1 vector using six digits', () => {
  const originalNow = Date.now;
  Date.now = () => 59_000;
  try {
    assert.equal(verifyTotp('287082', 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), true);
    assert.equal(verifyTotp('287083', 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), false);
  } finally {
    Date.now = originalNow;
  }
});

test('rejects malformed codes and secrets', () => {
  assert.equal(verifyTotp('12345', 'GEZDGNBVGY3TQOJQ'), false);
  assert.equal(verifyTotp('abcdef', 'GEZDGNBVGY3TQOJQ'), false);
  assert.equal(verifyTotp('123456', 'not-base32!'), false);
});

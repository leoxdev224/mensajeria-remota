import test from 'node:test';
import assert from 'node:assert/strict';
import { RfbDecoder } from '../src/rfb.js';
import { validPassword, normalizeUuid, canAccessWorkspace, allowedServices } from '../src/access.js';

const ready = () => { const decoder = new RfbDecoder(); decoder.push(Buffer.from('RFB 003.008\n')); decoder.push(Buffer.from([1, 1])); return decoder; };
const update = Buffer.from([3,1,0,0,0,0,0,1,0,1]);
const key = Buffer.from([4,1,0,0,0,0,0,65]);
test('combined screen update and key event remain separate authorization units', () => {
  const parsed = ready().push(Buffer.concat([update, key]));
  assert.deepEqual(parsed.map(m => m.input), [false, true]);
  assert.deepEqual(Buffer.concat(parsed.filter(m => !m.input).map(m => m.data)), update);
});
test('every split position preserves input classification', () => {
  const combined = Buffer.concat([update, key, update]);
  for (let split=1; split<combined.length; split++) {
    const decoder = ready();
    const messages = [...decoder.push(combined.subarray(0, split)), ...decoder.push(combined.subarray(split))];
    assert.deepEqual(messages.map(m => m.input), [false, true, false]);
  }
});
test('exclusive client init is forced to shared and unsupported messages fail closed', () => {
  const decoder = new RfbDecoder();
  const init = decoder.push(Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1,0])]));
  assert.equal(init.at(-1).data[0], 1);
  assert.throws(() => decoder.push(Buffer.from([251])), /Unsupported/);
  assert.throws(() => ready().push(Buffer.alloc(129*1024)), /buffer limit/);
  const clipboard=Buffer.alloc(8); clipboard[0]=6; clipboard.writeInt32BE(100000,4);
  assert.throws(() => ready().push(clipboard), /Clipboard/);
});
test('password length is enforced in UTF-8 bytes without silent bcrypt truncation', () => {
  assert.equal(validPassword('x'.repeat(72)),true);
  assert.equal(validPassword('x'.repeat(73)),false);
  assert.equal(validPassword('😀'.repeat(19)),false);
});
test('UUID canonicalization and workspace roles are enforced independently of UI', () => {
  assert.equal(normalizeUuid('ABCDEF00-0000-0000-0000-000000000000'),'abcdef00-0000-0000-0000-000000000000');
  assert.equal(normalizeUuid("1' OR TRUE"),null);
  assert.equal(canAccessWorkspace('publicist','main'),false);
  assert.equal(canAccessWorkspace('cashier','main'),true);
  assert.equal(canAccessWorkspace('admin','unknown'),false);
  assert.deepEqual(Object.keys(allowedServices('publicist')),[]);
  assert.deepEqual(Object.keys(allowedServices('cashier')),['whatsapp','telegram','textos','whatsapp2']);
  assert.ok(allowedServices('cashier').textos);
});

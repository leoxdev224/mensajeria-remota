import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeKeyMessage, normalizeMouseMessage } from '../src/input.js';

test('mouse input is bounded to the virtual screen', () => {
  const event = normalizeMouseMessage({ eventType: 'mousePressed', x: -10, y: 9000, button: 'left' }, 1365, 768);
  assert.equal(event.x, 0);
  assert.equal(event.y, 768);
  assert.equal(event.button, 'left');
  assert.equal(event.clickCount, 1);
});

test('printable key input carries text and invalid input is rejected', () => {
  const event = normalizeKeyMessage({ eventType: 'keyDown', key: 'ñ', code: 'Semicolon', windowsVirtualKeyCode: 192 });
  assert.equal(event.text, 'ñ');
  assert.equal(normalizeKeyMessage({ eventType: 'invalid' }), null);
});

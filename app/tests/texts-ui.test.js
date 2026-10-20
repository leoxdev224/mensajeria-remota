import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { runFormAction, createPoller, renderKeyed } from '../public/assets/ui-utils.js';
import { allowedServices } from '../src/access.js';

const fullSource = await fs.readFile(new URL('../public/assets/app.js', import.meta.url), 'utf8');
const source = fullSource.slice(0, fullSource.lastIndexOf('\nboot().catch')).replace(/^import .*;\r?\n/gm, '');
function setup(fetch) {
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { hidden: false, disabled: false, textContent: '', listeners: {},
      addEventListener(event, handler) { this.listeners[event] = handler; }, classList: { toggle() {} }, setAttribute() {} });
    return elements.get(selector);
  };
  const context = vm.createContext({ URL, FormData, fetch, runFormAction, createPoller, renderKeyed, setTimeout() {},
    window: { addEventListener() {} },
    location: { origin: 'http://review.local', assign() {} },
    document: { querySelector: element, querySelectorAll: () => [], addEventListener() {} } });
  vm.runInContext(`${source}\nglobalThis.fixture = { state, renderControl, activateApp };`, context);
  context.fixture.state.user = { role: 'cashier', services: allowedServices('cashier') };
  return { ...context.fixture, button: element('#reopen-texts'), element };
}

test('PDF recovery is visible but unavailable to observers', async () => {
  let calls = 0;
  const ui = setup(() => { calls++; });
  ui.state.control = { canControl: false };
  ui.renderControl();
  assert.equal(ui.button.hidden, false);
  assert.equal(ui.button.disabled, true);
  await ui.button.listeners.click();
  assert.equal(calls, 0);
});

test('cashier reopens PDF with one POST and duplicate clicks are ignored', async () => {
  const calls = [];
  let complete;
  const ui = setup((path, options) => {
    calls.push({ path, method: options?.method });
    if (path.includes('/reopen')) return new Promise(resolve => { complete = resolve; });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ active: 'textos', available: {} }) });
  });
  ui.state.control = { canControl: true };
  ui.renderControl();
  const pending = ui.button.listeners.click();
  assert.equal(ui.button.disabled, true);
  await ui.button.listeners.click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  complete({ ok: true, status: 200, json: async () => ({ active: 'textos' }) });
  await pending;
  assert.equal(ui.state.activeApp, 'textos');
  assert.equal(ui.button.disabled, false);
  assert.match(ui.element('#service-message').textContent, /volvió a abrirse/);
});

test('failed recovery reports error and refreshes ownership', async () => {
  const ui = setup(path => Promise.resolve(path.includes('/reopen')
    ? { ok: false, status: 404, json: async () => ({ error: 'PDF no disponible' }) }
    : { ok: true, status: 200, json: async () => ({ canControl: false }) }));
  ui.state.control = { canControl: true };
  await ui.button.listeners.click();
  assert.equal(ui.button.disabled, true);
  assert.equal(ui.state.reopeningTexts, false);
  assert.equal(ui.element('#service-message').textContent, 'PDF no disponible');
});

test('service switching retains the shared viewer and control without reloading the library', async () => {
  const calls = [];
  const ui = setup((path, options) => {
    calls.push({ path, method: options.method });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ active: 'whatsapp2' }) });
  });
  ui.state.control = { canControl: true };
  const viewer = ui.element('#remote-frame'); viewer.src = '/remote?workspace=main';
  await ui.activateApp('whatsapp2');
  assert.deepEqual(calls, [{ path: '/api/apps/whatsapp2/activate?workspace=main', method: 'POST' }]);
  assert.equal(ui.state.activeApp, 'whatsapp2'); assert.equal(ui.state.workspace, 'main');
  assert.equal(ui.state.control.canControl, true); assert.equal(viewer.src, '/remote?workspace=main');
  await ui.activateApp('whatsapp2'); await ui.activateApp('unknown');
  assert.equal(calls.length, 1);
});

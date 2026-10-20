import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

const port = 8091;
const origin = `http://127.0.0.1:${port}`;
const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-messenger-windows-'));
const logs = [];
let child;

async function waitFor(predicate, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw lastError || new Error(`Condition timed out after ${timeoutMs} ms.\n${logs.join('')}`);
}

async function json(pathname, options) {
  const response = await fetch(`${origin}${pathname}`, options);
  const value = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(value)}`);
  return value;
}

function observeStream() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/stream`, { origin });
    const seen = { state: false, jpeg: false, telegram: false };
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error(`WebSocket stream timed out: ${JSON.stringify(seen)}`));
    }, 20_000);
    socket.on('message', (payload, binary) => {
      if (binary) {
        const bytes = Buffer.from(payload);
        seen.jpeg ||= bytes[0] === 0xff && bytes[1] === 0xd8;
      } else {
        const message = JSON.parse(String(payload));
        seen.state ||= message.type === 'state' && message.state?.browserReady;
        seen.telegram ||= message.type === 'state' && message.state?.activeService === 'telegram';
      }
      if (seen.state && seen.jpeg && !seen.telegram) socket.send(JSON.stringify({ type: 'activate', service: 'telegram' }));
      if (seen.state && seen.jpeg && seen.telegram) {
        clearTimeout(timer);
        socket.close();
        resolve(seen);
      }
    });
    socket.on('error', reject);
  });
}

test.before(async () => {
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      WINDOWS_PROTOTYPE_PORT: String(port),
      WINDOWS_PROTOTYPE_PROFILE_DIR: path.join(temporaryRoot, 'profile'),
      WINDOWS_PROTOTYPE_MEDIA_DIR: path.join(temporaryRoot, 'media'),
      WINDOWS_PROTOTYPE_WHATSAPP_URL: `${origin}/probe.html?service=whatsapp`,
      WINDOWS_PROTOTYPE_TELEGRAM_URL: `${origin}/probe.html?service=telegram`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => logs.push(String(chunk)));
  child.stderr.on('data', (chunk) => logs.push(String(chunk)));
  await waitFor(async () => {
    const response = await fetch(`${origin}/health`);
    const state = await response.json();
    return state.browserReady && state;
  });
});

test.after(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 5_000))
    ]);
  }
  const relative = path.relative(os.tmpdir(), temporaryRoot);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    && path.basename(temporaryRoot).startsWith('shared-messenger-windows-'),
  'Cleanup must stay inside this test\'s generated temporary directory.');
  // Windows can briefly retain Chrome's lockfile after the server exits.
  await fs.rm(temporaryRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('streams JPEG frames and changes the active service', async () => {
  assert.deepEqual(await observeStream(), { state: true, jpeg: true, telegram: true });
});

test('rejects invalid images and stores a valid image', async () => {
  const invalid = new FormData();
  invalid.append('image', new Blob(['not an image'], { type: 'image/png' }), 'invalid.png');
  const invalidResponse = await fetch(`${origin}/api/media`, { method: 'POST', body: invalid, headers: { Origin: origin } });
  assert.equal(invalidResponse.status, 400);

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const valid = new FormData();
  valid.append('image', new Blob([png], { type: 'image/png' }), 'pixel.png');
  const uploadResponse = await fetch(`${origin}/api/media`, { method: 'POST', body: valid, headers: { Origin: origin } });
  assert.equal(uploadResponse.status, 201);
  const uploaded = await uploadResponse.json();
  const media = await json('/api/media');
  assert.equal(media.files.length, 1);
  assert.equal(media.files[0].originalName, 'pixel.png');

  const armResponse = await fetch(`${origin}/api/attachments/arm`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: uploaded.name, service: 'telegram' })
  });
  assert.equal(armResponse.status, 204);
});

test('reuses the profile across a controlled browser restart', async () => {
  const before = await json('/api/state');
  const restart = await fetch(`${origin}/api/browser/restart`, { method: 'POST', headers: { Origin: origin } });
  assert.equal(restart.status, 202);
  const after = await waitFor(async () => {
    const state = await json('/api/state');
    return state.browserReady && state.profileLaunches > before.profileLaunches && state;
  }, 90_000);
  assert.equal(after.profileId, before.profileId);
  assert.equal(after.profileReused, true);
});

test('blocks state-changing requests from foreign origins', async () => {
  const response = await fetch(`${origin}/api/browser/restart`, { method: 'POST', headers: { Origin: 'https://attacker.example' } });
  assert.equal(response.status, 403);
});

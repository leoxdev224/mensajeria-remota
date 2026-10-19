import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const baseUrl = String(process.env.TEST_BASE_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const origin = new URL(baseUrl).origin;

const credentials = {
  admin: {
    username: process.env.TEST_ADMIN_USERNAME || process.env.SEED_ADMIN_USERNAME,
    password: process.env.TEST_ADMIN_PASSWORD || process.env.SEED_ADMIN_PASSWORD,
    totpSecret: process.env.TEST_ADMIN_TOTP_SECRET || process.env.BOOTSTRAP_ADMIN_TOTP_SECRET || ''
  },
  operator: {
    username: process.env.TEST_OPERATOR_USERNAME || process.env.SEED_OPERATOR_USERNAME,
    password: process.env.TEST_OPERATOR_PASSWORD || process.env.SEED_OPERATOR_PASSWORD
  }
};

function decodeBase32(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const normalized = String(value || '').toUpperCase().replace(/[\s=]/g, '');
  let bits = 0;
  let current = 0;
  const output = [];
  for (const character of normalized) {
    const index = alphabet.indexOf(character);
    if (index < 0) return null;
    current = (current << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((current >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function currentTotp(secretValue) {
  if (!secretValue) return '';
  const secret = decodeBase32(secretValue);
  if (!secret) throw new Error('TEST_ADMIN_TOTP_SECRET is not valid Base32.');
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = crypto.createHmac('sha1', secret).update(message).digest();
  const offset = digest[digest.length - 1] & 15;
  const value = ((digest[offset] & 127) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(value % 1_000_000).padStart(6, '0');
}

function sessionCookie(response) {
  const header = response.headers.getSetCookie?.()[0] || response.headers.get('set-cookie');
  assert.ok(header, 'The login response did not set a session cookie.');
  return header.split(';', 1)[0];
}

async function request(pathname, { method = 'GET', cookie, body, headers = {} } = {}) {
  const requestHeaders = { Accept: 'application/json', ...headers };
  if (cookie) requestHeaders.Cookie = cookie;
  if (method !== 'GET' && method !== 'HEAD') requestHeaders.Origin = origin;

  let requestBody = body;
  if (body && !(body instanceof FormData)) {
    requestHeaders['Content-Type'] = 'application/json';
    requestBody = JSON.stringify(body);
  }

  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: requestHeaders,
    body: requestBody,
    redirect: 'manual'
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = response.status === 204
    ? null
    : contentType.includes('application/json')
      ? await response.json()
      : await response.arrayBuffer();
  return { response, payload };
}

async function expectStatus(pathname, status, options) {
  const result = await request(pathname, options);
  assert.equal(result.response.status, status, `${options?.method || 'GET'} ${pathname}: ${JSON.stringify(result.payload)}`);
  return result;
}

async function login(account, role, secondFactor) {
  assert.ok(account.username && account.password, `Missing ${role} test credentials.`);
  const { response, payload } = await expectStatus('/api/login', 200, {
    method: 'POST',
    body: {
      username: account.username,
      password: account.password,
      totpCode: secondFactor ?? (role === 'admin' ? currentTotp(account.totpSecret) : '')
    }
  });
  assert.equal(payload.user.role, role);
  return sessionCookie(response);
}

const onePixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

test('local MVP integration', async (context) => {
  let adminCookie;
  let operatorCookie;
  let uploadedImageId;
  let initialApp;
  let operatorUserId;
  let operatorHadMfa = false;
  let operatorMfaChanged = false;

  await context.test('health endpoint is available', async () => {
    const { payload } = await expectStatus('/health', 200);
    assert.equal(payload.ok, true);
  });

  await context.test('anonymous and invalid authentication are rejected', async () => {
    await expectStatus('/api/me', 401);
    const appPage = await expectStatus('/app', 302);
    assert.equal(appPage.response.headers.get('location'), '/login');
    const remotePage = await expectStatus('/remote', 302);
    assert.equal(remotePage.response.headers.get('location'), '/login');
    await expectStatus('/api/login', 401, {
      method: 'POST',
      body: { username: '__integration_invalid__', password: 'definitely-wrong' }
    });
  });

  try {
    adminCookie = await login(credentials.admin, 'admin');
    operatorCookie = await login(credentials.operator, 'operator');

    await context.test('roles are enforced server-side', async () => {
      const adminMe = await expectStatus('/api/me', 200, { cookie: adminCookie });
      const operatorMe = await expectStatus('/api/me', 200, { cookie: operatorCookie });
      assert.equal(adminMe.payload.user.role, 'admin');
      assert.equal(operatorMe.payload.user.role, 'operator');
      const users = await expectStatus('/api/admin/users', 200, { cookie: adminCookie });
      const operatorUser = users.payload.users.find((user) => user.username === credentials.operator.username);
      assert.ok(operatorUser);
      operatorUserId = operatorUser.id;
      operatorHadMfa = operatorUser.hasTotp;
      await expectStatus('/api/admin/users', 403, { cookie: operatorCookie });
      await expectStatus('/api/admin/audit', 403, { cookie: operatorCookie });
    });

    await context.test('MFA enrollment, QR and recovery codes work', { skip: operatorHadMfa }, async () => {
      const enrollment = await expectStatus('/api/mfa/enroll/start', 200, { method: 'POST', cookie: operatorCookie });
      assert.match(enrollment.payload.qrDataUrl, /^data:image\/png;base64,/);
      assert.match(enrollment.payload.secret, /^[A-Z2-7]{32}$/);

      const confirmation = await expectStatus('/api/mfa/enroll/confirm', 200, {
        method: 'POST',
        cookie: operatorCookie,
        body: { code: currentTotp(enrollment.payload.secret) }
      });
      operatorMfaChanged = true;
      assert.equal(confirmation.payload.recoveryCodes.length, 10);

      await expectStatus('/api/logout', 204, { method: 'POST', cookie: operatorCookie });
      operatorCookie = await login(credentials.operator, 'operator', confirmation.payload.recoveryCodes[0]);
      const me = await expectStatus('/api/me', 200, { cookie: operatorCookie });
      assert.equal(me.payload.user.hasTotp, true);

      await expectStatus('/api/mfa/disable', 204, {
        method: 'POST',
        cookie: operatorCookie,
        body: { password: credentials.operator.password, code: currentTotp(enrollment.payload.secret) }
      });
      operatorMfaChanged = false;
      const disabled = await expectStatus('/api/me', 200, { cookie: operatorCookie });
      assert.equal(disabled.payload.user.hasTotp, false);
    });

    await context.test('active sessions can be inspected and revoked', async () => {
      const disposableCookie = await login(credentials.operator, 'operator');
      const disposableSessions = await expectStatus('/api/sessions', 200, { cookie: disposableCookie });
      const disposableSession = disposableSessions.payload.sessions.find((session) => session.current);
      assert.ok(disposableSession?.id);

      await expectStatus(`/api/sessions/${disposableSession.id}`, 204, {
        method: 'DELETE',
        cookie: operatorCookie
      });
      await expectStatus('/api/me', 401, { cookie: disposableCookie });

      const replacementCookie = await login(credentials.operator, 'operator');
      const revoked = await expectStatus('/api/sessions/revoke-others', 200, {
        method: 'POST',
        cookie: replacementCookie
      });
      assert.ok(revoked.payload.revoked >= 1);
      await expectStatus('/api/me', 401, { cookie: operatorCookie });
      operatorCookie = replacementCookie;
    });

    await context.test('only one user controls the browser and admin can take over', async () => {
      initialApp = (await expectStatus('/api/apps', 200, { cookie: adminCookie })).payload.active;
      await expectStatus('/api/control/release', 200, { method: 'POST', cookie: adminCookie });

      const acquired = await expectStatus('/api/control/request', 200, { method: 'POST', cookie: operatorCookie });
      assert.equal(acquired.payload.canControl, true);
      await expectStatus('/api/control/request', 409, { method: 'POST', cookie: adminCookie });

      const takeover = await expectStatus('/api/control/takeover', 200, { method: 'POST', cookie: adminCookie });
      assert.equal(takeover.payload.canControl, true);
      await expectStatus('/api/apps/telegram/activate', 409, { method: 'POST', cookie: operatorCookie });
      const activated = await expectStatus('/api/apps/telegram/activate', 200, { method: 'POST', cookie: adminCookie });
      assert.equal(activated.payload.active, 'telegram');
      const secondWhatsApp = await expectStatus('/api/apps/whatsapp2/activate', 200, { method: 'POST', cookie: adminCookie });
      assert.equal(secondWhatsApp.payload.active, 'whatsapp2');
    });

    await context.test('operators upload images but only admins delete them', async () => {
      const form = new FormData();
      form.append('image', new Blob([onePixelPng], { type: 'image/png' }), 'integration-1x1.png');
      form.append('tags', 'integration, prueba');
      const uploaded = await expectStatus('/api/images', 201, {
        method: 'POST',
        cookie: operatorCookie,
        body: form
      });
      uploadedImageId = uploaded.payload.id;
      assert.match(uploaded.payload.remotePath, /^\/shared\/images\//);
      assert.deepEqual(uploaded.payload.tags, ['integration', 'prueba']);

      const search = await expectStatus('/api/images?q=integration', 200, { cookie: operatorCookie });
      assert.ok(search.payload.images.some((image) => image.id === uploadedImageId));
      assert.ok(search.payload.usage.maxBytes > 0);

      await expectStatus(`/api/images/${uploadedImageId}`, 204, {
        method: 'PATCH',
        cookie: adminCookie,
        body: { tags: ['automatizada'] }
      });

      const content = await expectStatus(`/api/images/${uploadedImageId}/content`, 200, { cookie: operatorCookie });
      assert.equal(content.response.headers.get('content-type'), 'image/png');
      await expectStatus(`/api/images/${uploadedImageId}`, 403, { method: 'DELETE', cookie: operatorCookie });
      await expectStatus(`/api/images/${uploadedImageId}`, 204, { method: 'DELETE', cookie: adminCookie });
      uploadedImageId = null;
    });
  } finally {
    if (adminCookie) {
      if (operatorMfaChanged && operatorUserId) {
        await request(`/api/admin/users/${operatorUserId}`, { method: 'PATCH', cookie: adminCookie, body: { resetMfa: true } }).catch(() => {});
      }
      if (uploadedImageId) {
        await request(`/api/images/${uploadedImageId}`, { method: 'DELETE', cookie: adminCookie }).catch(() => {});
      }
      await request('/api/control/takeover', { method: 'POST', cookie: adminCookie }).catch(() => {});
      if (['whatsapp', 'whatsapp2', 'telegram', 'textos'].includes(initialApp)) {
        await request(`/api/apps/${initialApp}/activate`, { method: 'POST', cookie: adminCookie }).catch(() => {});
      }
      await request('/api/control/release', { method: 'POST', cookie: adminCookie }).catch(() => {});
    }
    if (operatorCookie) await request('/api/logout', { method: 'POST', cookie: operatorCookie }).catch(() => {});
    if (adminCookie) await request('/api/logout', { method: 'POST', cookie: adminCookie }).catch(() => {});
  }
});

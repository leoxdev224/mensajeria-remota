import test from 'node:test';
import assert from 'node:assert/strict';

const baseUrl = String(process.env.TEST_BASE_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const origin = new URL(baseUrl).origin;

const credentials = {
  admin: {
    username: process.env.TEST_ADMIN_USERNAME || process.env.SEED_ADMIN_USERNAME,
    password: process.env.TEST_ADMIN_PASSWORD || process.env.SEED_ADMIN_PASSWORD
  },
  operator: {
    username: process.env.TEST_OPERATOR_USERNAME || process.env.SEED_OPERATOR_USERNAME,
    password: process.env.TEST_OPERATOR_PASSWORD || process.env.SEED_OPERATOR_PASSWORD
  }
};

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

async function login(account, role) {
  assert.ok(account.username && account.password, `Missing ${role} test credentials.`);
  const { response, payload } = await expectStatus('/api/login', 200, {
    method: 'POST',
    body: {
      username: account.username,
      password: account.password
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

  await context.test('health endpoint is available', async () => {
    const { payload } = await expectStatus('/health', 200);
    assert.equal(payload.ok, true);
  });

  await context.test('anonymous and invalid authentication are rejected', async () => {
    await expectStatus('/api/me', 401);
    await expectStatus('/api/apps/textos/reopen', 401, { method: 'POST' });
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
    operatorCookie = await login(credentials.operator, 'cashier');

    await context.test('roles are enforced server-side', async () => {
      const adminMe = await expectStatus('/api/me', 200, { cookie: adminCookie });
      const operatorMe = await expectStatus('/api/me', 200, { cookie: operatorCookie });
      assert.equal(adminMe.payload.user.role, 'admin');
      assert.equal(operatorMe.payload.user.role, 'cashier');
      const users = await expectStatus('/api/admin/users', 200, { cookie: adminCookie });
      assert.ok(users.payload.users.some((user) => user.username === credentials.operator.username));
      await expectStatus('/api/admin/users', 403, { cookie: operatorCookie });
      await expectStatus('/api/admin/audit', 403, { cookie: operatorCookie });
    });

    await context.test('retired MFA routes cannot enable a second factor', async () => {
      for (const path of ['/api/mfa/enroll/start', '/api/mfa/enroll/confirm', '/api/mfa/disable']) {
        await expectStatus(path, 404, { method: 'POST', cookie: adminCookie, body: {} });
      }
    });

    await context.test('active sessions can be inspected and revoked', async () => {
      const disposableCookie = await login(credentials.operator, 'cashier');
      await expectStatus('/api/control/release', 200, { method: 'POST', cookie: adminCookie });
      await expectStatus('/api/control/request', 200, { method: 'POST', cookie: operatorCookie });
      const otherAccess = await expectStatus('/api/control', 200, { cookie: disposableCookie });
      assert.equal(otherAccess.payload.canControl, false, 'A second session of the same cashier must not inherit control');
      await expectStatus('/api/control/request', 409, { method: 'POST', cookie: disposableCookie });
      await expectStatus('/api/apps/textos/reopen', 409, { method: 'POST', cookie: disposableCookie });
      await expectStatus('/api/control/release', 200, { method: 'POST', cookie: operatorCookie });
      const disposableSessions = await expectStatus('/api/sessions', 200, { cookie: disposableCookie });
      const disposableSession = disposableSessions.payload.sessions.find((session) => session.current);
      assert.ok(disposableSession?.id);

      await expectStatus(`/api/sessions/${disposableSession.id}`, 204, {
        method: 'DELETE',
        cookie: operatorCookie
      });
      await expectStatus('/api/me', 401, { cookie: disposableCookie });

      const replacementCookie = await login(credentials.operator, 'cashier');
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
      assert.equal(search.payload.pagination.pageSize, 50);
      assert.equal(search.payload.pagination.page, 1);
      assert.equal(search.response.headers.get('cache-control'), 'no-store');
      await expectStatus('/api/images?page=0', 400, { cookie: operatorCookie });
      await expectStatus('/api/images?page=not-a-number', 400, { cookie: operatorCookie });

      await expectStatus(`/api/images/${uploadedImageId}`, 204, {
        method: 'PATCH',
        cookie: adminCookie,
        body: { tags: ['automatizada'] }
      });

      const content = await expectStatus(`/api/images/${uploadedImageId}/content`, 200, { cookie: operatorCookie });
      assert.equal(content.response.headers.get('content-type'), 'image/webp');
      const thumbnail = await expectStatus(`/api/images/${uploadedImageId}/content?thumbnail=1`, 200, { cookie: operatorCookie });
      assert.equal(thumbnail.response.headers.get('content-type'), 'image/webp');
      assert.equal(thumbnail.response.headers.get('cache-control'), 'no-store');
      await expectStatus(`/api/images/${uploadedImageId}/content?thumbnail=1`, 401);
      await expectStatus(`/api/images/${uploadedImageId}`, 403, { method: 'DELETE', cookie: operatorCookie });
      await expectStatus(`/api/images/${uploadedImageId}`, 204, { method: 'DELETE', cookie: adminCookie });
      uploadedImageId = null;
    });

    await context.test('only versioned static code is immutable; HTML and APIs remain no-store', async () => {
      const loginPage = await fetch(`${baseUrl}/login`);
      assert.equal(loginPage.headers.get('cache-control'), 'no-store');
      const html = await loginPage.text();
      const assetPath = html.match(/src="(\/assets\/login\.js\?v=[a-f0-9]+)"/)[1];
      const asset = await fetch(`${baseUrl}${assetPath}`);
      assert.match(asset.headers.get('cache-control'), /public.*immutable/);
      const unversioned = await fetch(`${baseUrl}/assets/login.js`);
      assert.match(unversioned.headers.get('cache-control'), /must-revalidate/);
      // Explicit revalidation: Node fetch otherwise injects no-cache for a
      // conditional request and deliberately bypasses Express's fresh check.
      const notModified = await fetch(`${baseUrl}${assetPath}`, { headers: { 'If-None-Match': asset.headers.get('etag'), 'Cache-Control': 'max-age=0' } });
      assert.equal(notModified.status, 304);
      const remoteSource = await (await fetch(`${baseUrl}/assets/remote.js`)).text();
      const vendorPath = remoteSource.match(/from '(\/vendor\/novnc-[^']+)'/)[1];
      await expectStatus(vendorPath, 401);
      const vendor = await expectStatus(vendorPath, 200, { cookie: operatorCookie });
      assert.match(vendor.response.headers.get('cache-control'), /private.*immutable/);
    });

    await context.test('cashiers can answer WhatsApp Publi and access Textos; publicist is not a role', async () => {
      const { payload } = await expectStatus('/api/me', 200, { cookie: operatorCookie });
      assert.deepEqual(Object.keys(payload.user.services), ['whatsapp', 'telegram', 'textos', 'whatsapp2']);
      assert.equal(payload.user.canManageMedia, false);
      await expectStatus('/remote', 200, { cookie: operatorCookie });
      await expectStatus('/api/images', 200, { cookie: operatorCookie });
      await expectStatus('/api/control/release', 200, { method: 'POST', cookie: adminCookie });
      await expectStatus('/api/control/request', 200, { method: 'POST', cookie: operatorCookie });
      const active = await expectStatus('/api/apps/whatsapp2/activate', 200, { method: 'POST', cookie: operatorCookie });
      assert.equal(active.payload.active, 'whatsapp2');
      await expectStatus('/api/control/release', 200, { method: 'POST', cookie: operatorCookie });
      await expectStatus('/remote?workspace=unknown', 403, { cookie: operatorCookie });
      await expectStatus('/api/images/not-a-uuid/content', 400, { cookie: operatorCookie });
      await expectStatus('/api/admin/users', 400, { method: 'POST', cookie: adminCookie, body: { username: 'obsolete-role-test', password: 'test-password-long-enough', role: 'publicist' } });
    });

    await context.test('cashier PDF recovery requires origin and reports success or a missing document', async () => {
      await expectStatus('/api/control/release', 200, { method: 'POST', cookie: adminCookie });
      await expectStatus('/api/control/request', 200, { method: 'POST', cookie: operatorCookie });
      const wrongOrigin = await fetch(`${baseUrl}/api/apps/textos/reopen`, {
        method: 'POST', headers: { Cookie: operatorCookie, Origin: 'https://another.example' }
      });
      assert.equal(wrongOrigin.status, 403);
      const result = await request('/api/apps/textos/reopen', { method: 'POST', cookie: operatorCookie });
      assert.ok([200, 404].includes(result.response.status), JSON.stringify(result.payload));
      if (result.response.status === 200) assert.equal(result.payload.active, 'textos');
      else assert.match(result.payload.error, /PDF.*no está disponible/);
      await expectStatus('/api/control/release', 200, { method: 'POST', cookie: operatorCookie });
    });

    await context.test('uppercase UUID cannot bypass self-protection and long passwords are rejected', async () => {
      const { payload } = await expectStatus('/api/me', 200, { cookie: adminCookie });
      await expectStatus(`/api/admin/users/${payload.user.id.toUpperCase()}`, 400, { method: 'PATCH', cookie: adminCookie, body: { enabled: false } });
      await expectStatus('/api/admin/users', 400, { method: 'POST', cookie: adminCookie, body: { username: 'long-password-test', password: 'x'.repeat(73), role: 'cashier' } });
      await expectStatus('/api/login', 401, { method: 'POST', body: { username: { invalid: true }, password: [] } });
      await expectStatus(`/api/admin/users/${payload.user.id}`, 204, { method: 'PATCH', cookie: adminCookie, body: { enabled: true } });
      await expectStatus('/api/admin/users', 409, { method: 'POST', cookie: adminCookie, body: { username: credentials.admin.username, password: 'duplicate-test-password-long-enough', role: 'admin' } });
    });

    await context.test('a PNG signature alone is not accepted as an image', async () => {
      const form = new FormData();
      form.append('image', new Blob([onePixelPng.subarray(0, 8)], { type: 'image/png' }), 'invalid.png');
      await expectStatus('/api/images', 400, { method: 'POST', cookie: operatorCookie, body: form });
    });
  } finally {
    if (adminCookie) {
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

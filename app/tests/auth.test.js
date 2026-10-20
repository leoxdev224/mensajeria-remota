import test, { after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

// Unit tests never connect to PostgreSQL or load private .env credentials.
Object.assign(process.env, {
  DB_HOST: '127.0.0.1', DB_NAME: 'test', DB_USER: 'test',
  DB_PASSWORD: 'test-only-database-password',
  JWT_SECRET: 'test-only-session-secret-at-least-32-characters',
  SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: 'test-only-admin-password',
  SEED_OPERATOR_USERNAME: 'operator', SEED_OPERATOR_PASSWORD: 'test-only-operator-password',
  DESKTOP_HOST: '127.0.0.1', DESKTOP_CONTROL_TOKEN: 'test-only-desktop-secret-at-least-32-characters',
  COOKIE_SECURE: 'false'
});
const { pool } = await import('../src/db.js');
const { authenticateRequest, createSessionToken, requireRole, requireSameOrigin, getClientIp } = await import('../src/auth.js');
const user = { id: 'user-id', username: 'admin', role: 'admin', enabled: true };
afterEach(() => mock.restoreAll());
after(() => pool.end());

test('an existing session remains valid for a user with legacy MFA data', async () => {
  mock.method(pool, 'query', async () => ({ rows: [{ ...user, session_id: 'session-id', totp_secret_enc: 'legacy-unused-value' }] }));
  const token = createSessionToken(user, 'session-id');
  const authenticated = await authenticateRequest({ headers: { cookie: `shared_messenger_session=${token}` } });
  assert.equal(authenticated.id, user.id);
  assert.equal(authenticated.sessionId, 'session-id');
});

test('revoked or missing sessions cannot authenticate', async () => {
  mock.method(pool, 'query', async () => ({ rows: [] }));
  const token = createSessionToken(user, 'session-id');
  assert.equal(await authenticateRequest({ headers: { cookie: `shared_messenger_session=${token}` } }), null);
  assert.equal(await authenticateRequest({ headers: {} }), null);
});

test('invalid tokens and disabled users cannot authenticate', async () => {
  mock.method(pool, 'query', async () => ({ rows: [{ ...user, enabled: false }] }));
  const token = createSessionToken(user, 'session-id');
  assert.equal(await authenticateRequest({ headers: { cookie: `shared_messenger_session=${token}` } }), null);
  assert.equal(await authenticateRequest({ headers: { cookie: 'shared_messenger_session=invalid' } }), null);
});

test('operators cannot use admin routes', () => {
  let status;
  let advanced = false;
  const response = { status(code) { status = code; return this; }, json() {} };
  requireRole('admin')({ user: { role: 'operator' } }, response, () => { advanced = true; });
  assert.equal(status, 403);
  assert.equal(advanced, false);
});

test('write requests must originate from the portal', () => {
  const response = { status(code) { assert.equal(code, 403); return this; }, json() {} };
  let advanced = false;
  requireSameOrigin({ headers: { host: 'panel.test', origin: 'https://another.test', 'x-forwarded-proto': 'https' } }, response, () => { advanced = true; });
  assert.equal(advanced, false);
  requireSameOrigin({ headers: { host: 'panel.test', origin: 'https://panel.test', 'x-forwarded-proto': 'https' } }, response, () => { advanced = true; });
  assert.equal(advanced, true);
});

test('client-injected leftmost IP does not override the trusted proxy hop', () => {
  const request = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '198.51.100.22, 203.0.113.5' } };
  assert.equal(getClientIp(request), '203.0.113.5');
  request.headers['x-forwarded-for'] = '198.51.100.99, 203.0.113.5';
  assert.equal(getClientIp(request), '203.0.113.5');
});

test('recent last_seen avoids an UPDATE without caching authorization', async () => {
  const calls = [];
  mock.method(pool, 'query', async sql => { calls.push(sql); return { rows: [{ ...user, session_id: 'session-id', last_seen_at: new Date() }] }; });
  const headers = { cookie: `shared_messenger_session=${createSessionToken(user, 'session-id')}` };
  await authenticateRequest({ headers });
  await authenticateRequest({ headers });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(sql => sql.includes('SELECT')));
});

test('old last_seen is touched with the existing atomic database condition', async () => {
  const calls = [];
  mock.method(pool, 'query', async sql => { calls.push(sql); return { rows: [{ ...user, session_id: 'session-id', last_seen_at: new Date(Date.now() - 120000) }] }; });
  await authenticateRequest({ headers: { cookie: `shared_messenger_session=${createSessionToken(user, 'session-id')}` } });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /UPDATE sessions.*last_seen_at/s);
});

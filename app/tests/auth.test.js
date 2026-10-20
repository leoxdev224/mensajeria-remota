import test, { after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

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
const { pool, initializeDatabase } = await import('../src/db.js');
const { authenticateRequest, createSessionToken, requireAuth, requireRole, requireSameOrigin, getClientIp } = await import('../src/auth.js');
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

test('cashiers cannot use admin routes', () => {
  let status;
  let advanced = false;
  const response = { status(code) { status = code; return this; }, json() {} };
  requireRole('admin')({ user: { role: 'cashier' } }, response, () => { advanced = true; });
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

test('new tokens carry identity only, not a stale authorization role', () => {
  const claims = jwt.verify(createSessionToken(user, 'session-id'), process.env.JWT_SECRET, { algorithms: ['HS256'] });
  assert.equal(claims.sub, user.id);
  assert.equal(claims.sid, 'session-id');
  assert.equal(Object.hasOwn(claims, 'role'), false);
  assert.ok(claims.exp > claims.iat);
});

test('legacy tokens remain valid but their role never overrides the database', async () => {
  mock.method(pool, 'query', async () => ({ rows: [{ ...user, role: 'cashier', session_id: 'session-id', last_seen_at: new Date() }] }));
  const token = jwt.sign({ sub: user.id, sid: 'session-id', role: 'admin' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const authenticated = await authenticateRequest({ headers: { cookie: `shared_messenger_session=${token}` } });
  assert.equal(authenticated.role, 'cashier');
  assert.equal(authenticated.sessionId, 'session-id');
});

test('authentication middleware advances only with a current valid session', async () => {
  mock.method(pool, 'query', async () => ({ rows: [{ ...user, session_id: 'session-id', last_seen_at: new Date() }] }));
  const request = { headers: { cookie: `shared_messenger_session=${createSessionToken(user, 'session-id')}` } };
  let advanced = 0; let status;
  const response = { status(code) { status = code; return this; }, json() {} };
  const middleware = requireAuth();
  await middleware(request, response, () => { advanced++; });
  assert.equal(advanced, 1); assert.equal(request.user.id, user.id);
  await middleware({ headers: {} }, response, () => { advanced++; });
  assert.equal(status, 401); assert.equal(advanced, 1);
});

test('schema initialization uses workspace locks without recreating obsolete control locks', async () => {
  const queries = [];
  await initializeDatabase({ query: async (sql, values) => { queries.push({ sql, values }); return { rows: [] }; } });
  assert.ok(queries.some(({ sql }) => /CREATE TABLE IF NOT EXISTS workspace_locks/.test(sql)));
  assert.ok(queries.some(({ sql }) => /controller_session_id UUID REFERENCES sessions/.test(sql)));
  assert.equal(queries.some(({ sql }) => /\bcontrol_locks\b/.test(sql)), false);
  assert.equal(queries.some(({ sql }) => /DROP TABLE/i.test(sql)), false);
  assert.ok(queries.some(({ sql }) => /role IN \('operator', 'publicist'\)/.test(sql)));
  assert.deepEqual(queries.filter(({ sql }) => /INSERT INTO users/.test(sql)).map(({ values }) => values[2]), ['admin', 'cashier']);
});

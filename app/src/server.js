import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { pool, closeDatabase } from './db.js';
import {
  authenticateRequest,
  clearSessionCookie,
  createSessionToken,
  getClientIp,
  hashIp,
  requireAuth,
  requirePageAuth,
  requireRole,
  requireSameOrigin,
  sameOrigin,
  setSessionCookie
} from './auth.js';
import { audit } from './audit.js';
import { ROLES, SERVICES, canAccessWorkspace, defaultWorkspace, allowedServices, normalizeUuid, validPassword } from './access.js';
import { allowLogin, clearAccountAttempts } from './throttle.js';
import { RemoteGateway } from './remote-gateway.js';
import { mediaDirectoryFor, cachedLibraryUsage, imageThumbnail, limitUploads, upload, saveImage, deleteImage, recoverMedia, cleanupStaging } from './media.js';
import { loadAssets } from './assets.js';

const app = express();
const server = http.createServer(app);
const publicDirectory = path.resolve('/opt/portal/public');
const vendorDirectory = '/opt/portal/node_modules/@novnc/novnc';
let site;

app.set('trust proxy', config.trustedProxyHops);
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.maxHeadersCount = 60;
app.disable('x-powered-by');
app.use((request, response, next) => {
  response.set({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'; form-action 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:",
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin'
  });
  if (config.cookieSecure) response.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
app.use(express.json({ limit: '16kb', strict: true }));
app.param('id', (request, response, next, value) => {
  const id = normalizeUuid(value);
  if (!id) return response.status(400).json({ error: 'Identificador no válido.' });
  request.params.id = id; next();
});
function workspaceFor(request) {
  const workspace = request.query.workspace || defaultWorkspace(request.user.role);
  if (typeof workspace !== 'string' || !canAccessWorkspace(request.user.role, workspace)) {
    const error = new Error('No tenés acceso a este espacio.'); error.status = 403; throw error;
  }
  return workspace;
}
const desktopFor = () => config.desktop;
const gateway = new RemoteGateway(server, {
  desktopFor, sameOrigin,
  canInput: async (user, workspace) => {
    const { rows: [row] } = await pool.query(
      `SELECT u.role FROM workspace_locks l JOIN sessions s ON s.id=l.controller_session_id JOIN users u ON u.id=s.user_id
       WHERE l.workspace=$1 AND l.controller_session_id=$2 AND l.expires_at>NOW()
         AND s.revoked_at IS NULL AND s.expires_at>NOW() AND u.enabled=TRUE`, [workspace, user.sessionId]);
    return !!row && canAccessWorkspace(row.role, workspace);
  },
  auditView: (request, workspace) => audit(request, 'remote_view_started', { target: workspace })
});

function asyncRoute(handler) {
  return (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);
}

function safeUser(user) {
  return { id: user.id, username: user.username, role: user.role, enabled: user.enabled, services: allowedServices(user.role), workspace: defaultWorkspace(user.role), canManageMedia: user.role === 'admin' };
}

function validateUsername(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{3,64}$/.test(value);
}

function normalizeTags(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  const tags = [...new Set(source.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))];
  if (tags.length > 10 || tags.some((tag) => !/^[a-z0-9_-]{1,24}$/.test(tag))) return null;
  return tags;
}

async function beginAdminMutation(client, user) {
  await client.query('BEGIN');
  await client.query("SELECT pg_advisory_xact_lock(hashtext('admin-user-mutations'))");
  const { rows: [actor] } = await client.query(
    `SELECT u.id FROM users u JOIN sessions s ON s.user_id=u.id
     WHERE u.id=$1 AND u.role='admin' AND u.enabled=TRUE AND s.id=$2
     AND s.revoked_at IS NULL AND s.expires_at>NOW()`, [user.id, user.sessionId]);
  if (!actor) { const error = new Error('Acceso administrativo revocado.'); error.status = 403; throw error; }
}

async function controlState(user, workspace) {
  const { rows: [row] } = await pool.query(
    `SELECT l.controller_user_id, l.controller_session_id, l.expires_at, u.username
     FROM workspace_locks l LEFT JOIN users u ON u.id=l.controller_user_id
     LEFT JOIN sessions s ON s.id=l.controller_session_id
     WHERE l.workspace=$1 AND (l.controller_session_id IS NULL OR (s.revoked_at IS NULL AND s.expires_at>NOW() AND u.enabled=TRUE))`, [workspace]);
  const active = row?.controller_session_id && row.expires_at && new Date(row.expires_at)>new Date();
  return { workspace, controllerUserId: active ? row.controller_user_id : null, controllerUsername: active ? row.username : null,
    expiresAt: active ? row.expires_at : null, canControl: !!(active && row.controller_session_id === user.sessionId) };
}

async function desktopControl(workspace, pathname, method = 'GET', timeoutMs = 4_000) {
  const target = desktopFor(workspace);
  const response = await fetch(`http://${target.host}:${target.controlPort}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${target.controlToken}` },
    signal: AbortSignal.timeout(timeoutMs)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || `Desktop control returned ${response.status}`);
    error.desktopCode = payload.error;
    throw error;
  }
  return payload;
}

app.get('/health', asyncRoute(async (_request, response) => {
  await pool.query('SELECT 1');
  response.json({ ok: true });
}));

app.get('/', asyncRoute(async (request, response) => {
  const user = await authenticateRequest(request);
  response.redirect(user ? '/app' : '/login');
}));
app.get('/login', (_request, response) => response.type('html').send(site.pages.login));
app.get('/app', requirePageAuth, (_request, response) => response.type('html').send(site.pages.app));
app.get('/remote', requirePageAuth, (request, response, next) => {
  try { workspaceFor(request); response.type('html').send(site.pages.remote); } catch (error) { next(error); }
});
app.get('/assets/:file', (request, response) => {
  const asset = site.assets.get(request.params.file);
  if (!asset) return response.sendStatus(404);
  response.type(path.extname(request.params.file)).set({ ETag: asset.etag,
    'Cache-Control': request.query.v === site.version ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate' });
  response.send(asset.body);
});
app.use('/vendor/novnc-:version', requireAuth(), (request, response, next) => {
  if (request.params.version !== site.vendorVersion) return response.sendStatus(404);
  next();
}, express.static(vendorDirectory, { maxAge: '1y', immutable: true,
  setHeaders: response => response.setHeader('Cache-Control', 'private, max-age=31536000, immutable') }));
// Compatibility for panels which were already open before the upgrade.
app.use('/vendor/novnc', requireAuth(), express.static(vendorDirectory, {
  setHeaders: response => response.setHeader('Cache-Control', 'private, max-age=0, must-revalidate') }));

app.post('/api/login', requireSameOrigin, asyncRoute(async (request, response) => {
  const { username, password } = request.body || {};
  if (!validateUsername(username) || typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > 72) {
    return response.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
  }
  if (!await allowLogin(getClientIp(request), username)) {
    response.set('Retry-After', '900');
    return response.status(429).json({ error: 'Demasiados intentos. Probá nuevamente en unos minutos.' });
  }
  const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
  const user = result.rows[0];
  const passwordOk = user && user.enabled && await bcrypt.compare(String(password || ''), user.password_hash);
  if (!passwordOk) {
    await audit(request, 'login_failed', { target: typeof username === 'string' ? username.slice(0, 64) : null });
    return response.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
  }

  await clearAccountAttempts(username);
  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 3_600_000);
  await pool.query(
    `INSERT INTO sessions (id, user_id, expires_at, ip_hash, user_agent) VALUES ($1, $2, $3, $4, $5)`,
    [sessionId, user.id, expiresAt, hashIp(request), String(request.headers['user-agent'] || '').slice(0, 512)]
  );
  setSessionCookie(response, createSessionToken(user, sessionId));
  request.user = user;
  await audit(request, 'login_succeeded');
  response.json({ user: safeUser(user) });
}));

app.post('/api/logout', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE id = $1', [request.user.sessionId]);
  gateway.revokeSession(request.user.sessionId);
  clearSessionCookie(response);
  await audit(request, 'logout');
  response.status(204).end();
}));

app.get('/api/me', requireAuth(), asyncRoute(async (request, response) => {
  response.json({ user: safeUser(request.user), control: await controlState(request.user, workspaceFor(request)) });
}));

app.get('/api/sessions', requireAuth(), asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT id, created_at, last_seen_at, expires_at, user_agent
     FROM sessions
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
     ORDER BY last_seen_at DESC`,
    [request.user.id]
  );
  response.json({
    sessions: result.rows.map((session) => ({
      ...session,
      current: session.id === request.user.sessionId,
      user_agent: String(session.user_agent || '').slice(0, 180)
    }))
  });
}));

app.delete('/api/sessions/:id', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  if (request.params.id === request.user.sessionId) return response.status(400).json({ error: 'Usá Cerrar sesión para finalizar la sesión actual.' });
  const result = await pool.query(
    'UPDATE sessions SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id',
    [request.params.id, request.user.id]
  );
  if (!result.rowCount) return response.status(404).json({ error: 'Sesión no encontrada.' });
  gateway.revokeSession(request.params.id);
  await audit(request, 'session_revoked', { target: request.params.id });
  response.status(204).end();
}));

app.post('/api/sessions/revoke-others', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query(
    'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL AND expires_at > NOW()',
    [request.user.id, request.user.sessionId]
  );
  gateway.revokeOtherSessions(request.user.id, request.user.sessionId);
  await audit(request, 'other_sessions_revoked', { details: { count: result.rowCount } });
  response.json({ revoked: result.rowCount });
}));

app.get('/api/control', requireAuth(), asyncRoute(async (request, response) => {
  response.json(await controlState(request.user, workspaceFor(request)));
}));
app.post('/api/control/request', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const workspace = workspaceFor(request);
  const result = await pool.query(
    `UPDATE workspace_locks l SET controller_user_id=$1, controller_session_id=$2,
       expires_at=NOW()+$3*INTERVAL '1 second', updated_at=NOW()
     WHERE workspace=$4 AND (controller_session_id IS NULL OR expires_at<=NOW() OR controller_session_id=$2
       OR NOT EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=l.controller_session_id AND s.revoked_at IS NULL AND s.expires_at>NOW() AND u.enabled=TRUE))
     RETURNING workspace`, [request.user.id, request.user.sessionId, config.controlTtlSeconds, workspace]);
  if (!result.rowCount) return response.status(409).json({ error: 'Otra persona ya tiene el control.' });
  await audit(request, 'remote_control_acquired', { target: workspace });
  response.json(await controlState(request.user, workspace));
}));
app.post('/api/control/takeover', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const workspace = workspaceFor(request);
  await pool.query("UPDATE workspace_locks SET controller_user_id=$1, controller_session_id=$2, expires_at=NOW()+$3*INTERVAL '1 second', updated_at=NOW() WHERE workspace=$4", [request.user.id, request.user.sessionId, config.controlTtlSeconds, workspace]);
  await audit(request, 'remote_control_taken_over', { target: workspace });
  response.json(await controlState(request.user, workspace));
}));
app.post('/api/control/heartbeat', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query("UPDATE workspace_locks SET expires_at=NOW()+$1*INTERVAL '1 second', updated_at=NOW() WHERE workspace=$2 AND controller_session_id=$3 AND expires_at>NOW()", [config.controlTtlSeconds, workspaceFor(request), request.user.sessionId]);
  response.json({ canControl: !!result.rowCount });
}));
app.post('/api/control/release', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const workspace = workspaceFor(request);
  await pool.query("UPDATE workspace_locks SET controller_user_id=NULL, controller_session_id=NULL, expires_at=NULL WHERE workspace=$1 AND (controller_session_id=$2 OR $3='admin')", [workspace, request.user.sessionId, request.user.role]);
  await audit(request, 'remote_control_released', { target: workspace });
  response.json(await controlState(request.user, workspace));
}));
app.get('/api/apps', requireAuth(), asyncRoute(async (request, response) => {
  const workspace = workspaceFor(request);
  try { response.json({ ...await desktopControl(workspace, '/status'), workspace }); }
  catch { response.status(503).json({ error: 'El espacio todavía se está iniciando.' }); }
}));
app.post('/api/apps/:service/activate', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const service = SERVICES[request.params.service];
  if (!service || !canAccessWorkspace(request.user.role, service.workspace)) return response.status(403).json({ error: 'Aplicación no permitida.' });
  const control = await controlState(request.user, service.workspace);
  if (!control.canControl) return response.status(409).json({ error: 'Empezá a usar este espacio antes de cambiar de aplicación.' });
  try {
    const result = await desktopControl(service.workspace, `/activate/${request.params.service}`, 'POST');
    await audit(request, 'remote_app_activated', { target: request.params.service });
    response.json(result);
  } catch { response.status(503).json({ error: 'La aplicación todavía se está iniciando.' }); }
}));

app.post('/api/apps/textos/reopen', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const service = SERVICES.textos;
  if (!canAccessWorkspace(request.user.role, service.workspace)) return response.status(403).json({ error: 'Aplicación no permitida.' });
  const control = await controlState(request.user, service.workspace);
  if (!control.canControl) return response.status(409).json({ error: 'Elegí Empezar a usar antes de reabrir el PDF.' });
  try {
    const result = await desktopControl(service.workspace, '/reopen/textos', 'POST', 8_000);
    await audit(request, 'remote_texts_reopened', { target: 'textos' });
    response.json(result);
  } catch (error) {
    if (error.desktopCode === 'texts_pdf_missing') return response.status(404).json({ error: 'El PDF de textos no está disponible. Pedile al administrador que lo cargue.' });
    response.status(503).json({ error: 'No se pudo reabrir el PDF. Probá nuevamente en unos segundos.' });
  }
}));

app.get('/api/images', requireAuth(), asyncRoute(async (request, response) => {
  const workspace = workspaceFor(request);
  const search = String(request.query.q || '').trim().slice(0, 80);
  const page = request.query.page === undefined ? 1 : Number(request.query.page);
  if (!Number.isSafeInteger(page) || page < 1 || page > 2000) return response.status(400).json({ error: 'Página no válida.' });
  const pageSize = 50;
  const [result, usageResult] = await Promise.all([
    pool.query(
      `SELECT m.id, m.original_name, m.stored_name, m.mime_type, m.bytes, m.tags, m.created_at, u.username AS uploaded_by
       FROM media_files m JOIN users u ON u.id = m.uploaded_by
       WHERE m.workspace=$2 AND ($1 = '' OR m.original_name ILIKE '%' || $1 || '%' OR array_to_string(m.tags, ',') ILIKE '%' || $1 || '%')
       ORDER BY m.created_at DESC, m.id DESC LIMIT $3 OFFSET $4`,
      [search, workspace, pageSize + 1, (page - 1) * pageSize]
    ),
    cachedLibraryUsage(mediaDirectoryFor(workspace))
  ]);
  response.json({
    images: result.rows.slice(0, pageSize),
    pagination: { page, pageSize, hasMore: result.rows.length > pageSize },
    usage: {
      count: usageResult.count,
      bytes: usageResult.bytes,
      maxFiles: config.maxMediaFiles,
      maxBytes: config.mediaQuotaMb * 1024 * 1024
    }
  });
}));

app.post('/api/images', requireAuth(), requireSameOrigin, (request, _response, next) => {
  try { workspaceFor(request); next(); } catch (error) { next(error); }
}, limitUploads, (request, response, next) => {
  upload.single('image')(request, response, error => {
    if (error) { response.locals.releaseUpload?.(); return response.status(400).json({ error: 'Imagen inválida o demasiado grande.' }); }
    response.locals.beginUploadProcessing?.();
    next();
  });
}, asyncRoute(async (request, response) => {
  try {
    if (!request.file) return response.status(400).json({ error: 'Seleccioná una imagen PNG, JPG, GIF o WebP.' });
    if (request.aborted || response.destroyed) { await fs.unlink(request.file.path).catch(() => {}); return; }
    const tags = normalizeTags(request.body?.tags);
    if (!tags) { await fs.unlink(request.file.path).catch(() => {}); return response.status(400).json({ error: 'Etiquetas no válidas.' }); }
    const image = await saveImage(request, workspaceFor(request), tags);
    await audit(request, 'image_uploaded', { target: image.id });
    response.status(201).json(image);
  } finally { response.locals.releaseUpload?.(); }
}));
app.patch('/api/images/:id', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const tags = normalizeTags(request.body?.tags);
  if (!tags) return response.status(400).json({ error: 'Etiquetas no válidas.' });
  const result = await pool.query('UPDATE media_files SET tags=$1 WHERE id=$2 AND workspace=$3 RETURNING id', [tags, request.params.id, workspaceFor(request)]);
  if (!result.rowCount) return response.status(404).json({ error: 'Imagen no encontrada.' });
  await audit(request, 'image_tags_updated', { target: request.params.id, details: { tags } });
  response.status(204).end();
}));
app.get('/api/images/:id/content', requireAuth(), asyncRoute(async (request, response) => {
  const workspace = workspaceFor(request);
  const { rows: [image] } = await pool.query('SELECT stored_name FROM media_files WHERE id=$1 AND workspace=$2', [request.params.id, workspace]);
  if (!image || !/^[a-f0-9-]+\.(?:webp|png|jpg|gif)$/.test(image.stored_name)) return response.status(404).json({ error: 'Imagen no encontrada.' });
  if (request.query.thumbnail === '1') {
    const thumbnail = await imageThumbnail(mediaDirectoryFor(workspace), image.stored_name);
    return response.type('image/webp').set('X-Content-Type-Options', 'nosniff').send(thumbnail);
  }
  response.type(path.extname(image.stored_name)).set({ 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' });
  response.sendFile(path.join(mediaDirectoryFor(workspace), image.stored_name));
}));
app.delete('/api/images/:id', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const image = await deleteImage(request.params.id, workspaceFor(request));
  if (!image) return response.status(404).json({ error: 'Imagen no encontrada.' });
  await audit(request, 'image_deleted', { target: request.params.id });
  response.status(204).end();
}));

app.get('/api/admin/users', requireAuth(), requireRole('admin'), asyncRoute(async (_request, response) => {
  const result = await pool.query('SELECT id, username, role, enabled, created_at, updated_at FROM users ORDER BY username');
  response.json({ users: result.rows.map(safeUser) });
}));

app.post('/api/admin/users', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const { username, password, role } = request.body || {};
  if (!validateUsername(username) || !validPassword(password) || !ROLES.includes(role)) {
    return response.status(400).json({ error: 'Revisá usuario, contraseña (12+ caracteres y hasta 72 bytes) y rol.' });
  }
  const id = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(password, 12);
  const client = await pool.connect();
  try {
    await beginAdminMutation(client, request.user);
    await client.query(
      'INSERT INTO users (id, username, password_hash, role) VALUES ($1, $2, $3, $4)',
      [id, username, passwordHash, role]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') return response.status(409).json({ error: 'Ese usuario ya existe.' });
    throw error;
  } finally { client.release(); }
  await audit(request, 'user_created', { target: id, details: { username, role } });
  response.status(201).json({ id, username, role, enabled: true });
}));

app.patch('/api/admin/users/:id', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const { enabled, password, role } = request.body || {};
  if (typeof enabled !== 'undefined' && typeof enabled !== 'boolean') return response.status(400).json({ error: 'Estado no válido.' });
  if (typeof password !== 'undefined' && !validPassword(password)) return response.status(400).json({ error: 'La contraseña debe tener 12+ caracteres y hasta 72 bytes UTF-8.' });
  if (typeof role !== 'undefined' && !ROLES.includes(role)) return response.status(400).json({ error: 'Rol no válido.' });
  if (request.params.id === request.user.id && (enabled === false || (role && role !== 'admin'))) return response.status(400).json({ error: 'No podés desactivar ni degradar tu propia cuenta.' });
  if ([enabled, password, role].every(v => v === undefined)) return response.status(400).json({ error: 'No hay cambios para aplicar.' });
  const passwordHash = password === undefined ? null : await bcrypt.hash(password, 12);
  const client = await pool.connect();
  try {
    await beginAdminMutation(client, request.user);
    const { rows: [current] } = await client.query('SELECT id, role, enabled FROM users WHERE id=$1 FOR UPDATE', [request.params.id]);
    if (!current) { await client.query('ROLLBACK'); return response.status(404).json({ error: 'Usuario no encontrado.' }); }
    if (current.role === 'admin' && current.enabled && (enabled === false || (role && role !== 'admin'))) {
      const { rows: [admins] } = await client.query("SELECT count(*)::int AS count FROM users WHERE role='admin' AND enabled=TRUE");
      if (admins.count <= 1) { await client.query('ROLLBACK'); return response.status(409).json({ error: 'Debe quedar al menos un administrador activo.' }); }
    }
    await client.query('UPDATE users SET enabled=COALESCE($1,enabled), role=COALESCE($2,role), password_hash=COALESCE($3,password_hash), updated_at=NOW() WHERE id=$4', [enabled ?? null, role ?? null, passwordHash, request.params.id]);
    if (enabled === false || passwordHash || role) {
      await client.query('UPDATE sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [request.params.id]);
      await client.query('UPDATE workspace_locks SET controller_user_id=NULL, controller_session_id=NULL, expires_at=NULL WHERE controller_user_id=$1', [request.params.id]);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  if (enabled === false || passwordHash || role) gateway.revokeUser(request.params.id);
  await audit(request, 'user_updated', { target: request.params.id, details: { enabled, role, passwordChanged: !!passwordHash } });
  response.status(204).end();
}));

app.get('/api/admin/audit', requireAuth(), requireRole('admin'), asyncRoute(async (_request, response) => {
  const result = await pool.query(
    `SELECT a.id, a.event_type, a.target, a.details, a.created_at, u.username
     FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
     ORDER BY a.created_at DESC LIMIT 200`
  );
  response.json({ events: result.rows });
}));

app.use((error, _request, response, _next) => {
  console.error('Request failed:', error.code || error.name);
  if (response.headersSent) return;
  const status = [400, 403, 409, 413, 429].includes(error.status) ? error.status : 500;
  response.status(status).json({ error: status === 500 ? 'Ocurrió un error inesperado.' : error.message });
});

async function start() {
  site = await loadAssets(publicDirectory, vendorDirectory);
  await recoverMedia();
  await runHousekeeping();
  setInterval(() => runHousekeeping().catch((error) => console.error('Housekeeping failed', error)), 60_000).unref();
  server.listen(config.port, '0.0.0.0', () => console.log(`Portal listening on ${config.port}`));
}

async function runHousekeeping() {
  await cleanupStaging();
  await pool.query("DELETE FROM sessions WHERE (expires_at < NOW() OR revoked_at IS NOT NULL) AND created_at < NOW() - INTERVAL '30 days'");
  await pool.query('DELETE FROM login_throttles WHERE expires_at<NOW()');
  await pool.query("DELETE FROM audit_logs WHERE created_at < NOW() - ($1::text || ' days')::interval", [config.auditRetentionDays]);
}

async function shutdown(signal) {
  console.log(`Received ${signal}, stopping`);
  gateway.close();
  server.close(async () => {
    await closeDatabase();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
start().catch((error) => { console.error(error); process.exit(1); });

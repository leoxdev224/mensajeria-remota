import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from './config.js';
import { initializeDatabase, pool, closeDatabase } from './db.js';
import {
  authenticateRequest,
  clearSessionCookie,
  createSessionToken,
  getClientIp,
  hashIp,
  requireAuth,
  requireRole,
  requireSameOrigin,
  setSessionCookie
} from './auth.js';
import { audit } from './audit.js';
import { verifyTotp } from './totp.js';

const app = express();
const server = http.createServer(app);
const wsServer = new WebSocketServer({ noServer: true, clientTracking: false });
const mediaDirectory = '/data/media';
const publicDirectory = path.resolve('/opt/portal/public');
const loginAttempts = new Map();
let controlCache = { expires: 0, controllerId: null, expiresAt: null, username: null };

app.set('trust proxy', 1);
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
app.use(express.json({ limit: '256kb' }));

function asyncRoute(handler) {
  return (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);
}

function safeUser(user) {
  return { id: user.id, username: user.username, role: user.role, enabled: user.enabled, hasTotp: Boolean(user.totp_secret) };
}

function validateUsername(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{3,64}$/.test(value);
}

function validPassword(value) {
  return typeof value === 'string' && value.length >= 12 && value.length <= 256;
}

function isAllowedImage(buffer, mimeType) {
  const bytes = buffer.subarray(0, 12);
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const gif = bytes.length >= 6 && (bytes.subarray(0, 6).toString() === 'GIF87a' || bytes.subarray(0, 6).toString() === 'GIF89a');
  const webp = bytes.length >= 12 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
  return (mimeType === 'image/png' && png) || (mimeType === 'image/jpeg' && jpg) || (mimeType === 'image/gif' && gif) || (mimeType === 'image/webp' && webp);
}

const extensionFor = (mimeType) => ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }[mimeType]);
const upload = multer({
  storage: multer.diskStorage({
    destination: async (_request, _file, done) => {
      try { await fs.mkdir(mediaDirectory, { recursive: true }); done(null, mediaDirectory); } catch (error) { done(error); }
    },
    filename: (_request, file, done) => done(null, `${crypto.randomUUID()}${extensionFor(file.mimetype) || '.bin'}`)
  }),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 },
  fileFilter: (_request, file, done) => done(null, Boolean(extensionFor(file.mimetype)))
});

async function controlState(userId = null) {
  const result = await pool.query(
    `SELECT l.controller_user_id, l.expires_at, u.username
     FROM control_locks l LEFT JOIN users u ON u.id = l.controller_user_id
     WHERE l.singleton = TRUE`
  );
  const row = result.rows[0];
  const active = row?.controller_user_id && row.expires_at && new Date(row.expires_at) > new Date();
  return {
    controllerUserId: active ? row.controller_user_id : null,
    controllerUsername: active ? row.username : null,
    expiresAt: active ? row.expires_at : null,
    canControl: Boolean(active && userId && row.controller_user_id === userId)
  };
}

async function refreshControlCache() {
  if (Date.now() < controlCache.expires) return controlCache;
  const state = await controlState();
  controlCache = {
    expires: Date.now() + 250,
    controllerId: state.controllerUserId,
    expiresAt: state.expiresAt,
    username: state.controllerUsername
  };
  return controlCache;
}

function invalidateControlCache() {
  controlCache.expires = 0;
}

async function desktopControl(pathname, method = 'GET') {
  const response = await fetch(`http://${config.desktop.host}:${config.desktop.controlPort}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${config.desktop.controlToken}` },
    signal: AbortSignal.timeout(4_000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Desktop control returned ${response.status}`);
  return payload;
}

function cookieOptions() {
  return { httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', path: '/' };
}

app.get('/health', asyncRoute(async (_request, response) => {
  await pool.query('SELECT 1');
  response.json({ ok: true });
}));

app.get('/', asyncRoute(async (request, response) => {
  const user = await authenticateRequest(request);
  response.redirect(user ? '/app' : '/login');
}));
app.get('/login', (_request, response) => response.sendFile(path.join(publicDirectory, 'login.html')));
app.get('/app', requireAuth(), (_request, response) => response.sendFile(path.join(publicDirectory, 'app.html')));
app.get('/remote', requireAuth(), (_request, response) => response.sendFile(path.join(publicDirectory, 'remote.html')));
app.use('/assets', express.static(path.join(publicDirectory, 'assets'), { maxAge: 0 }));
app.use('/vendor/novnc', requireAuth(), express.static(path.join('/opt/portal/node_modules/@novnc/novnc'), { maxAge: '1h' }));

app.post('/api/login', requireSameOrigin, asyncRoute(async (request, response) => {
  const { username, password, totpCode } = request.body || {};
  const attemptKey = `${getClientIp(request)}:${String(username || '').toLowerCase()}`;
  const attempt = loginAttempts.get(attemptKey);
  if (attempt && attempt.until > Date.now()) return response.status(429).json({ error: 'Demasiados intentos. Probá nuevamente en unos minutos.' });

  const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
  const user = result.rows[0];
  const passwordOk = user && user.enabled && await bcrypt.compare(String(password || ''), user.password_hash);
  const totpOk = passwordOk && (!user.totp_secret || verifyTotp(totpCode, user.totp_secret));
  if (!totpOk) {
    const failures = (attempt?.failures || 0) + 1;
    loginAttempts.set(attemptKey, { failures, until: failures >= 5 ? Date.now() + 15 * 60_000 : 0 });
    await audit(request, 'login_failed', { target: typeof username === 'string' ? username.slice(0, 64) : null });
    return response.status(401).json({ error: 'Usuario, contraseña o código de verificación incorrecto.' });
  }

  loginAttempts.delete(attemptKey);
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
  clearSessionCookie(response);
  await audit(request, 'logout');
  response.status(204).end();
}));

app.get('/api/me', requireAuth(), asyncRoute(async (request, response) => {
  response.json({ user: safeUser(request.user), control: await controlState(request.user.id) });
}));

app.get('/api/control', requireAuth(), asyncRoute(async (request, response) => {
  response.json(await controlState(request.user.id));
}));

app.post('/api/control/request', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query(
    `UPDATE control_locks
     SET controller_user_id = $1,
         expires_at = NOW() + ($2::text || ' seconds')::interval,
         updated_at = NOW()
     WHERE singleton = TRUE
       AND (controller_user_id IS NULL OR expires_at IS NULL OR expires_at <= NOW() OR controller_user_id = $1)
     RETURNING controller_user_id`,
    [request.user.id, config.controlTtlSeconds]
  );
  invalidateControlCache();
  if (!result.rowCount) return response.status(409).json({ error: 'Otra persona ya tiene el control.', control: await controlState(request.user.id) });
  await audit(request, 'remote_control_acquired');
  response.json(await controlState(request.user.id));
}));

app.post('/api/control/takeover', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  await pool.query(
    `UPDATE control_locks SET controller_user_id = $1, expires_at = NOW() + ($2::text || ' seconds')::interval, updated_at = NOW() WHERE singleton = TRUE`,
    [request.user.id, config.controlTtlSeconds]
  );
  invalidateControlCache();
  await audit(request, 'remote_control_taken_over');
  response.json(await controlState(request.user.id));
}));

app.post('/api/control/heartbeat', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query(
    `UPDATE control_locks SET expires_at = NOW() + ($2::text || ' seconds')::interval, updated_at = NOW()
     WHERE singleton = TRUE AND controller_user_id = $1 AND expires_at > NOW()`,
    [request.user.id, config.controlTtlSeconds]
  );
  invalidateControlCache();
  response.json({ canControl: Boolean(result.rowCount) });
}));

app.post('/api/control/release', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query(
    `UPDATE control_locks SET controller_user_id = NULL, expires_at = NULL, updated_at = NOW()
     WHERE singleton = TRUE AND (controller_user_id = $1 OR $2 = 'admin')`,
    [request.user.id, request.user.role]
  );
  invalidateControlCache();
  if (result.rowCount) await audit(request, 'remote_control_released');
  response.json(await controlState(request.user.id));
}));

app.get('/api/apps', requireAuth(), asyncRoute(async (_request, response) => {
  try {
    response.json(await desktopControl('/status'));
  } catch {
    response.status(503).json({ error: 'El selector de aplicaciones todavía no está disponible.' });
  }
}));

app.post('/api/apps/:service/activate', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  if (!['whatsapp', 'telegram'].includes(request.params.service)) {
    return response.status(404).json({ error: 'Aplicación no disponible.' });
  }
  const control = await controlState(request.user.id);
  if (!control.canControl) return response.status(409).json({ error: 'Tomá el control antes de cambiar de aplicación.' });
  try {
    const result = await desktopControl(`/activate/${request.params.service}`, 'POST');
    await audit(request, 'remote_app_activated', { target: request.params.service });
    response.json(result);
  } catch {
    response.status(503).json({ error: 'La aplicación remota todavía se está iniciando.' });
  }
}));

app.get('/api/images', requireAuth(), asyncRoute(async (_request, response) => {
  const result = await pool.query(
    `SELECT m.id, m.original_name, m.stored_name, m.mime_type, m.bytes, m.created_at, u.username AS uploaded_by
     FROM media_files m JOIN users u ON u.id = m.uploaded_by ORDER BY m.created_at DESC LIMIT 200`
  );
  response.json({ images: result.rows });
}));

app.post('/api/images', requireAuth(), requireSameOrigin, (request, response, next) => {
  upload.single('image')(request, response, (error) => {
    if (error) return response.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? `La imagen supera el máximo de ${config.maxUploadMb} MB.` : 'No se pudo recibir la imagen.' });
    next();
  });
}, asyncRoute(async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'Seleccioná una imagen PNG, JPG, GIF o WebP.' });
  const uploadPath = path.join(mediaDirectory, request.file.filename);
  const fileBytes = await fs.readFile(uploadPath);
  if (!isAllowedImage(fileBytes, request.file.mimetype)) {
    await fs.unlink(uploadPath).catch(() => {});
    return response.status(400).json({ error: 'El contenido del archivo no coincide con una imagen permitida.' });
  }
  const id = crypto.randomUUID();
  const originalName = path.basename(request.file.originalname).slice(0, 255);
  try {
    await pool.query(
      `INSERT INTO media_files (id, original_name, stored_name, mime_type, bytes, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, originalName, request.file.filename, request.file.mimetype, request.file.size, request.user.id]
    );
  } catch (error) {
    await fs.unlink(uploadPath).catch(() => {});
    throw error;
  }
  await audit(request, 'image_uploaded', { target: id, details: { originalName } });
  response.status(201).json({ id, originalName, storedName: request.file.filename, remotePath: `/shared/images/${request.file.filename}` });
}));

app.get('/api/images/:id/content', requireAuth(), asyncRoute(async (request, response) => {
  const result = await pool.query('SELECT original_name, stored_name, mime_type FROM media_files WHERE id = $1', [request.params.id]);
  const image = result.rows[0];
  if (!image) return response.status(404).json({ error: 'Imagen no encontrada.' });
  response.type(image.mime_type).set('Content-Disposition', `inline; filename="${image.original_name.replace(/["\\]/g, '')}"`);
  response.sendFile(path.join(mediaDirectory, image.stored_name));
}));

app.delete('/api/images/:id', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query('DELETE FROM media_files WHERE id = $1 RETURNING stored_name, original_name', [request.params.id]);
  if (!result.rowCount) return response.status(404).json({ error: 'Imagen no encontrada.' });
  await fs.unlink(path.join(mediaDirectory, result.rows[0].stored_name)).catch(() => {});
  await audit(request, 'image_deleted', { target: request.params.id, details: { originalName: result.rows[0].original_name } });
  response.status(204).end();
}));

app.get('/api/admin/users', requireAuth(), requireRole('admin'), asyncRoute(async (_request, response) => {
  const result = await pool.query('SELECT id, username, role, enabled, totp_secret, created_at, updated_at FROM users ORDER BY username');
  response.json({ users: result.rows.map(safeUser) });
}));

app.post('/api/admin/users', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const { username, password, role, totpSecret } = request.body || {};
  if (!validateUsername(username) || !validPassword(password) || !['admin', 'operator'].includes(role)) {
    return response.status(400).json({ error: 'Revisá usuario, contraseña (mínimo 12 caracteres) y rol.' });
  }
  if (totpSecret && !/^[A-Z2-7 ]{16,128}$/i.test(totpSecret)) return response.status(400).json({ error: 'El secreto TOTP no tiene un formato válido.' });
  const id = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(password, 12);
  try {
    await pool.query(
      'INSERT INTO users (id, username, password_hash, role, totp_secret) VALUES ($1, $2, $3, $4, $5)',
      [id, username, passwordHash, role, totpSecret ? totpSecret.replace(/\s/g, '') : null]
    );
  } catch (error) {
    if (error.code === '23505') return response.status(409).json({ error: 'Ese usuario ya existe.' });
    throw error;
  }
  await audit(request, 'user_created', { target: id, details: { username, role } });
  response.status(201).json({ id, username, role, enabled: true, hasTotp: Boolean(totpSecret) });
}));

app.patch('/api/admin/users/:id', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const { enabled, password, role } = request.body || {};
  if (typeof enabled !== 'undefined' && typeof enabled !== 'boolean') return response.status(400).json({ error: 'Estado no válido.' });
  if (typeof password !== 'undefined' && !validPassword(password)) return response.status(400).json({ error: 'La contraseña debe tener al menos 12 caracteres.' });
  if (typeof role !== 'undefined' && !['admin', 'operator'].includes(role)) return response.status(400).json({ error: 'Rol no válido.' });
  if (request.params.id === request.user.id && (enabled === false || role === 'operator')) return response.status(400).json({ error: 'No podés desactivar ni degradar tu propia cuenta.' });
  const current = await pool.query('SELECT id, username FROM users WHERE id = $1', [request.params.id]);
  if (!current.rowCount) return response.status(404).json({ error: 'Usuario no encontrado.' });
  const updates = [];
  const values = [];
  if (typeof enabled === 'boolean') { values.push(enabled); updates.push(`enabled = $${values.length}`); }
  if (typeof role === 'string') { values.push(role); updates.push(`role = $${values.length}`); }
  if (typeof password === 'string') { values.push(await bcrypt.hash(password, 12)); updates.push(`password_hash = $${values.length}`); }
  if (!updates.length) return response.status(400).json({ error: 'No hay cambios para aplicar.' });
  values.push(request.params.id);
  await pool.query(`UPDATE users SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${values.length}`, values);
  if (enabled === false || typeof password === 'string') {
    await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [request.params.id]);
  }
  await audit(request, 'user_updated', { target: request.params.id, details: { username: current.rows[0].username, enabled, role, passwordChanged: typeof password === 'string' } });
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

server.on('upgrade', async (request, socket, head) => {
  try {
    const requestUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (requestUrl.pathname !== '/remote/ws') return socket.destroy();
    const origin = request.headers.origin;
    const protocol = request.headers['x-forwarded-proto'] || (config.cookieSecure ? 'https' : 'http');
    if (!origin || origin !== `${protocol}://${request.headers.host}`) return socket.destroy();
    const user = await authenticateRequest(request);
    if (!user) return socket.destroy();
    wsServer.handleUpgrade(request, socket, head, (websocket) => wsServer.emit('connection', websocket, request, user));
  } catch {
    socket.destroy();
  }
});

wsServer.on('connection', (browserSocket, request, user) => {
  const vncSocket = net.createConnection({ host: config.desktop.host, port: config.desktop.port });
  let sessionTimer;
  const close = () => {
    if (sessionTimer) clearInterval(sessionTimer);
    if (browserSocket.readyState === WebSocket.OPEN || browserSocket.readyState === WebSocket.CONNECTING) browserSocket.close();
    vncSocket.destroy();
  };
  sessionTimer = setInterval(async () => {
    const currentUser = await authenticateRequest(request).catch(() => null);
    if (!currentUser) close();
  }, 60_000);
  request.user = user;
  audit(request, 'remote_view_started').catch(() => {});
  vncSocket.on('data', (data) => {
    if (browserSocket.readyState === WebSocket.OPEN) browserSocket.send(data, { binary: true });
  });
  vncSocket.on('error', close);
  vncSocket.on('close', close);
  browserSocket.on('error', close);
  browserSocket.on('close', close);
  browserSocket.on('message', async (data, isBinary) => {
    if (!isBinary || !Buffer.isBuffer(data)) return;
    const type = data[0];
    // RFB client messages 4/5/6/255 can create keyboard, pointer or clipboard input.
    if ([4, 5, 6, 255].includes(type)) {
      try {
        const state = await refreshControlCache();
        if (state.controllerId !== user.id || !state.expiresAt || new Date(state.expiresAt) <= new Date()) return;
      } catch {
        return;
      }
    }
    if (!vncSocket.destroyed) vncSocket.write(data);
  });
});

app.use((error, _request, response, _next) => {
  console.error(error);
  if (response.headersSent) return;
  response.status(500).json({ error: 'Ocurrió un error inesperado.' });
});

async function start() {
  await initializeDatabase();
  server.listen(config.port, '0.0.0.0', () => console.log(`Portal listening on ${config.port}`));
}

async function shutdown(signal) {
  console.log(`Received ${signal}, stopping`);
  server.close(async () => {
    await closeDatabase();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
start().catch((error) => { console.error(error); process.exit(1); });

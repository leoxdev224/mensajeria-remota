import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import QRCode from 'qrcode';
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
  requirePageAuth,
  requireRole,
  requireSameOrigin,
  setSessionCookie
} from './auth.js';
import { audit } from './audit.js';
import { verifyTotp } from './totp.js';
import { decryptSecret, encryptSecret, generateRecoveryCodes, generateTotpSecret, hashRecoveryCode } from './security.js';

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
  return { id: user.id, username: user.username, role: user.role, enabled: user.enabled, hasTotp: Boolean(user.totp_secret_enc) };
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
function normalizeTags(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  const tags = [...new Set(source.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))];
  if (tags.length > 10 || tags.some((tag) => !/^[a-z0-9_-]{1,24}$/.test(tag))) return null;
  return tags;
}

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

async function verifySecondFactor(user, code, { consumeRecovery = true } = {}) {
  if (!user.totp_secret_enc) return { ok: true, recoveryUsed: false };
  const normalized = String(code || '').trim();
  try {
    if (/^\d{6}$/.test(normalized) && verifyTotp(normalized, decryptSecret(user.totp_secret_enc))) {
      return { ok: true, recoveryUsed: false };
    }
  } catch {
    return { ok: false, recoveryUsed: false };
  }
  if (!consumeRecovery) return { ok: false, recoveryUsed: false };
  const recoveryHash = hashRecoveryCode(normalized);
  const consumed = await pool.query(
    `UPDATE users
     SET recovery_code_hashes = array_remove(recovery_code_hashes, $2), updated_at = NOW()
     WHERE id = $1 AND $2 = ANY(recovery_code_hashes)
     RETURNING id`,
    [user.id, recoveryHash]
  );
  return { ok: Boolean(consumed.rowCount), recoveryUsed: Boolean(consumed.rowCount) };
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
app.get('/app', requirePageAuth, (_request, response) => response.sendFile(path.join(publicDirectory, 'app.html')));
app.get('/remote', requirePageAuth, (_request, response) => response.sendFile(path.join(publicDirectory, 'remote.html')));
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
  const secondFactor = passwordOk ? await verifySecondFactor(user, totpCode) : { ok: false, recoveryUsed: false };
  if (!secondFactor.ok) {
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
  if (secondFactor.recoveryUsed) await audit(request, 'mfa_recovery_code_used');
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
  await audit(request, 'session_revoked', { target: request.params.id });
  response.status(204).end();
}));

app.post('/api/sessions/revoke-others', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query(
    'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL AND expires_at > NOW()',
    [request.user.id, request.user.sessionId]
  );
  await audit(request, 'other_sessions_revoked', { details: { count: result.rowCount } });
  response.json({ revoked: result.rowCount });
}));

app.post('/api/mfa/enroll/start', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const secret = generateTotpSecret();
  const issuer = 'Mensajeria remota';
  const label = `${issuer}:${request.user.username}`;
  const otpauthUri = `otpauth://totp/${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  await pool.query(
    `UPDATE users
     SET pending_totp_secret_enc = $1, pending_totp_expires_at = NOW() + INTERVAL '10 minutes', updated_at = NOW()
     WHERE id = $2`,
    [encryptSecret(secret), request.user.id]
  );
  const qrDataUrl = await QRCode.toDataURL(otpauthUri, { errorCorrectionLevel: 'M', margin: 2, width: 240 });
  await audit(request, 'mfa_enrollment_started');
  response.json({ secret, otpauthUri, qrDataUrl, expiresInSeconds: 600 });
}));

app.post('/api/mfa/enroll/confirm', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT pending_totp_secret_enc, pending_totp_expires_at
     FROM users WHERE id = $1`,
    [request.user.id]
  );
  const pending = result.rows[0];
  if (!pending?.pending_totp_secret_enc || !pending.pending_totp_expires_at || new Date(pending.pending_totp_expires_at) <= new Date()) {
    return response.status(400).json({ error: 'El enrolamiento venció. Generá un QR nuevo.' });
  }
  const secret = decryptSecret(pending.pending_totp_secret_enc);
  if (!verifyTotp(request.body?.code, secret)) return response.status(400).json({ error: 'El código no es válido.' });
  const recoveryCodes = generateRecoveryCodes();
  const recoveryHashes = recoveryCodes.map(hashRecoveryCode);
  await pool.query(
    `UPDATE users
     SET totp_secret_enc = pending_totp_secret_enc,
         pending_totp_secret_enc = NULL,
         pending_totp_expires_at = NULL,
         recovery_code_hashes = $2,
         updated_at = NOW()
     WHERE id = $1`,
    [request.user.id, recoveryHashes]
  );
  await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [request.user.id, request.user.sessionId]);
  await audit(request, 'mfa_enabled');
  response.json({ recoveryCodes });
}));

app.post('/api/mfa/disable', requireAuth(), requireSameOrigin, asyncRoute(async (request, response) => {
  const result = await pool.query('SELECT id, password_hash, totp_secret_enc FROM users WHERE id = $1', [request.user.id]);
  const user = result.rows[0];
  const passwordOk = user && await bcrypt.compare(String(request.body?.password || ''), user.password_hash);
  const factor = passwordOk ? await verifySecondFactor(user, request.body?.code, { consumeRecovery: false }) : { ok: false };
  if (!passwordOk || !factor.ok || !user.totp_secret_enc) return response.status(400).json({ error: 'Contraseña o código MFA incorrecto.' });
  await pool.query(
    `UPDATE users
     SET totp_secret_enc = NULL, pending_totp_secret_enc = NULL, pending_totp_expires_at = NULL,
         recovery_code_hashes = '{}', updated_at = NOW()
     WHERE id = $1`,
    [request.user.id]
  );
  await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [request.user.id, request.user.sessionId]);
  await audit(request, 'mfa_disabled');
  response.status(204).end();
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
  if (!['whatsapp', 'whatsapp2', 'telegram', 'textos'].includes(request.params.service)) {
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

app.get('/api/images', requireAuth(), asyncRoute(async (request, response) => {
  const search = String(request.query.q || '').trim().slice(0, 80);
  const [result, usageResult] = await Promise.all([
    pool.query(
      `SELECT m.id, m.original_name, m.stored_name, m.mime_type, m.bytes, m.tags, m.created_at, u.username AS uploaded_by
       FROM media_files m JOIN users u ON u.id = m.uploaded_by
       WHERE $1 = '' OR m.original_name ILIKE '%' || $1 || '%' OR array_to_string(m.tags, ',') ILIKE '%' || $1 || '%'
       ORDER BY m.created_at DESC LIMIT 500`,
      [search]
    ),
    pool.query('SELECT count(*)::int AS count, COALESCE(sum(bytes), 0)::bigint AS bytes FROM media_files')
  ]);
  response.json({
    images: result.rows,
    usage: {
      count: usageResult.rows[0].count,
      bytes: Number(usageResult.rows[0].bytes),
      maxFiles: config.maxMediaFiles,
      maxBytes: config.mediaQuotaMb * 1024 * 1024
    }
  });
}));

app.post('/api/images', requireAuth(), requireSameOrigin, (request, response, next) => {
  upload.single('image')(request, response, (error) => {
    if (error) return response.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? `La imagen supera el máximo de ${config.maxUploadMb} MB.` : 'No se pudo recibir la imagen.' });
    next();
  });
}, asyncRoute(async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'Seleccioná una imagen PNG, JPG, GIF o WebP.' });
  const uploadPath = path.join(mediaDirectory, request.file.filename);
  const tags = normalizeTags(request.body?.tags);
  if (!tags) {
    await fs.unlink(uploadPath).catch(() => {});
    return response.status(400).json({ error: 'Usá hasta 10 etiquetas con letras, números, guion o guion bajo.' });
  }
  const fileBytes = await fs.readFile(uploadPath);
  if (!isAllowedImage(fileBytes, request.file.mimetype)) {
    await fs.unlink(uploadPath).catch(() => {});
    return response.status(400).json({ error: 'El contenido del archivo no coincide con una imagen permitida.' });
  }
  const id = crypto.randomUUID();
  const originalName = path.basename(request.file.originalname).slice(0, 255);
  const usage = await pool.query('SELECT count(*)::int AS count, COALESCE(sum(bytes), 0)::bigint AS bytes FROM media_files');
  if (usage.rows[0].count >= config.maxMediaFiles || Number(usage.rows[0].bytes) + request.file.size > config.mediaQuotaMb * 1024 * 1024) {
    await fs.unlink(uploadPath).catch(() => {});
    return response.status(409).json({ error: 'La biblioteca alcanzó su límite de almacenamiento.' });
  }
  try {
    await pool.query(
      `INSERT INTO media_files (id, original_name, stored_name, mime_type, bytes, tags, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, originalName, request.file.filename, request.file.mimetype, request.file.size, tags, request.user.id]
    );
  } catch (error) {
    await fs.unlink(uploadPath).catch(() => {});
    throw error;
  }
  await audit(request, 'image_uploaded', { target: id, details: { originalName } });
  response.status(201).json({ id, originalName, storedName: request.file.filename, tags, remotePath: `/shared/images/${request.file.filename}` });
}));

app.patch('/api/images/:id', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const tags = normalizeTags(request.body?.tags);
  if (!tags) return response.status(400).json({ error: 'Etiquetas no válidas.' });
  const result = await pool.query('UPDATE media_files SET tags = $1 WHERE id = $2 RETURNING id', [tags, request.params.id]);
  if (!result.rowCount) return response.status(404).json({ error: 'Imagen no encontrada.' });
  await audit(request, 'image_tags_updated', { target: request.params.id, details: { tags } });
  response.status(204).end();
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
  const result = await pool.query('SELECT id, username, role, enabled, totp_secret_enc, created_at, updated_at FROM users ORDER BY username');
  response.json({ users: result.rows.map(safeUser) });
}));

app.post('/api/admin/users', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const { username, password, role } = request.body || {};
  if (!validateUsername(username) || !validPassword(password) || !['admin', 'operator'].includes(role)) {
    return response.status(400).json({ error: 'Revisá usuario, contraseña (mínimo 12 caracteres) y rol.' });
  }
  const id = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(password, 12);
  try {
    await pool.query(
      'INSERT INTO users (id, username, password_hash, role) VALUES ($1, $2, $3, $4)',
      [id, username, passwordHash, role]
    );
  } catch (error) {
    if (error.code === '23505') return response.status(409).json({ error: 'Ese usuario ya existe.' });
    throw error;
  }
  await audit(request, 'user_created', { target: id, details: { username, role } });
  response.status(201).json({ id, username, role, enabled: true, hasTotp: false });
}));

app.patch('/api/admin/users/:id', requireAuth(), requireRole('admin'), requireSameOrigin, asyncRoute(async (request, response) => {
  const { enabled, password, role, resetMfa } = request.body || {};
  if (typeof enabled !== 'undefined' && typeof enabled !== 'boolean') return response.status(400).json({ error: 'Estado no válido.' });
  if (typeof password !== 'undefined' && !validPassword(password)) return response.status(400).json({ error: 'La contraseña debe tener al menos 12 caracteres.' });
  if (typeof role !== 'undefined' && !['admin', 'operator'].includes(role)) return response.status(400).json({ error: 'Rol no válido.' });
  if (typeof resetMfa !== 'undefined' && typeof resetMfa !== 'boolean') return response.status(400).json({ error: 'Estado MFA no válido.' });
  if (request.params.id === request.user.id && (enabled === false || role === 'operator')) return response.status(400).json({ error: 'No podés desactivar ni degradar tu propia cuenta.' });
  const current = await pool.query('SELECT id, username FROM users WHERE id = $1', [request.params.id]);
  if (!current.rowCount) return response.status(404).json({ error: 'Usuario no encontrado.' });
  const updates = [];
  const values = [];
  if (typeof enabled === 'boolean') { values.push(enabled); updates.push(`enabled = $${values.length}`); }
  if (typeof role === 'string') { values.push(role); updates.push(`role = $${values.length}`); }
  if (typeof password === 'string') { values.push(await bcrypt.hash(password, 12)); updates.push(`password_hash = $${values.length}`); }
  if (resetMfa === true) {
    updates.push("totp_secret_enc = NULL", "pending_totp_secret_enc = NULL", "pending_totp_expires_at = NULL", "recovery_code_hashes = '{}'");
  }
  if (!updates.length) return response.status(400).json({ error: 'No hay cambios para aplicar.' });
  values.push(request.params.id);
  await pool.query(`UPDATE users SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${values.length}`, values);
  if (enabled === false || typeof password === 'string' || resetMfa === true) {
    await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [request.params.id]);
  }
  await audit(request, 'user_updated', { target: request.params.id, details: { username: current.rows[0].username, enabled, role, passwordChanged: typeof password === 'string', mfaReset: resetMfa === true } });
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
  await runHousekeeping();
  setInterval(() => runHousekeeping().catch((error) => console.error('Housekeeping failed', error)), 24 * 60 * 60_000).unref();
  server.listen(config.port, '0.0.0.0', () => console.log(`Portal listening on ${config.port}`));
}

async function runHousekeeping() {
  await pool.query("DELETE FROM sessions WHERE (expires_at < NOW() OR revoked_at IS NOT NULL) AND created_at < NOW() - INTERVAL '30 days'");
  await pool.query("UPDATE users SET pending_totp_secret_enc = NULL, pending_totp_expires_at = NULL WHERE pending_totp_expires_at < NOW()");
  await pool.query("DELETE FROM audit_logs WHERE created_at < NOW() - ($1::text || ' days')::interval", [config.auditRetentionDays]);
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

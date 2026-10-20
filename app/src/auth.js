import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import proxyaddr from 'proxy-addr';
import { pool } from './db.js';
import { config } from './config.js';

const COOKIE_NAME = 'shared_messenger_session';

export function cookieName() {
  return COOKIE_NAME;
}

export function parseCookies(header = '') {
  return Object.fromEntries(
    header.split(';').map((part) => {
      const index = part.indexOf('=');
      if (index < 0) return [];
      try { return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())]; } catch { return []; }
    }).filter((entry) => entry.length === 2)
  );
}

export function getClientIp(request) {
  if (!request.socket?.remoteAddress) return 'unknown';
  return proxyaddr(request, (_address, hop) => hop < config.trustedProxyHops);
}

export function hashIp(request) {
  return crypto.createHash('sha256').update(`${config.jwtSecret}:${getClientIp(request)}`).digest('hex');
}

export function createSessionToken(user, sessionId) {
  return jwt.sign({ sub: user.id, sid: sessionId, role: user.role }, config.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: `${config.sessionTtlHours}h`
  });
}

export function setSessionCookie(response, token) {
  response.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    path: '/',
    maxAge: config.sessionTtlHours * 60 * 60 * 1000
  });
}

export function clearSessionCookie(response) {
  response.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    path: '/'
  });
}

export async function authenticateRequest(request) {
  const token = parseCookies(request.headers.cookie)[COOKIE_NAME];
  if (!token) return null;

  try {
    const claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    if (typeof claims.sub !== 'string' || typeof claims.sid !== 'string') return null;
    const result = await pool.query(
      `SELECT u.id, u.username, u.role, u.enabled,
              s.id AS session_id, s.expires_at, s.last_seen_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND s.expires_at > NOW()`,
      [claims.sid, claims.sub]
    );
    const user = result.rows[0];
    if (!user || !user.enabled) return null;
    if (!user.last_seen_at || new Date(user.last_seen_at).getTime() < Date.now() - 60_000) await pool.query(
      "UPDATE sessions SET last_seen_at = NOW() WHERE id = $1 AND last_seen_at < NOW() - INTERVAL '1 minute'",
      [user.session_id]
    );
    return { ...user, sessionId: user.session_id };
  } catch {
    return null;
  }
}

export function requireAuth(handler) {
  return async (request, response, next) => {
    try {
      const user = await authenticateRequest(request);
      if (!user) return response.status(401).json({ error: 'Sesión no válida o vencida.' });
      request.user = user;
      return handler ? handler(request, response, next) : next();
    } catch (error) {
      return next(error);
    }
  };
}

export function requirePageAuth(request, response, next) {
  authenticateRequest(request)
    .then((user) => {
      if (!user) return response.redirect(302, '/login');
      request.user = user;
      return next();
    })
    .catch(next);
}

export function requireRole(...roles) {
  return (request, response, next) => {
    if (!request.user || !roles.includes(request.user.role)) {
      return response.status(403).json({ error: 'No tenés permiso para esta acción.' });
    }
    return next();
  };
}

export function requireSameOrigin(request, response, next) {
  const origin = request.headers.origin;
  if (!origin) return response.status(403).json({ error: 'Origen de solicitud requerido.' });
  const protocol = request.headers['x-forwarded-proto'] || (config.cookieSecure ? 'https' : 'http');
  const expected = `${protocol}://${request.headers.host}`;
  if (origin !== expected) return response.status(403).json({ error: 'Origen de solicitud no permitido.' });
  return next();
}

export function sameOrigin(request) {
  const protocol = request.headers['x-forwarded-proto'] || (config.cookieSecure ? 'https' : 'http');
  return ['http', 'https'].includes(protocol) && request.headers.origin === `${protocol}://${request.headers.host}`;
}


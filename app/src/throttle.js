import crypto from 'node:crypto';
import { pool } from './db.js';
import { config } from './config.js';

const keyFor = (value) => crypto.createHmac('sha256', config.jwtSecret).update(value).digest('hex');
export async function allowLogin(ip, username) {
  const scopes = [
    ['global', 200, 60],
    [`ip:${ip}`, 30, 900],
    [`account:${username.toLowerCase()}`, 10, 900]
  ];
  // Test broad scopes first so random usernames cannot create unlimited rows.
  for (const [scope, maximum, seconds] of scopes) {
    const { rows } = await pool.query(
      `INSERT INTO login_throttles (key, attempts, expires_at) VALUES ($1, 1, NOW() + $2 * INTERVAL '1 second')
       ON CONFLICT (key) DO UPDATE SET
         attempts = CASE WHEN login_throttles.expires_at <= NOW() THEN 1 ELSE login_throttles.attempts + 1 END,
         expires_at = CASE WHEN login_throttles.expires_at <= NOW() THEN EXCLUDED.expires_at ELSE login_throttles.expires_at END
       RETURNING attempts`, [keyFor(scope), seconds]
    );
    if (rows[0].attempts > maximum) return false;
  }
  return true;
}
export async function clearAccountAttempts(username) {
  await pool.query('DELETE FROM login_throttles WHERE key = $1', [keyFor(`account:${username.toLowerCase()}`)]);
}

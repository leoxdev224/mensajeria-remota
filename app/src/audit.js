import { pool } from './db.js';
import { hashIp } from './auth.js';

export async function audit(request, eventType, { target = null, details = {} } = {}) {
  try {
    await pool.query(
      `INSERT INTO audit_logs (user_id, event_type, target, ip_hash, details)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [request.user?.id || null, eventType, target, hashIp(request), JSON.stringify(details)]
    );
  } catch (error) {
    console.error('Unable to write audit record', error.message);
  }
}


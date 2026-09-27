import pg from 'pg';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { encryptSecret } from './security.js';

const { Pool } = pg;
export const pool = new Pool({
  host: config.db.host,
  port: config.db.port,
  database: config.db.database,
  user: config.db.user,
  password: config.db.password,
  max: 12,
  idleTimeoutMillis: 20_000,
  connectionTimeoutMillis: 5_000
});

export async function initializeDatabase() {
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto;');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      username TEXT UNIQUE NOT NULL CHECK (username ~ '^[a-zA-Z0-9_.-]{3,64}$'),
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'operator')),
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      totp_secret TEXT,
      totp_secret_enc TEXT,
      pending_totp_secret_enc TEXT,
      pending_totp_expires_at TIMESTAMPTZ,
      recovery_code_hashes TEXT[] NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT;');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_totp_secret_enc TEXT;');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_totp_expires_at TIMESTAMPTZ;');
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_code_hashes TEXT[] NOT NULL DEFAULT '{}';");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ip_hash TEXT,
      user_agent TEXT
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS control_locks (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      controller_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      expires_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    INSERT INTO control_locks (singleton) VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS media_files (
      id UUID PRIMARY KEY,
      original_name TEXT NOT NULL,
      stored_name TEXT UNIQUE NOT NULL,
      mime_type TEXT NOT NULL,
      bytes BIGINT NOT NULL,
      tags TEXT[] NOT NULL DEFAULT '{}',
      uploaded_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query("ALTER TABLE media_files ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL,
      target TEXT,
      ip_hash TEXT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at DESC);');
  await pool.query('CREATE INDEX IF NOT EXISTS media_files_created_at_idx ON media_files (created_at DESC);');

  await seedUser(config.seed.adminUsername, config.seed.adminPassword, 'admin', config.seed.adminTotpSecret);
  await seedUser(config.seed.operatorUsername, config.seed.operatorPassword, 'operator', null);
  await migratePlaintextTotpSecrets();
}

async function seedUser(username, password, role, totpSecret) {
  const passwordHash = await bcrypt.hash(password, 12);
  await pool.query(
    `INSERT INTO users (id, username, password_hash, role, totp_secret_enc)
     VALUES (gen_random_uuid(), $1, $2, $3, $4)
     ON CONFLICT (username) DO NOTHING`,
    [username, passwordHash, role, encryptSecret(totpSecret)]
  );
}

async function migratePlaintextTotpSecrets() {
  const result = await pool.query('SELECT id, totp_secret FROM users WHERE totp_secret IS NOT NULL AND totp_secret_enc IS NULL');
  for (const user of result.rows) {
    await pool.query(
      'UPDATE users SET totp_secret_enc = $1, totp_secret = NULL, updated_at = NOW() WHERE id = $2',
      [encryptSecret(user.totp_secret), user.id]
    );
  }
}

export async function closeDatabase() {
  await pool.end();
}

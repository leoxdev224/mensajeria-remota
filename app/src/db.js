import pg from 'pg';
import bcrypt from 'bcryptjs';
import { config } from './config.js';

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

export async function initializeDatabase(db = pool) {
  await db.query('CREATE EXTENSION IF NOT EXISTS pgcrypto;');
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      username TEXT UNIQUE NOT NULL CHECK (username ~ '^[a-zA-Z0-9_.-]{3,64}$'),
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'cashier')),
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // Existing installations may retain unused MFA columns. Keeping them avoids
  // a destructive schema migration; authentication no longer reads them.
  await db.query('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check');
  await db.query("UPDATE users SET role = 'cashier' WHERE role IN ('operator', 'publicist')");
  await db.query("ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'cashier'))");
  await db.query(`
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
  await db.query(`
    CREATE TABLE IF NOT EXISTS control_locks (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      controller_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      expires_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await db.query(`
    INSERT INTO control_locks (singleton) VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS workspace_locks (
      workspace TEXT PRIMARY KEY CHECK (workspace = 'main'),
      controller_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      controller_session_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
      expires_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO workspace_locks (workspace) VALUES ('main') ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS login_throttles (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
    CREATE INDEX IF NOT EXISTS login_throttles_expires_idx ON login_throttles (expires_at);
  `);
  await db.query(`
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
  await db.query("ALTER TABLE media_files ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';");
  await db.query("ALTER TABLE media_files ADD COLUMN IF NOT EXISTS workspace TEXT NOT NULL DEFAULT 'main' CHECK (workspace = 'main')");
  await db.query(`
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
  await db.query('CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at DESC);');
  await db.query('CREATE INDEX IF NOT EXISTS media_files_created_at_idx ON media_files (created_at DESC);');

  await seedUser(db, config.seed.adminUsername, config.seed.adminPassword, 'admin');
  await seedUser(db, config.seed.operatorUsername, config.seed.operatorPassword, 'cashier');
}

async function seedUser(db, username, password, role) {
  const passwordHash = await bcrypt.hash(password, 12);
  await db.query(
    `INSERT INTO users (id, username, password_hash, role)
     VALUES (gen_random_uuid(), $1, $2, $3)
     ON CONFLICT (username) DO NOTHING`,
    [username, passwordHash, role]
  );
}

export async function closeDatabase() {
  await pool.end();
}

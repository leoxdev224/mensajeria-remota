// This one-shot container alone receives the PostgreSQL administrator secret.
// The long-lived portal receives only DB_APP_* credentials.
import { pool, initializeDatabase, closeDatabase } from './db.js';
import { validPassword } from './access.js';
import { config } from './config.js';
try {
  for (const value of [config.seed.adminPassword, config.seed.operatorPassword].filter(Boolean)) {
    if (!validPassword(value)) throw new Error('Bootstrap passwords must be 12+ characters and at most 72 UTF-8 bytes');
  }
  const username = process.env.DB_APP_USER;
  const password = process.env.DB_APP_PASSWORD;
  if (!/^[a-z_][a-z0-9_]{2,40}$/.test(username || '') || username === config.db.user || !password || password.length < 24) throw new Error('Configure a separate DB_APP_USER and DB_APP_PASSWORD (24+ characters)');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('schema-migration'))");
    await initializeDatabase(client);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  const existing = await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [username]);
  const { rows: [command] } = await pool.query(
    `SELECT format($1, $2::text, $3::text) AS sql`,
    [existing.rowCount ? 'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L' : 'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', username, password]
  );
  await pool.query(command.sql);
  const { rows: [grants] } = await pool.query(
    `SELECT format('GRANT CONNECT ON DATABASE %I TO %I; GRANT USAGE ON SCHEMA public TO %I;
      GRANT SELECT, INSERT, UPDATE ON users TO %I;
      GRANT SELECT, INSERT, UPDATE, DELETE ON sessions, workspace_locks, login_throttles, media_files, audit_logs TO %I;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', $1::text, $2::text, $2::text, $2::text, $2::text, $2::text) AS sql`,
    [config.db.database, username]
  );
  await pool.query(grants.sql);
  console.log('Schema migrated and restricted application role configured.');
} catch (error) {
  // Never print query text: role creation contains a database secret.
  console.error('Database migration failed:', error.code || error.message);
  process.exitCode = 1;
} finally { await closeDatabase(); }

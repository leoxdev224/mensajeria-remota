import { pool } from './db.js';

try {
  await pool.query('SELECT 1');
  await pool.end();
  process.exit(0);
} catch (error) {
  console.error(error.message);
  await pool.end().catch(() => {});
  process.exit(1);
}


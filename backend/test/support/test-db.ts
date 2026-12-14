import { Pool } from 'pg';
import { runMigrations } from '../../src/db/migrate';

/**
 * A throwaway database for tests that need real Postgres (TEST_DATABASE_URL).
 * Refuses any database whose name does not end in _test, then wipes and
 * re-migrates it, so tests always start from an empty schema.
 */
export const testDbUrl = process.env.TEST_DATABASE_URL;

export async function freshTestDb(): Promise<Pool> {
  if (!testDbUrl) throw new Error('TEST_DATABASE_URL is not set');
  const name = new URL(testDbUrl).pathname.slice(1);
  if (!name.endsWith('_test')) throw new Error(`refusing to wipe database "${name}": its name must end in _test`);
  const pool = new Pool({ connectionString: testDbUrl, max: 20 });
  await pool.query('DROP SCHEMA IF EXISTS pgboss CASCADE; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool);
  return pool;
}

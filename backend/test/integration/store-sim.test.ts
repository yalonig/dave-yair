import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { HttpInventoryClient } from '../../src/modules/inventory-client/http-inventory-client';
import { AccessDeniedError } from '../../src/modules/inventory-client/inventory.errors';
import { listSlice } from '../../src/modules/inventory-client/list-slice';
import { RequestLimiter } from '../../src/modules/inventory-client/request-limiter';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { planScan } from '../../src/modules/discovery/scan-planner';
import { RESOURCE_TYPES } from '../../src/modules/resource-types/registry';
import { freshTestDb, testDbUrl } from '../support/test-db';

/**
 * Loads the real simulator's account into the store and checks that the
 * relationship extractors read the right fields: almost every link must point
 * at a resource we hold. Needs INVENTORY_API_URL and TEST_DATABASE_URL.
 */
const url = process.env.INVENTORY_API_URL;
const REGIONS = ['us-east-1', 'eu-west-1', 'ap-southeast-2']; // the account's regions, per the sim's README


describe.skipIf(!url || !testDbUrl)('real account into the store', () => {
  let pool: Pool;
  afterAll(async () => pool?.end());

  it('stores every readable resource and resolves its relationships', async () => {
    pool = await freshTestDb();
    await pool.query("INSERT INTO scan_jobs (id, trigger) VALUES (1, 'test')");
    const client = new HttpInventoryClient({ baseUrl: url!, pageSize: 100, timeoutMs: 10_000, maxAttempts: 6 }, { limiter: new RequestLimiter(4, 8) });
    const store = new ResourceStore();
    let read = 0;
    // Documented types only: the sim offers the optional ones (ec2:snapshot) only behind a setting.
    for (const slice of planScan(new Map([...RESOURCE_TYPES].filter(([, d]) => !d.optional)), REGIONS)) {
      try {
        for await (const page of listSlice(client, slice)) {
          for (const r of page.resources) {
            await store.upsert(pool, r, { kind: 'scan', scanJobId: 1, at: new Date() });
            read++;
          }
        }
      } catch (err) {
        if (!(err instanceof AccessDeniedError)) throw err;
      }
    }
    const { rows: [stats] } = await pool.query(`
      SELECT count(*)::int AS edges,
             count(*) FILTER (WHERE t.arn IS NOT NULL)::int AS resolved
      FROM relationships e
      LEFT JOIN resources t ON t.resource_id = e.target_ref OR t.arn = e.target_ref`);
    const { rows: unresolved } = await pool.query(`
      SELECT e.kind, count(*)::int AS n FROM relationships e
      LEFT JOIN resources t ON t.resource_id = e.target_ref OR t.arn = e.target_ref
      WHERE t.arn IS NULL GROUP BY e.kind ORDER BY n DESC`);
    console.log(JSON.stringify({ read, stored: (await pool.query('SELECT count(*)::int AS n FROM resources')).rows[0].n, ...stats, unresolved }));
    expect((await pool.query('SELECT count(*)::int AS n FROM resources')).rows[0].n).toBe(read);
    // Links can only dangle into the slice we are not allowed to read
    // (e.g. instances in us-east-1 referencing volumes in a denied ec2:volume/us-east-1).
    const state = (await (await fetch(`${url}/admin/state`)).json()) as { deniedSlice: { type: string; region: string } };
    const prefix = { 'ec2:volume': 'vol-', 'ec2:instance': 'i-', 'ec2:subnet': 'subnet-', 'ec2:security-group': 'sg-' }[state.deniedSlice.type] ?? '?';
    const { rows: [bad] } = await pool.query(
      `SELECT count(*)::int AS n FROM relationships e
       JOIN resources s ON s.arn = e.from_arn
       LEFT JOIN resources t ON t.resource_id = e.target_ref OR t.arn = e.target_ref
       WHERE t.arn IS NULL AND NOT (e.target_ref LIKE $1 AND s.region = $2)`,
      [`${prefix}%`, state.deniedSlice.region],
    );
    expect(bad.n).toBe(0);
    expect(stats.resolved).toBeGreaterThan(0);
  }, 180_000);
});

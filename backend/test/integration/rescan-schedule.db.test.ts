import { afterAll, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { ScanService } from '../../src/modules/discovery/scan.service';
import { ScanWorker } from '../../src/modules/discovery/scan.worker';
import { QueueService } from '../../src/queue/queue.service';
import { freshTestDb, testDbUrl } from '../support/test-db';

/**
 * Regression test for a silent failure: with pg-boss's cron, processes that
 * started together could leave scheduling dead forever. Here three processes
 * start their queues at the same moment on an empty database, then two
 * workers both ask for the rescan: exactly one job may exist per window.
 */
describe.skipIf(!testDbUrl)('scheduled rescans (real pg-boss)', () => {
  const services: QueueService[] = [];
  const dbs: DbService[] = [];
  afterAll(async () => {
    for (const q of services) await q.onModuleDestroy();
    for (const d of dbs) await d.onModuleDestroy();
  });

  it('processes starting together still schedule exactly one rescan per window', async () => {
    const pool = await freshTestDb();
    await pool.end();
    // A long window so the test cannot straddle a window boundary.
    const config = { DATABASE_URL: testDbUrl, RESCAN_INTERVAL_MINUTES: 59 } as AppConfig;
    const make = (maintenance: boolean) => {
      const db = new DbService(config);
      dbs.push(db);
      const q = new QueueService(config, { maintenance }, db);
      services.push(q);
      return q;
    };
    const [workerA, api, workerB] = [make(true), make(false), make(true)];
    await Promise.all([workerA.onModuleInit(), api.onModuleInit(), workerB.onModuleInit()]);

    const scans = {} as ScanService; // not used by requestRescan
    const a = new ScanWorker(scans, workerA, config);
    const b = new ScanWorker(scans, workerB, config);
    const results = [await a.requestScan('startup'), await b.requestScan(), await a.requestScan()];

    expect(results.filter(Boolean)).toHaveLength(1);
    const { rows } = await dbs[0].query(
      "SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'scan-start' AND singleton_key = 'scheduled-rescan'",
    );
    expect(rows[0].n).toBe(1);
  }, 30_000);
});

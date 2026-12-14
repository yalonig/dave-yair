import PgBoss from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { DeadLetterWorker } from '../../src/modules/dead-letters/dead-letter.worker';
import { MetricsController } from '../../src/modules/health/metrics.controller';
import { QueueService } from '../../src/queue/queue.service';
import { Q } from '../../src/queue/queues';
import { freshTestDb, testDbUrl } from '../support/test-db';

const until = async (check: () => Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('timed out');
};

describe.skipIf(!testDbUrl)('dead letters and metrics (real pg-boss)', () => {
  let db: DbService;
  let queue: QueueService;
  let sender: PgBoss;

  beforeAll(async () => {
    await (await freshTestDb()).end();
    const config = { DATABASE_URL: testDbUrl } as AppConfig;
    db = new DbService(config);
    queue = new QueueService(config, { maintenance: true }, db);
    await queue.onModuleInit();
    sender = new PgBoss({ connectionString: testDbUrl, schema: 'pgboss', supervise: false, schedule: false });
    await sender.start();
  });
  afterAll(async () => {
    await sender?.stop({ graceful: false });
    await queue?.onModuleDestroy();
    await db?.onModuleDestroy();
  });

  it('a job that keeps failing lands in its queue\'s dead-letter queue and is recorded once, with its error', async () => {
    await new DeadLetterWorker(db, queue).onApplicationBootstrap();
    await queue.work(Q.inventoryEvent, 1, async () => {
      throw new Error('inventory API down');
    });
    // retryLimit 0 for this one job, so the test does not wait through the real backoff
    await sender.send(Q.inventoryEvent, { event: { eventId: 'evt_poison' } }, { retryLimit: 0 });

    await until(async () => (await db.query('SELECT 1 FROM dead_letters')).rowCount === 1);
    const { rows } = await db.query('SELECT queue, data, error FROM dead_letters');
    expect(rows[0].queue).toBe('inventory-event');
    expect(rows[0].data).toEqual({ event: { eventId: 'evt_poison' } });
    expect(JSON.stringify(rows[0].error)).toContain('inventory API down');
  }, 30_000);

  it('/metrics reports model, scans, events, findings, queues and dead letters in Prometheus format', async () => {
    await db.query(`INSERT INTO resources (arn, resource_id, resource_type, region, account_id, version) VALUES ('arn:aws:s3:::a', 'a', 's3:bucket', 'us-east-1', '123456789012', 1)`);
    await db.query(`INSERT INTO scan_jobs (trigger, status, started_at, finished_at, parts_failed) VALUES ('startup', 'partial', now() - interval '20 seconds', now() - interval '10 seconds', 1)`);
    await db.query(`INSERT INTO findings (kind, resource_arn, status, severity) VALUES ('public-s3-bucket', 'arn:aws:s3:::a', 'open', 'critical')`);
    await db.query(`INSERT INTO received_events (event_id, event_type, arn, version, deliveries, outcome, processed_at) VALUES ('e1', 'resource.updated', 'arn:aws:s3:::a', 2, 3, 'applied', now())`);

    const text = await new MetricsController(db).metrics();
    expect(text).toContain('# TYPE inventory_resources gauge');
    expect(text).toContain('inventory_resources{type="s3:bucket"} 1');
    expect(text).toContain('scan_jobs{status="partial"} 1');
    expect(text).toMatch(/scan_last_duration_seconds 10(\.\d+)?/);
    expect(text).toContain('scan_last_unreadable_parts 1');
    expect(text).toContain('webhook_events{outcome="applied"} 1');
    expect(text).toContain('webhook_duplicate_deliveries 2');
    expect(text).toContain('findings_open{kind="public-s3-bucket",severity="critical"} 1');
    expect(text).toContain('dead_letters{queue="inventory-event"} 1');
    expect(text).not.toContain('scan_last_complete_age_seconds 0'); // no complete scan yet: no sample
  });
});

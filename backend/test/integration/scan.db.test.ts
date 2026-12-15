import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { Reconciler } from '../../src/modules/discovery/reconciler';
import { ScanPartJob, ScanService } from '../../src/modules/discovery/scan.service';
import { RetriesExhaustedError } from '../../src/modules/inventory-client/inventory.errors';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { Q } from '../../src/queue/queues';
import { FakeInventoryClient } from '../fakes/fake-inventory-client';
import { RecordingQueue, res } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

const catalog = {
  regions: ['us-east-1', 'eu-west-1'],
  resourceTypes: [
    { type: 'ec2:vpc', scope: 'regional' as const },
    { type: 'ec2:volume', scope: 'regional' as const },
    { type: 's3:bucket', scope: 'global' as const },
  ],
};

describe.skipIf(!testDbUrl)('ScanService (real Postgres, fake inventory)', () => {
  let pool: Pool;
  let db: DbService;
  let fake: FakeInventoryClient;
  let queue: RecordingQueue;
  let scans: ScanService;

  beforeEach(async () => {
    if (!pool) {
      pool = await freshTestDb();
      db = new DbService({ DATABASE_URL: testDbUrl } as AppConfig);
    } else {
      await pool.query('TRUNCATE resources, relationships, scan_jobs CASCADE');
    }
    fake = new FakeInventoryClient(catalog, 2).put(
      res('ec2:vpc', 'vpc-1', 'us-east-1'),
      res('ec2:vpc', 'vpc-2', 'us-east-1'),
      res('ec2:vpc', 'vpc-3', 'us-east-1'),
      res('ec2:vpc', 'vpc-4', 'eu-west-1'),
      res('ec2:volume', 'vol-1', 'us-east-1', { Attachments: [] }),
      res('ec2:volume', 'vol-2', 'eu-west-1', { Attachments: [{ InstanceId: 'i-1' }] }),
      res('s3:bucket', 'logs', 'global'),
    );
    queue = new RecordingQueue();
    scans = new ScanService(db, queue, fake, new ResourceStore(), new Reconciler(new ResourceStore()), { INVENTORY_REGIONS: ['us-east-1'], SCAN_TIMEOUT_MINUTES: 15, SCAN_PART_STALE_SECONDS: 60 });
  });
  afterAll(async () => {
    await db?.onModuleDestroy();
    await pool?.end();
  });

  /** Runs every queued part concurrently, then the finalize job(s). */
  async function runScan(trigger: 'startup' | 'schedule' = 'startup') {
    const id = await scans.start({ trigger });
    const parts = queue.take(Q.scanPart) as ScanPartJob[];
    await Promise.all(parts.map((p) => scans.runPart(p)));
    const finalizes = queue.take(Q.scanFinalize);
    const summaries = await Promise.all(finalizes.map((f) => scans.finalize(f)));
    return { id, parts, finalizes, summary: summaries[0] };
  }
  const partsOf = async (id: number) =>
    (await pool.query('SELECT resource_type || \'/\' || region AS slice, status, pages, resource_count, error FROM scan_job_parts WHERE scan_job_id = $1 ORDER BY 1', [id])).rows;

  it('a full scan reads every slice, page by page, and closes as complete', async () => {
    const { id, parts, finalizes, summary } = await runScan();
    expect(parts).toHaveLength(5); // vpc x2 regions, volume x2 regions, bucket once
    expect(finalizes).toHaveLength(1); // exactly one, even though parts finished concurrently
    expect(summary?.status).toBe('complete');
    expect(await partsOf(id!)).toEqual([
      { slice: 'ec2:volume/eu-west-1', status: 'succeeded', pages: 1, resource_count: 1, error: null },
      { slice: 'ec2:volume/us-east-1', status: 'succeeded', pages: 1, resource_count: 1, error: null },
      { slice: 'ec2:vpc/eu-west-1', status: 'succeeded', pages: 1, resource_count: 1, error: null },
      { slice: 'ec2:vpc/us-east-1', status: 'succeeded', pages: 2, resource_count: 3, error: null },
      { slice: 's3:bucket/global', status: 'succeeded', pages: 1, resource_count: 1, error: null },
    ]);
    const job = (await pool.query('SELECT status, parts_total, parts_ok, parts_failed, slice_source, finished_at FROM scan_jobs WHERE id = $1', [id])).rows[0];
    expect(job).toMatchObject({ status: 'complete', parts_total: 5, parts_ok: 5, parts_failed: 0, slice_source: 'catalog' });
    expect(job.finished_at).not.toBeNull();
    expect((await pool.query('SELECT count(*)::int AS n FROM resources WHERE last_seen_scan_job_id = $1', [id])).rows[0].n).toBe(7);
  });

  it('a denied slice and a failing slice do not stop the rest; the scan is partial', async () => {
    fake.deny('ec2:volume', 'us-east-1');
    fake.failSlice('ec2:vpc', 'eu-west-1', new RetriesExhaustedError('down', 6, 'status 503'));
    const { id, summary } = await runScan();
    expect(summary?.status).toBe('partial');
    expect(summary?.unreadable.map((u) => `${u.slice}:${u.status}`).sort()).toEqual(['ec2:volume/us-east-1:denied', 'ec2:vpc/eu-west-1:failed']);
    const parts = await partsOf(id!);
    expect(parts.filter((p) => p.status === 'succeeded')).toHaveLength(3);
    expect(parts.find((p) => p.slice === 'ec2:vpc/eu-west-1')?.error).toContain('RetriesExhaustedError');
    // Everything readable was still stored.
    expect((await pool.query('SELECT count(*)::int AS n FROM resources')).rows[0].n).toBe(5);
  });

  it('types the account offers but we do not support are recorded, not scanned', async () => {
    fake = new FakeInventoryClient({ ...catalog, resourceTypes: [...catalog.resourceTypes, { type: 'dynamodb:table', scope: 'regional' }] });
    scans = new ScanService(db, queue, fake, new ResourceStore(), new Reconciler(new ResourceStore()), { INVENTORY_REGIONS: [], SCAN_TIMEOUT_MINUTES: 15, SCAN_PART_STALE_SECONDS: 60 });
    const { id, parts } = await runScan();
    expect(parts.some((p) => p.type === 'dynamodb:table')).toBe(false);
    expect((await pool.query('SELECT unsupported_types FROM scan_jobs WHERE id = $1', [id])).rows[0].unsupported_types).toEqual(['dynamodb:table']);
  });

  it('without a catalog it scans the registry in the configured regions', async () => {
    fake.catalogFailure = new RetriesExhaustedError('catalog down', 6, 'status 503');
    const id = await scans.start({ trigger: 'startup' });
    const parts = queue.take(Q.scanPart) as ScanPartJob[];
    expect((await pool.query('SELECT slice_source FROM scan_jobs WHERE id = $1', [id])).rows[0].slice_source).toBe('registry-fallback');
    expect(new Set(parts.filter((p) => p.region !== 'global').map((p) => p.region))).toEqual(new Set(['us-east-1']));
  });

  it('does not start a second scan while one is running', async () => {
    expect(await scans.start({ trigger: 'startup' })).not.toBeNull();
    expect(await scans.start({ trigger: 'schedule' })).toBeNull();
    expect((await pool.query("SELECT count(*)::int AS n FROM scan_jobs")).rows[0].n).toBe(1);
  });

  it('abandons a scan left running by a dead worker, then starts a new one', async () => {
    const old = await scans.start({ trigger: 'startup' });
    queue.take(Q.scanPart);
    await pool.query("UPDATE scan_jobs SET started_at = now() - interval '1 hour' WHERE id = $1", [old]);
    const fresh = await scans.start({ trigger: 'schedule' });
    expect(fresh).not.toBeNull();
    const row = (await pool.query('SELECT status, error FROM scan_jobs WHERE id = $1', [old])).rows[0];
    expect(row.status).toBe('failed');
    expect(row.error).toContain('abandoned');
    expect((await pool.query("SELECT count(*)::int AS n FROM scan_job_parts WHERE scan_job_id = $1 AND status = 'failed'", [old])).rows[0].n).toBe(5);
  });

  // REVIEW: a worker killed mid-scan used to block every new scan for 15 minutes.
  it('REVIEW: a part whose worker died is reclaimed after its heartbeat stops; the scan closes partial and a new one starts', async () => {
    const old = (await scans.start({ trigger: 'startup' }))!;
    const parts = queue.take(Q.scanPart) as ScanPartJob[];
    const [dead, ...rest] = parts;
    for (const p of rest) await scans.runPart(p);
    // The worker that took `dead` was killed: the part stays 'running', its heartbeat stops.
    await pool.query(
      `UPDATE scan_job_parts SET status = 'running', started_at = now() - interval '2 minutes', heartbeat_at = now() - interval '2 minutes'
       WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3`,
      [old, dead.type, dead.region],
    );
    expect(queue.take(Q.scanFinalize)).toHaveLength(0); // nothing would ever close it

    const fresh = await scans.start({ trigger: 'schedule' }); // the next tick, a minute later, not 15
    expect(fresh).not.toBeNull();
    expect((await pool.query('SELECT status, deleted_count FROM scan_jobs WHERE id = $1', [old])).rows[0])
      .toEqual({ status: 'partial', deleted_count: 0 });
    const part = (await pool.query('SELECT status, error FROM scan_job_parts WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3',
      [old, dead.type, dead.region])).rows[0];
    expect(part.status).toBe('failed');
    expect(part.error).toContain('no heartbeat');

    // When the dead job's pg-boss lease finally expires, its retry finds the part closed and skips it.
    await scans.runPart(dead);
    expect((await pool.query('SELECT attempts FROM scan_job_parts WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3',
      [old, dead.type, dead.region])).rows[0].attempts).toBe(0);
  });

  it('REVIEW: a slow but live part (recent heartbeat) is not reclaimed', async () => {
    const id = (await scans.start({ trigger: 'startup' }))!;
    const [p] = queue.take(Q.scanPart) as ScanPartJob[];
    await pool.query(
      `UPDATE scan_job_parts SET status = 'running', started_at = now() - interval '10 minutes', heartbeat_at = now() - interval '5 seconds'
       WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3`,
      [id, p.type, p.region],
    );
    expect(await scans.reclaimDeadParts()).toEqual({ parts: 0, scansClosed: 0 });
    expect(await scans.start({ trigger: 'schedule' })).toBeNull(); // still running, rightly
  });

  it('REVIEW: a running part keeps its heartbeat fresh, even while a request is slow', async () => {
    const slow = Object.create(fake) as FakeInventoryClient;
    slow.listPage = async (slice, cursor) => {
      await new Promise((r) => setTimeout(r, 2500)); // like waiting out a 429
      return fake.listPage(slice, cursor);
    };
    scans = new ScanService(db, queue, slow, new ResourceStore(), new Reconciler(new ResourceStore()),
      { INVENTORY_REGIONS: ['us-east-1'], SCAN_TIMEOUT_MINUTES: 15, SCAN_PART_STALE_SECONDS: 6 }); // beat every 1 s
    const id = (await scans.start({ trigger: 'startup' }))!;
    const [p] = queue.take(Q.scanPart) as ScanPartJob[];
    const running = scans.runPart(p);
    await new Promise((r) => setTimeout(r, 1800));
    const row = (await pool.query(
      'SELECT status, heartbeat_at > started_at + interval \'500 milliseconds\' AS beat FROM scan_job_parts WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3',
      [id, p.type, p.region])).rows[0];
    expect(row).toEqual({ status: 'running', beat: true });
    await running;
  }, 20_000);

  it('REVIEW: a part reclaimed as dead that finishes after all (a stalled worker) is not counted', async () => {
    const id = (await scans.start({ trigger: 'startup' }))!;
    const parts = queue.take(Q.scanPart) as ScanPartJob[];
    const [stalled, ...rest] = parts;
    for (const p of rest) await scans.runPart(p);
    // Simulate: the stalled worker claimed its part, then went silent long enough to be reclaimed.
    await pool.query(
      `UPDATE scan_job_parts SET status = 'running', started_at = now() - interval '2 minutes', heartbeat_at = now() - interval '2 minutes'
       WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3`, [id, stalled.type, stalled.region]);
    expect(await scans.reclaimDeadParts()).toEqual({ parts: 1, scansClosed: 1 });
    expect((await pool.query('SELECT status FROM scan_jobs WHERE id = $1', [id])).rows[0].status).toBe('partial');
    // finishPart for it now changes nothing and enqueues no second finalize.
    const finish = (scans as unknown as { finishPart: (j: ScanPartJob, s: string, e: string | null) => Promise<boolean> }).finishPart.bind(scans);
    expect(await finish(stalled, 'succeeded', null)).toBe(false);
    expect((await pool.query('SELECT status FROM scan_job_parts WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3',
      [id, stalled.type, stalled.region])).rows[0].status).toBe('failed');
    expect(queue.take(Q.scanFinalize)).toHaveLength(0);
  });

  it('a redelivered part job after the part finished is skipped, and finalize runs once', async () => {
    const id = await scans.start({ trigger: 'startup' });
    const parts = queue.take(Q.scanPart) as ScanPartJob[];
    for (const p of parts) await scans.runPart(p);
    await scans.runPart(parts[0]); // at-least-once delivery: the same job again
    const finalizes = queue.take(Q.scanFinalize);
    expect(finalizes).toHaveLength(1);
    expect(await scans.finalize(finalizes[0])).not.toBeNull();
    expect(await scans.finalize(finalizes[0])).toBeNull(); // redelivered finalize: no-op
    expect((await pool.query('SELECT max(attempts)::int AS a FROM scan_job_parts WHERE scan_job_id = $1', [id])).rows[0].a).toBe(1);
  });
});

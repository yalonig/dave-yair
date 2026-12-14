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
    scans = new ScanService(db, queue, fake, new ResourceStore(), new Reconciler(new ResourceStore()), { INVENTORY_REGIONS: ['us-east-1'], SCAN_TIMEOUT_MINUTES: 15 });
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
    scans = new ScanService(db, queue, fake, new ResourceStore(), new Reconciler(new ResourceStore()), { INVENTORY_REGIONS: [], SCAN_TIMEOUT_MINUTES: 15 });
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

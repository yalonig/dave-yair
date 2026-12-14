import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { Reconciler } from '../../src/modules/discovery/reconciler';
import { ScanPartJob, ScanService } from '../../src/modules/discovery/scan.service';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { Q } from '../../src/queue/queues';
import { FakeInventoryClient } from '../fakes/fake-inventory-client';
import { RecordingQueue, res } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

const catalog = {
  regions: ['us-east-1', 'eu-west-1'],
  resourceTypes: [
    { type: 'ec2:instance', scope: 'regional' as const },
    { type: 'ec2:volume', scope: 'regional' as const },
    { type: 's3:bucket', scope: 'global' as const },
  ],
};
// Buckets are global but report their own region, as in the real API.
const bucketIn = (name: string, region: string) => ({ ...res('s3:bucket', name, 'global'), region });

describe.skipIf(!testDbUrl)('deletions inferred from scans (real Postgres)', () => {
  let pool: Pool;
  let db: DbService;
  let fake: FakeInventoryClient;
  let queue: RecordingQueue;
  let scans: ScanService;
  const store = new ResourceStore();

  beforeEach(async () => {
    if (!pool) {
      pool = await freshTestDb();
      db = new DbService({ DATABASE_URL: testDbUrl } as AppConfig);
    } else {
      await pool.query('TRUNCATE resources, relationships, scan_jobs CASCADE');
    }
    fake = new FakeInventoryClient(catalog, 50).put(
      res('ec2:instance', 'i-1', 'us-east-1', { SubnetId: 'subnet-1' }),
      res('ec2:instance', 'i-2', 'us-east-1'),
      res('ec2:volume', 'vol-1', 'eu-west-1'),
      bucketIn('assets', 'eu-west-1'),
      bucketIn('logs', 'us-east-1'),
    );
    queue = new RecordingQueue();
    scans = new ScanService(db, queue, fake, store, new Reconciler(store), { INVENTORY_REGIONS: [], SCAN_TIMEOUT_MINUTES: 15 });
  });
  afterAll(async () => {
    await db?.onModuleDestroy();
    await pool?.end();
  });

  /** Starts a scan, lets `during` run while its parts are in flight, then finishes it. */
  async function scan(during?: (scanStartedAt: Date) => Promise<void>) {
    const id = (await scans.start({ trigger: 'schedule' }))!;
    const { rows } = await pool.query('SELECT started_at FROM scan_jobs WHERE id = $1', [id]);
    if (during) await during(rows[0].started_at);
    for (const p of queue.take(Q.scanPart) as ScanPartJob[]) await scans.runPart(p);
    const [fin] = queue.take(Q.scanFinalize);
    return scans.finalize(fin);
  }
  const resource = (arn: string) => store.get(pool, arn);
  const arnOf = (id: string) => [...fake.resources.values()].find((r) => r.id === id)!.arn;

  it('a complete scan that does not return a resource deletes it, with a reason', async () => {
    await scan();
    const i2 = arnOf('i-2');
    fake.remove(i2);
    const summary = await scan();
    expect(summary?.status).toBe('complete');
    expect(summary?.deletions.map((d) => d.arn)).toEqual([i2]);
    expect(summary?.deletions[0].reason).toContain('not returned by complete scan');
    const row = await resource(i2);
    expect(row).toMatchObject({ deleted: true, deletedReason: 'absent-from-scan', version: 1 });
    expect((await pool.query('SELECT deleted_count FROM scan_jobs WHERE id = $1', [summary?.scanJobId])).rows[0].deleted_count).toBe(1);
  });

  it('a partial scan deletes nothing, even what is clearly missing', async () => {
    await scan();
    const i2 = arnOf('i-2');
    fake.remove(i2);
    fake.deny('ec2:volume', 'eu-west-1'); // some other slice is unreadable
    const summary = await scan();
    expect(summary?.status).toBe('partial');
    expect(summary?.deletions).toEqual([]);
    expect((await resource(i2))?.deleted).toBe(false);
  });

  it('missing from the scan but heard about (an event) after the scan started: kept', async () => {
    await scan();
    const i2 = arnOf('i-2');
    const copy = structuredClone(fake.resources.get(i2)!);
    fake.remove(i2);
    const summary = await scan(async (startedAt) => {
      // An event for i-2 arrives while the scan runs (e.g. it was re-created).
      await store.upsert(pool, { ...copy, version: 2 }, { kind: 'event', eventId: 'e', at: new Date(startedAt.getTime() + 1000) });
    });
    expect(summary?.deletions).toEqual([]);
    expect((await resource(i2))?.deleted).toBe(false);
  });

  it('an event from before the scan started does not protect it', async () => {
    await scan();
    const i2 = arnOf('i-2');
    await store.upsert(pool, { ...fake.resources.get(i2)!, version: 2 }, { kind: 'event', eventId: 'old', at: new Date(Date.now() - 60_000) });
    fake.remove(i2);
    expect((await scan())?.deletions.map((d) => d.arn)).toEqual([i2]);
  });

  it('a resource created by an event during the scan, and not in its pages, is kept', async () => {
    await scan();
    const summary = await scan(async (startedAt) => {
      await store.upsert(pool, res('ec2:instance', 'i-new', 'us-east-1'), { kind: 'event', eventId: 'c', at: new Date(startedAt.getTime() + 500) });
    });
    expect(summary?.deletions).toEqual([]);
    expect((await resource(res('ec2:instance', 'i-new', 'us-east-1').arn))?.deleted).toBe(false);
  });

  it('global buckets in any region are reconciled (they are listed once, without a region)', async () => {
    await scan();
    const logs = arnOf('logs');
    fake.remove(logs);
    const summary = await scan();
    expect(summary?.deletions.map((d) => d.arn)).toEqual([logs]);
    expect((await resource(arnOf('assets')))?.deleted).toBe(false);
  });

  it('a type the scan did not cover is never deleted by absence', async () => {
    await scan();
    // A snapshot stored earlier (e.g. by an event), but snapshots are not in this account's catalog.
    const snap = res('ec2:snapshot', 'snap-1', 'us-east-1');
    await store.upsert(pool, snap, { kind: 'event', eventId: 's', at: new Date(Date.now() - 60_000) });
    expect((await scan())?.deletions).toEqual([]);
    expect((await resource(snap.arn))?.deleted).toBe(false);
  });

  it('deleting removes its relationships; it comes back if a later scan returns the same version', async () => {
    await scan();
    const i1 = arnOf('i-1');
    const copy = structuredClone(fake.resources.get(i1)!);
    fake.remove(i1);
    await scan();
    expect((await pool.query('SELECT count(*)::int AS n FROM relationships WHERE from_arn = $1', [i1])).rows[0].n).toBe(0);
    fake.put(copy); // it was there all along: the inference was wrong
    await scan();
    expect(await resource(i1)).toMatchObject({ deleted: false, version: 1 });
    expect((await pool.query('SELECT count(*)::int AS n FROM relationships WHERE from_arn = $1', [i1])).rows[0].n).toBe(1);
  });

  it('a resource already deleted by an event is left alone', async () => {
    await scan();
    const i2 = arnOf('i-2');
    await store.delete(pool, { arn: i2, resourceType: 'ec2:instance', region: 'us-east-1', accountId: '123456789012', version: 2 }, { kind: 'event', eventId: 'd', at: new Date(Date.now() - 60_000) }, 'deletion-event');
    fake.remove(i2);
    expect((await scan())?.deletions).toEqual([]);
    expect(await resource(i2)).toMatchObject({ deleted: true, deletedReason: 'deletion-event', version: 2 });
  });
});

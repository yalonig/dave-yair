import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { Reconciler } from '../../src/modules/discovery/reconciler';
import { EventApplierService } from '../../src/modules/events/event-applier.service';
import { InventoryEvent } from '../../src/modules/events/event.types';
import { ScanPartJob, ScanService } from '../../src/modules/discovery/scan.service';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { Q } from '../../src/queue/queues';
import { FakeInventoryClient } from '../fakes/fake-inventory-client';
import { RecordingQueue, res, simAccount } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

const catalog = simAccount(['us-east-1', 'eu-west-1']);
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
      await pool.query('TRUNCATE resources, relationships, scan_jobs, received_events CASCADE');
    }
    fake = new FakeInventoryClient(catalog, 50).put(
      res('ec2:instance', 'i-1', 'us-east-1', { SubnetId: 'subnet-1' }),
      res('ec2:instance', 'i-2', 'us-east-1'),
      res('ec2:volume', 'vol-1', 'eu-west-1'),
      bucketIn('assets', 'eu-west-1'),
      bucketIn('logs', 'us-east-1'),
    );
    queue = new RecordingQueue();
    scans = new ScanService(db, queue, fake, store, new Reconciler(store), { INVENTORY_REGIONS: catalog.regions, SCAN_TIMEOUT_MINUTES: 15, SCAN_PART_STALE_SECONDS: 60 });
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
    // A snapshot stored earlier (e.g. by an event), but this account does not offer snapshots (400: not-offered).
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

  // REVIEW: a webhook delayed past the scan that found the resource gone must not
  // bring it back; only evidence newer than that scan may.
  it('REVIEW: a delayed webhook from before the deleting scan does not revive the resource', async () => {
    await scan();
    const i2 = arnOf('i-2');
    const copy = structuredClone(fake.resources.get(i2)!); // version 1, as the event carried it
    const sentBeforeDeletion = new Date(Date.now() - 1000).toISOString();
    fake.remove(i2); // deleted silently, no event
    let deletingScanStart!: Date;
    await scan(async (startedAt) => { deletingScanStart = startedAt; });
    expect(await resource(i2)).toMatchObject({ deleted: true, deletedReason: 'absent-from-scan' });

    const applier = new EventApplierService(db, store, fake, queue);
    let seq = 0;
    const event = (type: string, occurredAt: string, extra: Partial<InventoryEvent> = {}): InventoryEvent => ({
      eventId: `late-${++seq}`, type, occurredAt, arn: i2, resourceType: 'ec2:instance',
      region: 'us-east-1', accountId: copy.accountId, version: 1, ...extra,
    });

    // The update that was sent before the deletion arrives now, at the same version.
    const late = await applier.apply({ receivedAt: new Date().toISOString(), event: event('resource.updated', sentBeforeDeletion, { resource: copy }) });
    expect(late?.outcome).toBe('stale');
    expect(await resource(i2)).toMatchObject({ deleted: true });
    // And at a higher version, still from before the scan: the scan is newer evidence.
    const lateV2 = await applier.apply({ receivedAt: new Date().toISOString(), event: event('resource.updated', sentBeforeDeletion, { version: 2, resource: { ...copy, version: 2 } }) });
    expect(lateV2?.outcome).toBe('stale');
    expect(await resource(i2)).toMatchObject({ deleted: true });

    // An event that happened after that scan started does prove it exists.
    const afterScan = new Date(deletingScanStart.getTime() + 1000).toISOString();
    const fresh = await applier.apply({ receivedAt: new Date().toISOString(), event: event('resource.updated', afterScan, { resource: copy }) });
    expect(fresh?.outcome).toBe('applied');
    expect(await resource(i2)).toMatchObject({ deleted: false, version: 1 });
  });

  it('REVIEW: after an inferred deletion, a resource the worker fetches itself is current: it revives', async () => {
    await scan();
    const i2 = arnOf('i-2');
    const copy = structuredClone(fake.resources.get(i2)!);
    fake.remove(i2);
    await scan();
    expect(await resource(i2)).toMatchObject({ deleted: true });
    fake.put(copy); // the GET now finds it: it exists right now, whatever the event's time
    const applier = new EventApplierService(db, store, fake, queue);
    const r = await applier.apply({ receivedAt: new Date().toISOString(), event: {
      eventId: 'late-fetch', type: 'ec2.instance.tags.changed', occurredAt: new Date(0).toISOString(), arn: i2,
      resourceType: 'ec2:instance', region: 'us-east-1', accountId: copy.accountId, version: 1,
    } });
    expect(r?.outcome).toBe('applied');
    expect(await resource(i2)).toMatchObject({ deleted: false });
  });

  // Found by our own fuzz test: the sibling of the case above, for a resource we never stored.
  it('FUZZ: a delayed create for a resource created and deleted between scans does not leave a ghost', async () => {
    await scan();
    const vol = res('ec2:volume', 'vol-short-lived', 'us-east-1');
    const happened = new Date(Date.now() - 1000).toISOString(); // created, then deleted with no event
    await new Promise((r) => setTimeout(r, 5));
    let completeScanStart!: Date;
    expect((await scan(async (startedAt) => { completeScanStart = startedAt; }))?.status).toBe('complete');

    const applier = new EventApplierService(db, store, fake, queue);
    const created = (occurredAt: string, id: string): InventoryEvent => ({
      eventId: id, type: 'resource.created', occurredAt, arn: vol.arn, resourceType: vol.type,
      region: vol.region, accountId: vol.accountId, version: 1, resource: vol,
    });
    const late = await applier.apply({ receivedAt: new Date().toISOString(), event: created(happened, 'late-create') });
    expect(late?.outcome).toBe('stale');
    expect(await resource(vol.arn)).toBeNull(); // no ghost

    // A create that happened after that scan started is a genuinely new resource.
    const fresh = await applier.apply({ receivedAt: new Date().toISOString(), event: created(new Date(completeScanStart.getTime() + 1000).toISOString(), 'new-create') });
    expect(fresh?.outcome).toBe('applied');
    expect(await resource(vol.arn)).toMatchObject({ deleted: false });
  });

  it('FUZZ: after only partial scans, the brief\'s rule holds: a delayed create is applied, not judged gone', async () => {
    fake.deny('ec2:instance', 'eu-west-1');
    await scan();
    const vol = res('ec2:volume', 'vol-x', 'us-east-1');
    const happened = new Date(Date.now() - 1000).toISOString();
    expect((await scan())?.status).toBe('partial');
    const applier = new EventApplierService(db, store, fake, queue);
    const r = await applier.apply({ receivedAt: new Date().toISOString(), event: {
      eventId: 'late-partial', type: 'resource.created', occurredAt: happened, arn: vol.arn, resourceType: vol.type,
      region: vol.region, accountId: vol.accountId, version: 1, resource: vol } });
    expect(r?.outcome).toBe('applied'); // a partial scan is no evidence of deletion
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

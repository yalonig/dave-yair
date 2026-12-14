import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { EventApplierService } from '../../src/modules/events/event-applier.service';
import { EventIntakeService } from '../../src/modules/events/event-intake.service';
import { InventoryEvent, InventoryEventJob } from '../../src/modules/events/event.types';
import { RetriesExhaustedError } from '../../src/modules/inventory-client/inventory.errors';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { Q } from '../../src/queue/queues';
import { FakeInventoryClient } from '../fakes/fake-inventory-client';
import { RecordingQueue, res } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

const catalog = {
  regions: ['us-east-1'],
  resourceTypes: [
    { type: 'ec2:instance', scope: 'regional' as const },
    { type: 'iam:role', scope: 'global' as const },
    { type: 's3:bucket', scope: 'global' as const },
  ],
};

let n = 0;
function evt(type: string, r: { arn: string; type: string; region: string }, version: number, extra: Partial<InventoryEvent> = {}): InventoryEvent {
  return {
    eventId: `evt_${++n}`,
    type,
    occurredAt: new Date().toISOString(),
    arn: r.arn,
    resourceType: r.type,
    region: r.region,
    accountId: '123456789012',
    version,
    ...extra,
  };
}

describe.skipIf(!testDbUrl)('webhook intake and event application (real Postgres)', () => {
  let pool: Pool;
  let db: DbService;
  let fake: FakeInventoryClient;
  let queue: RecordingQueue;
  let intake: EventIntakeService;
  let applier: EventApplierService;
  const store = new ResourceStore();

  beforeEach(async () => {
    if (!pool) {
      pool = await freshTestDb();
      db = new DbService({ DATABASE_URL: testDbUrl } as AppConfig);
    } else {
      await pool.query('TRUNCATE resources, relationships, received_events, scan_jobs CASCADE');
    }
    fake = new FakeInventoryClient(catalog);
    queue = new RecordingQueue();
    intake = new EventIntakeService(db, queue);
    applier = new EventApplierService(db, store, fake, queue);
  });
  afterAll(async () => {
    await db?.onModuleDestroy();
    await pool?.end();
  });

  /** Webhook -> queue -> worker, the way production runs it. */
  async function deliver(e: InventoryEvent) {
    const result = await intake.accept(e);
    const jobs = queue.take(Q.inventoryEvent) as InventoryEventJob[];
    const applied = [];
    for (const j of jobs) applied.push(await applier.apply(j));
    return { result, applied };
  }
  const eventRow = async (id: string) => (await pool.query('SELECT * FROM received_events WHERE event_id = $1', [id])).rows[0];

  const web = res('ec2:instance', 'i-1', 'us-east-1', { SubnetId: 'subnet-1' });

  it('intake: a new event is recorded and queued once; a redelivery only counts', async () => {
    const e = evt('resource.created', web, 1, { resource: web });
    expect(await intake.accept(e)).toBe('queued');
    expect(await intake.accept(e)).toBe('duplicate');
    expect(await intake.accept(e)).toBe('duplicate');
    expect(queue.take(Q.inventoryEvent)).toHaveLength(1);
    expect(await eventRow(e.eventId)).toMatchObject({ deliveries: 3, outcome: null, resource_type: 'ec2:instance' });
  });

  it('resource.created / updated: applied; an older update later is ignored as stale', async () => {
    await deliver(evt('resource.created', web, 1, { resource: web }));
    const v3 = { ...web, version: 3, attributes: { SubnetId: 'subnet-3' } };
    const v2 = { ...web, version: 2, attributes: { SubnetId: 'subnet-2' } };
    expect((await deliver(evt('resource.updated', web, 3, { resource: v3 }))).applied[0]).toEqual({ outcome: 'applied', modelChanged: true });
    expect((await deliver(evt('resource.updated', web, 2, { resource: v2 }))).applied[0]).toEqual({ outcome: 'stale', modelChanged: false });
    expect((await store.get(pool, web.arn))?.attributes).toEqual({ SubnetId: 'subnet-3' });
  });

  it('two different events carrying the same version: the second is already-current', async () => {
    await deliver(evt('resource.created', web, 1, { resource: web }));
    const second = await deliver(evt('resource.created', web, 1, { resource: web }));
    expect(second.applied[0]?.outcome).toBe('already-current');
  });

  it('resource.deleted: deletes; a late update after it is ignored', async () => {
    await deliver(evt('resource.created', web, 1, { resource: web }));
    const del = evt('resource.deleted', web, 2);
    expect((await deliver(del)).applied[0]?.outcome).toBe('applied');
    expect(await store.get(pool, web.arn)).toMatchObject({ deleted: true, deletedReason: 'deletion-event', version: 2 });
    const late = await deliver(evt('resource.updated', web, 1, { resource: web }));
    expect(late.applied[0]?.outcome).toBe('stale');
    expect((await eventRow(del.eventId)).detail).toContain('deleted');
  });

  it('a deletion that arrives before the create: tombstone, and the late create is ignored', async () => {
    await deliver(evt('resource.deleted', web, 2));
    expect((await deliver(evt('resource.created', web, 1, { resource: web }))).applied[0]?.outcome).toBe('stale');
    expect((await store.get(pool, web.arn))?.deleted).toBe(true);
  });

  it('iam.policy.attached carries no resource: the role is fetched and stored', async () => {
    const role = res('iam:role', 'AROA1', 'global', { AttachedPolicies: [] });
    await deliver(evt('resource.created', role, 1, { resource: role }));
    const attached = { ...role, version: 2, attributes: { AttachedPolicies: [{ PolicyName: 'AdministratorAccess', PolicyArn: 'arn:aws:iam::aws:policy/AdministratorAccess' }] } };
    fake.put(attached);
    const r = await deliver(evt('iam.policy.attached', role, 2, { policyArn: 'arn:aws:iam::aws:policy/AdministratorAccess' }));
    expect(r.applied[0]).toEqual({ outcome: 'applied', modelChanged: true });
    expect(fake.calls.filter((c) => c.method === 'get')).toEqual([{ method: 'get', arg: role.arn }]);
    expect((await pool.query("SELECT target_ref FROM relationships WHERE from_arn = $1 AND kind = 'has-policy'", [role.arn])).rows).toHaveLength(1);
  });

  it('an event type we have never seen, for a supported resource type: handled by fetching', async () => {
    const bucket = res('s3:bucket', 'site', 'global', { Policy: null });
    fake.put({ ...bucket, version: 4 });
    const r = await deliver(evt('s3.bucket.tags.changed', bucket, 4));
    expect(r.applied[0]?.outcome).toBe('applied');
    expect((await store.get(pool, bucket.arn))?.version).toBe(4);
  });

  it('a resource type we do not support: recorded as unsupported, acknowledged, never fetched', async () => {
    const table = { arn: 'arn:aws:dynamodb:us-east-1:123456789012:table/t', type: 'dynamodb:table', region: 'us-east-1' };
    const e = evt('resource.updated', table, 1, { resource: {} });
    expect((await deliver(e)).applied[0]?.outcome).toBe('unsupported');
    expect(fake.calls).toEqual([]);
    expect((await eventRow(e.eventId)).outcome).toBe('unsupported');
  });

  it('fetch denied (unreadable slice): not applied, but counts as "heard about it" for reconciliation', async () => {
    const bucket = res('s3:bucket', 'private', 'global');
    await deliver(evt('resource.created', bucket, 1, { resource: bucket }));
    const before = (await store.get(pool, bucket.arn))?.lastEventAt;
    fake.put(bucket).deny('s3:bucket', null);
    const e = evt('s3.bucket.policy.changed', bucket, 2);
    expect((await deliver(e)).applied[0]?.outcome).toBe('unreadable');
    expect((await store.get(pool, bucket.arn))?.lastEventAt!.getTime()).toBeGreaterThan(before!.getTime());
    expect((await store.get(pool, bucket.arn))?.version).toBe(1);
  });

  it('fetch 404: not applied, recorded as not-found, and NOT counted as activity (it must not shield the resource from deletion)', async () => {
    const bucket = res('s3:bucket', 'gone', 'global');
    await deliver(evt('resource.created', bucket, 1, { resource: bucket }));
    const before = (await store.get(pool, bucket.arn))?.lastEventAt;
    // the fake holds nothing for it: GET returns 404
    expect((await deliver(evt('s3.bucket.policy.changed', bucket, 2))).applied[0]?.outcome).toBe('not-found');
    expect((await store.get(pool, bucket.arn))?.lastEventAt?.getTime()).toBe(before?.getTime());
  });

  it('fetch keeps failing: the job throws so the queue retries it; nothing is recorded as processed', async () => {
    const bucket = res('s3:bucket', 'flaky', 'global');
    fake.put(bucket);
    const failingClient = Object.assign(Object.create(fake), { get: async () => { throw new RetriesExhaustedError('down', 6, 'status 503'); } });
    applier = new EventApplierService(db, store, failingClient, queue);
    const e = evt('s3.bucket.policy.changed', bucket, 1);
    await intake.accept(e);
    const [job] = queue.take(Q.inventoryEvent) as InventoryEventJob[];
    await expect(applier.apply(job)).rejects.toBeInstanceOf(RetriesExhaustedError);
    expect((await eventRow(e.eventId)).processed_at).toBeNull();
  });

  it('a job redelivered after it was processed is skipped', async () => {
    const e = evt('resource.created', web, 1, { resource: web });
    await intake.accept(e);
    const [job] = queue.take(Q.inventoryEvent) as InventoryEventJob[];
    expect(await applier.apply(job)).not.toBeNull();
    expect(await applier.apply(job)).toBeNull();
  });

  it('an invalid resource payload is rejected without touching the model', async () => {
    const e = evt('resource.updated', web, 2, { resource: { arn: web.arn } });
    expect((await deliver(e)).applied[0]?.outcome).toBe('invalid');
    expect(await store.get(pool, web.arn)).toBeNull();
  });

  it('events in random order, each delivered twice, end at the newest version', async () => {
    const versions = Array.from({ length: 12 }, (_, i) => i + 1);
    const events = versions.map((v) => evt('resource.updated', web, v, { resource: { ...web, version: v, attributes: { SubnetId: `subnet-${v}` } } }));
    const shuffled = [...events, ...events].sort(() => Math.random() - 0.5);
    for (const e of shuffled) await intake.accept(e);
    const jobs = queue.take(Q.inventoryEvent) as InventoryEventJob[];
    expect(jobs).toHaveLength(12);
    await Promise.all(jobs.map((j) => applier.apply(j)));
    expect(await store.get(pool, web.arn)).toMatchObject({ version: 12, attributes: { SubnetId: 'subnet-12' } });
  });
});

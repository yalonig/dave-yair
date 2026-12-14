import { Pool, PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Resource } from '../../src/modules/inventory-client/inventory.types';
import { ResourceStore, WriteSource } from '../../src/modules/inventory-store/resource-store';
import { freshTestDb, testDbUrl } from '../support/test-db';

const ARN = 'arn:aws:ec2:us-east-1:123456789012:instance/i-1';

const instance = (version: number, subnet = 'subnet-a'): Resource => ({
  arn: ARN,
  id: 'i-1',
  type: 'ec2:instance',
  region: 'us-east-1',
  accountId: '123456789012',
  tags: { Name: 'web' },
  version,
  lastModified: '2026-01-01T00:00:00.000Z',
  attributes: { SubnetId: subnet, SecurityGroups: [{ GroupId: 'sg-1' }] },
});
const deletion = (version: number) => ({ arn: ARN, resourceType: 'ec2:instance', region: 'us-east-1', accountId: '123456789012', version });

const event = (id: string, at = new Date()): WriteSource => ({ kind: 'event', eventId: id, at });
const scan = (scanJobId: number, at = new Date()): WriteSource => ({ kind: 'scan', scanJobId, at });

describe.skipIf(!testDbUrl)('ResourceStore (real Postgres)', () => {
  let pool: Pool;
  const store = new ResourceStore();

  async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
  const row = () => store.get(pool, ARN);
  const edges = async () =>
    (await pool.query('SELECT kind, target_ref FROM relationships WHERE from_arn = $1 ORDER BY kind, target_ref', [ARN])).rows.map(
      (r) => `${r.kind}:${r.target_ref}`,
    );

  beforeEach(async () => {
    if (!pool) pool = await freshTestDb();
    else await pool.query('TRUNCATE resources, relationships, scan_jobs CASCADE');
    await pool.query("INSERT INTO scan_jobs (id, trigger) VALUES (1, 'test'), (2, 'test')");
  });
  afterAll(async () => pool?.end());

  it('creates a resource with its relationships', async () => {
    expect((await tx((c) => store.upsert(c, instance(1), scan(1)))).decision).toBe('create');
    expect((await row())?.version).toBe(1);
    expect(await edges()).toEqual(['has-security-group:sg-1', 'in-subnet:subnet-a']);
  });

  it('a duplicate event changes nothing', async () => {
    await tx((c) => store.upsert(c, instance(2), event('e1')));
    expect((await tx((c) => store.upsert(c, instance(2), event('e1')))).decision).toBe('same');
    expect((await row())?.version).toBe(2);
  });

  it('an older event arriving late does not overwrite a newer version, nor its relationships', async () => {
    await tx((c) => store.upsert(c, instance(3, 'subnet-new'), event('e3')));
    expect((await tx((c) => store.upsert(c, instance(2, 'subnet-old'), event('e2')))).decision).toBe('stale');
    expect((await row())?.version).toBe(3);
    expect(await edges()).toContain('in-subnet:subnet-new');
    expect(await edges()).not.toContain('in-subnet:subnet-old');
  });

  it('a newer version replaces the relationships', async () => {
    await tx((c) => store.upsert(c, instance(1, 'subnet-a'), scan(1)));
    await tx((c) => store.upsert(c, instance(2, 'subnet-b'), event('e2')));
    expect(await edges()).toEqual(['has-security-group:sg-1', 'in-subnet:subnet-b']);
  });

  it('delete, then a late older update: stays deleted', async () => {
    await tx((c) => store.upsert(c, instance(1), scan(1)));
    expect((await tx((c) => store.delete(c, deletion(3), event('del'), 'deletion-event'))).decision).toBe('delete');
    expect((await tx((c) => store.upsert(c, instance(2), event('late')))).decision).toBe('deleted-newer');
    const r = await row();
    expect(r?.deleted).toBe(true);
    expect(r?.version).toBe(3);
    expect(await edges()).toEqual([]);
  });

  it('a deletion for a resource we never saw leaves a tombstone that beats a late create', async () => {
    expect((await tx((c) => store.delete(c, deletion(2), event('del'), 'deletion-event'))).decision).toBe('tombstone');
    expect((await tx((c) => store.upsert(c, instance(1), event('create')))).decision).toBe('deleted-newer');
    expect((await row())?.deleted).toBe(true);
  });

  it('an older deletion does not delete a newer resource', async () => {
    await tx((c) => store.upsert(c, instance(5), event('e5')));
    expect((await tx((c) => store.delete(c, deletion(4), event('old-del'), 'deletion-event'))).decision).toBe('stale');
    expect((await row())?.deleted).toBe(false);
  });

  it('a scan that re-reads a resource records that it was seen, even with no change', async () => {
    await tx((c) => store.upsert(c, instance(4), event('e4')));
    expect((await row())?.lastSeenScanJobId).toBeNull();
    // A scan page fetched before event e4 was applied returns version 3: stale, but the resource exists.
    expect((await tx((c) => store.upsert(c, instance(3), scan(2)))).decision).toBe('stale');
    expect((await row())?.lastSeenScanJobId).toBe(2);
    expect((await row())?.version).toBe(4);
  });

  it('any event about a resource updates last_event_at, even a stale one', async () => {
    const t1 = new Date('2026-01-01T00:00:00Z');
    const t2 = new Date('2026-01-01T00:05:00Z');
    await tx((c) => store.upsert(c, instance(5), event('e5', t1)));
    await tx((c) => store.upsert(c, instance(4), event('e4-late', t2)));
    expect((await row())?.lastEventAt?.toISOString()).toBe(t2.toISOString());
  });

  it('concurrent writers applying versions in random order always end at the newest', async () => {
    for (let round = 0; round < 5; round++) {
      await pool.query('TRUNCATE resources, relationships CASCADE');
      const versions = Array.from({ length: 20 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
      const writes = versions.flatMap((v) => [v, v]); // each delivered twice
      await Promise.all(writes.map((v) => tx((c) => store.upsert(c, instance(v, `subnet-${v}`), event(`e${v}`)))));
      expect((await row())?.version).toBe(20);
      expect(await edges()).toContain('in-subnet:subnet-20');
      expect((await edges()).filter((e) => e.startsWith('in-subnet'))).toHaveLength(1);
    }
  });
});

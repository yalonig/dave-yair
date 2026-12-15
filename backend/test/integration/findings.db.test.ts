import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { FindingEvent, FindingsService, sameJson } from '../../src/modules/findings/findings.service';
import { Resource } from '../../src/modules/inventory-client/inventory.types';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { Q } from '../../src/queue/queues';
import { RecordingQueue, res } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

const publicPolicy = JSON.stringify({ Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: '*' }] });

describe.skipIf(!testDbUrl)('findings engine (real Postgres)', () => {
  let pool: Pool;
  let db: DbService;
  let queue: RecordingQueue;
  let findings: FindingsService;
  const store = new ResourceStore();
  let v = 0;

  beforeEach(async () => {
    if (!pool) {
      pool = await freshTestDb();
      db = new DbService({ DATABASE_URL: testDbUrl } as AppConfig);
    } else {
      await pool.query('TRUNCATE resources, relationships, findings, scan_jobs CASCADE');
    }
    queue = new RecordingQueue();
    findings = new FindingsService(db, queue);
    await finishedScan([]);
  });
  afterAll(async () => {
    await db?.onModuleDestroy();
    await pool?.end();
  });

  /** Records a finished scan: slices it read (`ok`) and slices it could not (`unreadable`). */
  async function finishedScan(unreadable: { type: string; region: string }[], ok: { type: string; region: string }[] = []) {
    const { rows } = await pool.query(
      `INSERT INTO scan_jobs (trigger, status, started_at, finished_at) VALUES ('test', $1, clock_timestamp(), clock_timestamp()) RETURNING id`,
      [unreadable.length ? 'partial' : 'complete'],
    );
    for (const s of unreadable) {
      await pool.query(`INSERT INTO scan_job_parts (scan_job_id, resource_type, region, status) VALUES ($1, $2, $3, 'denied')`, [rows[0].id, s.type, s.region]);
    }
    for (const s of ok) {
      await pool.query(`INSERT INTO scan_job_parts (scan_job_id, resource_type, region, status) VALUES ($1, $2, $3, 'succeeded')`, [rows[0].id, s.type, s.region]);
    }
    await new Promise((r) => setTimeout(r, 5)); // keep timestamps strictly ordered
  }
  const put = (r: Resource) => store.upsert(pool, r, { kind: 'event', eventId: `e${++v}`, at: new Date() });
  const events = () => queue.take(Q.findingEvents) as FindingEvent[];
  const bucket = (version: number, policy: string | null) => res('s3:bucket', 'site', 'global', { Name: 'site', Policy: policy }, version);

  it('REVIEW: an unchanged open finding is not rewritten on every check (jsonb reorders keys)', async () => {
    await put(bucket(1, JSON.stringify({ Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::site/*' }] })));
    await findings.evaluate('first');
    const before = (await pool.query("SELECT id, updated_at FROM findings WHERE status = 'open'")).rows;
    expect(before).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));
    await findings.evaluate('second, nothing changed');
    const after = (await pool.query("SELECT id, updated_at FROM findings WHERE status = 'open'")).rows;
    expect(after).toEqual(before); // same row, same updated_at: no write
  });

  it('sameJson ignores key order but not values', () => {
    expect(sameJson({ a: 1, b: { c: [1, { d: 2, e: 3 }] } }, { b: { c: [1, { e: 3, d: 2 }] }, a: 1 })).toBe(true);
    expect(sameJson({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameJson({ a: null }, { a: 0 })).toBe(false);
  });

  it('opens once, stays quiet while the problem persists, resolves once', async () => {
    await put(bucket(1, publicPolicy));
    const first = await findings.evaluate('t');
    expect(first?.opened.map((e) => e.kind)).toEqual(['public-s3-bucket']);
    expect(events().map((e) => e.type)).toEqual(['finding.opened']);

    await findings.evaluate('t');
    await findings.evaluate('t');
    expect(events()).toEqual([]); // nothing new: nothing published

    await put(bucket(2, null));
    const fixed = await findings.evaluate('t');
    expect(fixed?.resolved[0]).toMatchObject({ kind: 'public-s3-bucket', resolution: 'configuration no longer has the problem' });
    expect(events().map((e) => e.type)).toEqual(['finding.resolved']);
    await findings.evaluate('t');
    expect(events()).toEqual([]);

    const rows = (await pool.query('SELECT status, resolution FROM findings')).rows;
    expect(rows).toEqual([{ status: 'resolved', resolution: 'configuration no longer has the problem' }]);
  });

  it('the same problem coming back later is a new finding, opened again', async () => {
    await put(bucket(1, publicPolicy));
    await findings.evaluate('t');
    await put(bucket(2, null));
    await findings.evaluate('t');
    await put(bucket(3, publicPolicy));
    await findings.evaluate('t');
    expect(events().map((e) => e.type)).toEqual(['finding.opened', 'finding.resolved', 'finding.opened']);
    expect((await pool.query("SELECT count(*)::int AS n FROM findings WHERE status = 'open'")).rows[0].n).toBe(1);
  });

  it('a deleted resource resolves its finding as "no longer exists"', async () => {
    const vol = res('ec2:volume', 'vol-1', 'us-east-1', { State: 'available', Attachments: [] });
    await put(vol);
    await findings.evaluate('t');
    await store.delete(pool, { arn: vol.arn, resourceType: vol.type, region: vol.region, accountId: vol.accountId, version: 2 }, { kind: 'event', eventId: 'd', at: new Date() }, 'deletion-event');
    const s = await findings.evaluate('t');
    expect(s?.resolved[0]).toMatchObject({ kind: 'ebs-volume-unattached', resolution: 'resource no longer exists' });
  });

  it('TRAP: a verdict that rests on a copy older than the loss of access stays frozen', async () => {
    // An instance in a public subnet (explicit route table to an igw).
    const subnet = res('ec2:subnet', 'subnet-1', 'us-east-1', { SubnetId: 'subnet-1', VpcId: 'vpc-1' });
    const table = (v: number, routes: object[]) =>
      res('ec2:route-table', 'rtb-1', 'us-east-1', { VpcId: 'vpc-1', Associations: [{ SubnetId: 'subnet-1' }], Routes: routes }, v);
    const web = res('ec2:instance', 'i-1', 'us-east-1', { SubnetId: 'subnet-1', VpcId: 'vpc-1', State: { Name: 'running' } });
    for (const r of [subnet, table(1, [{ DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1', State: 'active' }]), web]) await put(r);
    const instances = { type: 'ec2:instance', region: 'us-east-1' };
    await finishedScan([], [instances]);
    await findings.evaluate('t');
    expect(events().map((e) => e.type)).toEqual(['finding.opened']);

    // We lose access to instances; then the route table (still readable) loses its igw route.
    await finishedScan([instances]);
    await put(table(2, []));
    // The instance copy predates the loss of access: it may have moved subnets since.
    const s = await findings.evaluate('t');
    expect(s?.resolved).toEqual([]);
    expect(s?.frozen).toBe(1);

    // Access is back and the next scan reads the instance: now the verdict is trusted.
    await finishedScan([], [instances]);
    expect((await findings.evaluate('t'))?.resolved.map((e) => e.resourceArn)).toEqual([web.arn]);
  });

  it('data an event delivered AFTER the loss of access is judged normally', async () => {
    const addresses = { type: 'ec2:address', region: 'us-east-1' };
    const eip = res('ec2:address', 'eipalloc-1', 'us-east-1', { PublicIp: '1.2.3.4' });
    await put(eip);
    await finishedScan([], [addresses]);
    await findings.evaluate('t');
    expect(events().map((e) => e.type)).toEqual(['finding.opened']);

    await finishedScan([addresses]); // access lost
    // A full-resource event: the EIP is now associated, and a new idle EIP appears.
    await put({ ...eip, version: 2, attributes: { PublicIp: '1.2.3.4', AssociationId: 'eipassoc-1' } });
    const idle = res('ec2:address', 'eipalloc-2', 'us-east-1', {});
    await put(idle);
    const s = await findings.evaluate('t');
    expect(s?.resolved.map((e) => e.resourceArn)).toEqual([eip.arn]);
    expect(s?.opened.map((e) => e.resourceArn)).toEqual([idle.arn]);
    expect(s?.frozen).toBe(0);
  });

  it('an undetermined verdict neither opens nor resolves', async () => {
    const role = { ...res('iam:role', 'AROA1', 'global', { RoleName: 'r', AttachedPolicies: [{ PolicyArn: 'arn:aws:iam::aws:policy/AdministratorAccess' }] }), arn: 'arn:aws:iam::123456789012:role/r' };
    await put(role);
    await findings.evaluate('t');
    expect(events().map((e) => e.kind)).toEqual(['iam-role-admin-access']);
    // Now attached to a policy we have never read (and admin was detached): we cannot judge yet.
    await put({ ...role, version: 2, attributes: { RoleName: 'r', AttachedPolicies: [{ PolicyArn: 'arn:aws:iam::123456789012:policy/unknown' }] } });
    expect((await findings.evaluate('t'))?.resolved).toEqual([]);
  });

  it('nothing is evaluated before the first scan finishes (the model is half-loaded)', async () => {
    await pool.query('TRUNCATE scan_jobs CASCADE');
    await put(bucket(1, publicPolicy));
    expect(await findings.evaluate('t')).toBeNull();
    expect(events()).toEqual([]);
  });

  it('two evaluations at the same time still open each problem once', async () => {
    await put(bucket(1, publicPolicy));
    await put(res('ec2:volume', 'vol-9', 'us-east-1', { State: 'available' }));
    const other = new FindingsService(db, queue);
    await Promise.all([findings.evaluate('a'), other.evaluate('b'), findings.evaluate('c')]);
    expect(events().filter((e) => e.type === 'finding.opened')).toHaveLength(2);
    expect((await pool.query("SELECT count(*)::int AS n FROM findings WHERE status = 'open'")).rows[0].n).toBe(2);
  });

  it('changed evidence on a still-open finding is updated quietly', async () => {
    const vol = res('ec2:volume', 'vol-1', 'us-east-1', { State: 'available', Size: 10 });
    await put(vol);
    await findings.evaluate('t');
    events();
    await put({ ...vol, version: 2, attributes: { State: 'available', Size: 20 } });
    await findings.evaluate('t');
    expect(events()).toEqual([]);
    expect((await pool.query('SELECT details FROM findings')).rows[0].details.sizeGiB).toBe(20);
  });
});

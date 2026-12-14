import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { FindingEvent, FindingsService } from '../../src/modules/findings/findings.service';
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

  /** Records a finished scan; `unreadable` = slices it could not read. */
  async function finishedScan(unreadable: { type: string; region: string }[]) {
    const { rows } = await pool.query(
      `INSERT INTO scan_jobs (trigger, status, finished_at) VALUES ('test', $1, now() + make_interval(secs => $2)) RETURNING id`,
      [unreadable.length ? 'partial' : 'complete', ++v],
    );
    for (const s of unreadable) {
      await pool.query(`INSERT INTO scan_job_parts (scan_job_id, resource_type, region, status) VALUES ($1, $2, $3, 'denied')`, [rows[0].id, s.type, s.region]);
    }
  }
  const put = (r: Resource) => store.upsert(pool, r, { kind: 'event', eventId: `e${++v}`, at: new Date() });
  const events = () => queue.take(Q.findingEvents) as FindingEvent[];
  const bucket = (version: number, policy: string | null) => res('s3:bucket', 'site', 'global', { Name: 'site', Policy: policy }, version);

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

  it('TRAP: a slice that became unreadable keeps its findings open (and opens nothing new there)', async () => {
    const eip = res('ec2:address', 'eipalloc-1', 'us-east-1', { PublicIp: '1.2.3.4' });
    await put(eip);
    await findings.evaluate('t');
    expect(events().map((e) => e.type)).toEqual(['finding.opened']);

    // The customer narrows our role: addresses in us-east-1 can no longer be read.
    await finishedScan([{ type: 'ec2:address', region: 'us-east-1' }]);
    // Even if the stored copy now looked fine, we cannot know: leave the finding alone.
    await put({ ...eip, version: 2, attributes: { PublicIp: '1.2.3.4', AssociationId: 'x' } });
    const other = res('ec2:address', 'eipalloc-2', 'us-east-1', {});
    await put(other);
    const s = await findings.evaluate('t');
    expect(s?.resolved).toEqual([]);
    expect(s?.opened).toEqual([]);
    expect(s?.frozen).toBeGreaterThan(0);

    // Access restored, and the next scan reads it.
    await finishedScan([]);
    const after = await findings.evaluate('t');
    expect(after?.resolved.map((e) => e.resourceArn)).toEqual([eip.arn]);
    expect(after?.opened.map((e) => e.resourceArn)).toEqual([other.arn]);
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

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { Reconciler } from '../../src/modules/discovery/reconciler';
import { ScanPartJob, ScanService } from '../../src/modules/discovery/scan.service';
import { EventApplierService } from '../../src/modules/events/event-applier.service';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { QueueService } from '../../src/queue/queue.service';
import { Q, QueueName } from '../../src/queue/queues';
import { FakeInventoryClient } from '../fakes/fake-inventory-client';
import { RecordingQueue, res, simAccount } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

/**
 * Review finding: a change could miss its findings check. findings-evaluate
 * holds at most one waiting job. If one is already waiting, a change's request
 * (made inside its transaction) is dropped; if that waiting job then starts
 * BEFORE the change commits, it evaluates without the change, and nothing is
 * left waiting to see it. Reproduced here with real pg-boss: the waiting job is
 * started at exactly that moment. Afterwards a job must still be waiting.
 */
describe.skipIf(!testDbUrl)('findings check after a change (real pg-boss)', () => {
  let db: DbService;
  let boss: QueueService;
  const config = { DATABASE_URL: testDbUrl } as AppConfig;

  beforeAll(async () => {
    await (await freshTestDb()).end();
    db = new DbService(config);
    boss = new QueueService(config, { maintenance: false }, db);
    await boss.onModuleInit();
  });
  beforeEach(async () => {
    await db.query("DELETE FROM pgboss.job WHERE name = 'findings-evaluate'");
    await db.query('TRUNCATE resources, relationships, received_events, scan_jobs CASCADE');
  });
  afterAll(async () => {
    await boss?.onModuleDestroy();
    await db?.onModuleDestroy();
  });

  const evaluateJobs = async () =>
    (await db.query<{ state: string; n: number }>(
      "SELECT state::text, count(*)::int AS n FROM pgboss.job WHERE name = 'findings-evaluate' GROUP BY 1",
    )).rows.reduce<Record<string, number>>((m, r) => ({ ...m, [r.state]: r.n }), {});

  /**
   * findings-evaluate goes to real pg-boss; everything else is recorded. The
   * first findings request made INSIDE a transaction triggers the race: the
   * waiting job is started (as a worker would) before that transaction commits.
   */
  function racingQueue() {
    const recorded = new RecordingQueue();
    let raced = false;
    const queue = {
      async send(name: QueueName, data: object, opts: { tx?: unknown; singletonKey?: string } = {}) {
        if (name !== Q.findingsEvaluate) return recorded.send(name, data, opts);
        const id = await boss.send(name, data, opts as never);
        if (opts.tx && !raced) {
          raced = true;
          // A worker takes the waiting job now, on its own connection, before our commit.
          await db.query("UPDATE pgboss.job SET state = 'active', started_on = now() WHERE name = 'findings-evaluate' AND state = 'created'");
        }
        return id;
      },
    };
    return { queue, recorded };
  }

  it('an event applied while a waiting check starts still leaves a check waiting', async () => {
    await boss.send(Q.findingsEvaluate, { trigger: 'an earlier change' }); // already waiting
    const { queue } = racingQueue();
    const fake = new FakeInventoryClient(simAccount(['us-east-1']));
    const applier = new EventApplierService(db, new ResourceStore(), fake, queue);
    const vol = res('ec2:volume', 'vol-1', 'us-east-1');
    const r = await applier.apply({ receivedAt: new Date().toISOString(), event: {
      eventId: 'evt-race', type: 'resource.created', occurredAt: new Date().toISOString(), arn: vol.arn,
      resourceType: vol.type, region: vol.region, accountId: vol.accountId, version: 1, resource: vol } });
    expect(r?.outcome).toBe('applied');
    // The earlier job is running without our change; one must be waiting to see it.
    expect(await evaluateJobs()).toEqual({ active: 1, created: 1 });
  });

  it('a scan closing while a waiting check starts still leaves a check waiting', async () => {
    await boss.send(Q.findingsEvaluate, { trigger: 'an earlier change' });
    const { queue, recorded } = racingQueue();
    const fake = new FakeInventoryClient(simAccount(['us-east-1'])).put(res('ec2:volume', 'vol-1', 'us-east-1'));
    const store = new ResourceStore();
    const scans = new ScanService(db, queue, fake, store, new Reconciler(store),
      { INVENTORY_REGIONS: ['us-east-1'], SCAN_TIMEOUT_MINUTES: 15, SCAN_PART_STALE_SECONDS: 60 });
    await scans.start({ trigger: 'manual' });
    for (const p of recorded.take(Q.scanPart) as ScanPartJob[]) await scans.runPart(p);
    const [fin] = recorded.take(Q.scanFinalize);
    expect((await scans.finalize(fin))?.status).toBe('complete');
    expect(await evaluateJobs()).toEqual({ active: 1, created: 1 });
  });
});

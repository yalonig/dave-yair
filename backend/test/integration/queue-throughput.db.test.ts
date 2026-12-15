import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { EventApplierService } from '../../src/modules/events/event-applier.service';
import { EventIntakeService } from '../../src/modules/events/event-intake.service';
import { EventsWorker } from '../../src/modules/events/events.worker';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { QueueService } from '../../src/queue/queue.service';
import { Q } from '../../src/queue/queues';
import { FakeInventoryClient } from '../fakes/fake-inventory-client';
import { res, simAccount } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

/**
 * Review finding: events were applied at about 8 a second. Each of the four
 * pollers took one job per fetch, and pg-boss waits until half a second has
 * passed between fetches, so a burst of 400 took ~50 s. Pollers now take
 * batches; a failing job must still fail on its own.
 */
describe.skipIf(!testDbUrl)('queue workers under load (real pg-boss)', () => {
  let db: DbService;
  let queue: QueueService;
  const config = { DATABASE_URL: testDbUrl } as AppConfig;
  const until = async (check: () => Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  beforeAll(async () => {
    await (await freshTestDb()).end();
    db = new DbService(config);
    queue = new QueueService(config, { maintenance: false }, db);
    await queue.onModuleInit();
  });
  afterAll(async () => {
    await queue?.onModuleDestroy();
    await db?.onModuleDestroy();
  });

  it('a failing job in a batch fails alone; the others run once and complete at once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await queue.send(Q.findingEvents, { n: i }))!);
    const runs = new Map<number, number>();
    await queue.work<{ n: number }>(Q.findingEvents, 1, async (job) => {
      runs.set(job.data.n, (runs.get(job.data.n) ?? 0) + 1);
      if (job.data.n === 2) throw new Error('this one is broken');
    }, { batchSize: 10 });
    const states = async () =>
      (await db.query<{ id: string; state: string }>('SELECT id, state::text FROM pgboss.job WHERE id = ANY($1)', [ids])).rows;
    // Well before the 2 s retry delay: the good jobs must not wait for, or repeat with, the bad one.
    expect(await until(async () => (await states()).filter((s) => s.state === 'completed').length === 4, 1_500)).toBe(true);
    expect((await states()).filter((s) => s.state !== 'completed')).toEqual([{ id: ids[2], state: 'retry' }]);
    expect([0, 1, 3, 4].map((n) => runs.get(n))).toEqual([1, 1, 1, 1]);
  });

  it('a burst of 400 events is applied in a few seconds, not ~50', async () => {
    const fake = new FakeInventoryClient(simAccount(['us-east-1']));
    const store = new ResourceStore();
    const intake = new EventIntakeService(db, queue);
    await new EventsWorker(new EventApplierService(db, store, fake, queue), queue).onApplicationBootstrap();

    const started = Date.now();
    for (let i = 0; i < 400; i++) {
      const vol = res('ec2:volume', `vol-burst-${i}`, 'us-east-1');
      await intake.accept({ eventId: `evt-burst-${i}`, type: 'resource.created', occurredAt: new Date().toISOString(), arn: vol.arn,
        resourceType: vol.type, region: vol.region, accountId: vol.accountId, version: 1, resource: vol });
    }
    const applied = async () =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM received_events WHERE event_id LIKE 'evt-burst-%' AND processed_at IS NOT NULL")).rows[0].n === 400;
    expect(await until(applied, 30_000)).toBe(true);
    const seconds = (Date.now() - started) / 1000;
    console.log(JSON.stringify({ events: 400, seconds, perSecond: Math.round(400 / seconds) }));
    expect(seconds).toBeLessThan(15);
  }, 60_000);
});

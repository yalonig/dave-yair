import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { replayDeadLetters } from '../../src/modules/dead-letters/replay';
import { Q } from '../../src/queue/queues';
import { RecordingQueue } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

describe.skipIf(!testDbUrl)('replaying dead letters (real Postgres)', () => {
  let pool: Pool;
  let db: DbService;
  beforeAll(async () => {
    pool = await freshTestDb();
    db = new DbService({ DATABASE_URL: testDbUrl } as AppConfig);
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE dead_letters');
    await pool.query(`INSERT INTO dead_letters (queue, dead_job_id, data, error) VALUES
      ('inventory-event', 'a', '{"event":{"eventId":"evt_1"}}', '{"message":"sim down"}'),
      ('inventory-event', 'b', '{"event":{"eventId":"evt_2"}}', '{"message":"sim down"}'),
      ('scan-finalize',   'c', '{"scanJobId":7}',              '{"message":"db down"}')`);
  });
  afterAll(async () => {
    await db?.onModuleDestroy();
    await pool?.end();
  });

  it('sends each dead letter back to its own queue, once, and marks it replayed', async () => {
    const queue = new RecordingQueue();
    expect(await replayDeadLetters(db, queue)).toEqual({ replayed: 3, wouldReplay: 3 });
    expect(queue.take(Q.inventoryEvent)).toEqual([{ event: { eventId: 'evt_1' } }, { event: { eventId: 'evt_2' } }]);
    expect(queue.take(Q.scanFinalize)).toEqual([{ scanJobId: 7 }]);
    expect((await pool.query('SELECT count(*)::int AS n FROM dead_letters WHERE replayed_at IS NULL')).rows[0].n).toBe(0);
    // Running it again replays nothing.
    expect(await replayDeadLetters(db, queue)).toEqual({ replayed: 0, wouldReplay: 0 });
  });

  it('can be limited to one queue or one row, and can only list (dry run)', async () => {
    const queue = new RecordingQueue();
    expect(await replayDeadLetters(db, queue, { queue: 'scan-finalize', dryRun: true })).toEqual({ replayed: 0, wouldReplay: 1 });
    expect(queue.sent).toHaveLength(0);
    expect(await replayDeadLetters(db, queue, { queue: 'scan-finalize' })).toEqual({ replayed: 1, wouldReplay: 1 });
    const { rows } = await pool.query("SELECT id FROM dead_letters WHERE dead_job_id = 'a'");
    expect(await replayDeadLetters(db, queue, { id: rows[0].id })).toEqual({ replayed: 1, wouldReplay: 1 });
    expect((await pool.query("SELECT dead_job_id FROM dead_letters WHERE replayed_at IS NULL")).rows).toEqual([{ dead_job_id: 'b' }]);
  });

  it('refuses an unknown queue name', async () => {
    await expect(replayDeadLetters(db, new RecordingQueue(), { queue: 'nope' })).rejects.toThrow(/unknown queue/);
  });
});

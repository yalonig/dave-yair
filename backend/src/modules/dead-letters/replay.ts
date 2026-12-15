import { createLogger } from '../../common/logger';
import { DbService } from '../../db/db.service';
import { QueueService } from '../../queue/queue.service';
import { WORK_QUEUE_NAMES, WorkQueueName } from '../../queue/queues';

const log = createLogger('dead-letters');

export interface ReplayOptions {
  /** Only this queue's dead letters (e.g. 'inventory-event'). */
  queue?: string;
  /** Only this dead_letters row. */
  id?: number;
  /** List what would be replayed, change nothing. */
  dryRun?: boolean;
}

/**
 * Sends dead-lettered jobs back to the queue they came from, once the cause is
 * fixed. Each one is re-queued and marked replayed in the same transaction, so
 * a row is never replayed twice, and a job is never marked without being sent.
 * Replaying is safe because every handler is idempotent.
 */
export async function replayDeadLetters(db: DbService, queue: Pick<QueueService, 'send'>, opts: ReplayOptions = {}) {
  if (opts.queue && !WORK_QUEUE_NAMES.includes(opts.queue as WorkQueueName)) {
    throw new Error(`unknown queue "${opts.queue}"; one of: ${WORK_QUEUE_NAMES.join(', ')}`);
  }
  const { rows } = await db.query<{ id: number; queue: WorkQueueName; data: object }>(
    `SELECT id, queue, data FROM dead_letters
      WHERE replayed_at IS NULL AND ($1::text IS NULL OR queue = $1) AND ($2::bigint IS NULL OR id = $2)
      ORDER BY id`,
    [opts.queue ?? null, opts.id ?? null],
  );
  if (opts.dryRun) {
    for (const r of rows) log.info({ deadLetterId: r.id, queue: r.queue, data: r.data }, 'would replay');
    return { replayed: 0, wouldReplay: rows.length };
  }
  let replayed = 0;
  for (const r of rows) {
    const done = await db.tx(async (tx) => {
      // Claim the row first: two replays at once cannot both send it.
      const claimed = await tx.query('UPDATE dead_letters SET replayed_at = now() WHERE id = $1 AND replayed_at IS NULL', [r.id]);
      if (!claimed.rowCount) return false;
      await queue.send(r.queue, r.data ?? {}, { tx });
      return true;
    });
    if (done) {
      replayed++;
      log.info({ deadLetterId: r.id, queue: r.queue }, 'dead letter replayed onto its queue');
    }
  }
  return { replayed, wouldReplay: rows.length };
}

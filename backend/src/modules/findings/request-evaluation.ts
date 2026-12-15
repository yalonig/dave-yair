import { createLogger } from '../../common/logger';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';

const log = createLogger('findings');

/**
 * Asks for a findings evaluation after a change has committed. Together with the
 * request made inside the transaction, one of the two always lands on a job that
 * starts after the commit: either the waiting job had not started by the commit
 * (and so sees the change), or it had, and this one becomes the waiting job.
 * A failure here is only logged: the in-transaction request and the next scan
 * still cover the change.
 */
export async function requestAfterCommit(queue: Pick<QueueService, 'send'>, trigger: string): Promise<void> {
  try {
    await queue.send(Q.findingsEvaluate, { trigger });
  } catch (err) {
    log.warn({ trigger, err: err instanceof Error ? err.message : String(err) }, 'could not request a findings evaluation after commit; the next change or scan will');
  }
}

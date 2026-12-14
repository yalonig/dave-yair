import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { createLogger } from '../../common/logger';
import { DbService } from '../../db/db.service';
import { QueueService } from '../../queue/queue.service';
import { WORK_QUEUE_NAMES, deadLetterOf } from '../../queue/queues';

const log = createLogger('dead-letters');

/**
 * Consumes every dead-letter queue. A job lands there after exhausting its
 * retries (e.g. an event whose resource fetch kept failing with 5xx). Each one
 * is stored in `dead_letters` (once: the dead job's id is unique) and logged
 * as an error, so nothing fails silently. The data is kept as sent, so it can
 * be replayed onto its queue once the cause is fixed.
 */
@Injectable()
export class DeadLetterWorker implements OnApplicationBootstrap {
  constructor(
    private readonly db: DbService,
    private readonly queue: QueueService,
  ) {}

  async onApplicationBootstrap() {
    for (const source of WORK_QUEUE_NAMES) {
      await this.queue.work<Record<string, unknown>>(deadLetterOf(source), 1, async (job) => {
        const error = (job as { output?: unknown }).output ?? null;
        const { rowCount } = await this.db.query(
          `INSERT INTO dead_letters (queue, dead_job_id, data, error) VALUES ($1, $2, $3, $4)
           ON CONFLICT (dead_job_id) DO NOTHING`,
          [source, job.id, JSON.stringify(job.data), error === null ? null : JSON.stringify(error)],
        );
        if (rowCount) log.error({ queue: source, deadJobId: job.id, data: job.data, error }, `job dead-lettered after all retries (${source})`);
      }, { includeMetadata: true });
    }
  }
}

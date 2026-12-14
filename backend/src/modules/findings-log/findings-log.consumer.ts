import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { createLogger } from '../../common/logger';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';

const log = createLogger('findings-log');

/**
 * The downstream consumer of finding events. In production this would be a
 * notifier or ticketing integration; here it writes one log line per event,
 * which is what reviewers read.
 */
@Injectable()
export class FindingsLogConsumer implements OnApplicationBootstrap {
  constructor(private readonly queue: QueueService) {}

  async onApplicationBootstrap() {
    await this.queue.work<Record<string, unknown>>(Q.findingEvents, 1, async (job) => {
      const event = job.data;
      log.info({ ...event, jobId: job.id }, `${String(event.type)}: ${String(event.title)} (${String(event.resourceArn)})`);
    }, { batchSize: 100 });
    log.info('consuming finding events');
  }
}

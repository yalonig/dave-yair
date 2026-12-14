import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';
import { FindingsService } from './findings.service';

export interface FindingsEvaluateJob {
  trigger: string;
}

/**
 * Consumes findings-evaluate. That queue is 'stately': at most one job queued
 * and one running, so a burst of changes (a scan, many events) collapses into
 * one queued evaluation, and a change made while one runs is still picked up
 * by the next.
 */
@Injectable()
export class FindingsWorker implements OnApplicationBootstrap {
  constructor(
    private readonly findings: FindingsService,
    private readonly queue: QueueService,
  ) {}

  async onApplicationBootstrap() {
    await this.queue.work<FindingsEvaluateJob>(Q.findingsEvaluate, 1, async (job) => {
      await this.findings.evaluate(job.data.trigger);
    });
  }
}

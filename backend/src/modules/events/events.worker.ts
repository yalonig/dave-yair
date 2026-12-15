import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';
import { EventApplierService } from './event-applier.service';
import { InventoryEventJob } from './event.types';

/** Consumes inventory events queued by the webhook receiver. */
@Injectable()
export class EventsWorker implements OnApplicationBootstrap {
  constructor(
    private readonly applier: EventApplierService,
    private readonly queue: QueueService,
  ) {}

  async onApplicationBootstrap() {
    // Several in parallel is safe: writes to one ARN are serialised and version-guarded.
    // Batches of 20 per poll: one job per poll would cap the worker at ~8 events a second.
    await this.queue.work<InventoryEventJob>(Q.inventoryEvent, 4, async (job) => {
      await this.applier.apply(job.data);
    }, { batchSize: 20 });
  }
}

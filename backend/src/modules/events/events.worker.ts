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
    await this.queue.work<InventoryEventJob>(Q.inventoryEvent, 4, async (job) => {
      await this.applier.apply(job.data);
    });
  }
}

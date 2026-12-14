import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '../../common/logger';
import { DbService } from '../../db/db.service';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';
import { InventoryEvent, InventoryEventJob } from './event.types';

const log = createLogger('webhook');

export type IntakeResult = 'queued' | 'duplicate';

/**
 * The webhook receiver's only write. In one transaction: remember the event id
 * and, if it is new, enqueue the work. A redelivery (same id) only bumps a
 * counter. Because the job is enqueued inside the same transaction, an event
 * is never recorded without its job, nor queued twice.
 *
 * This is the first of two duplicate guards; the worker's version check is the
 * second, and the one correctness rests on (two different event ids can still
 * describe the same change).
 */
@Injectable()
export class EventIntakeService {
  constructor(
    private readonly db: DbService,
    @Inject(QueueService) private readonly queue: Pick<QueueService, 'send'>,
  ) {}

  async accept(event: InventoryEvent): Promise<IntakeResult> {
    const receivedAt = new Date();
    const result = await this.db.tx(async (tx) => {
      const { rows } = await tx.query<{ inserted: boolean; deliveries: number }>(
        `INSERT INTO received_events (event_id, event_type, arn, version, resource_type, occurred_at, received_at, last_delivery_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (event_id) DO UPDATE
           SET deliveries = received_events.deliveries + 1, last_delivery_at = EXCLUDED.last_delivery_at
         RETURNING (xmax = 0) AS inserted, deliveries`,
        [event.eventId, event.type, event.arn, event.version, event.resourceType, event.occurredAt, receivedAt],
      );
      if (!rows[0].inserted) return { kind: 'duplicate' as const, deliveries: rows[0].deliveries };
      await this.queue.send<InventoryEventJob>(Q.inventoryEvent, { event, receivedAt: receivedAt.toISOString() }, { tx });
      return { kind: 'queued' as const, deliveries: 1 };
    });

    const fields = { eventId: event.eventId, type: event.type, arn: event.arn, version: event.version };
    if (result.kind === 'duplicate') {
      log.info({ ...fields, deliveries: result.deliveries }, 'event ignored: duplicate delivery');
    } else {
      log.info(fields, 'event received and queued');
    }
    return result.kind;
  }
}

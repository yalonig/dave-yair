import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '../../common/logger';
import { DbService, Sql } from '../../db/db.service';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';
import { INVENTORY_CLIENT, InventoryClient } from '../inventory-client/inventory-client';
import { AccessDeniedError } from '../inventory-client/inventory.errors';
import { Resource, ResourceSchema } from '../inventory-client/inventory.types';
import { ResourceStore } from '../inventory-store/resource-store';
import { DeleteDecision, UpsertDecision } from '../inventory-store/write-decision';
import { resourceType } from '../resource-types/registry';
import { requestAfterCommit } from '../findings/request-evaluation';
import { DELETION_EVENT, FULL_RESOURCE_EVENTS, InventoryEvent, InventoryEventJob } from './event.types';

const log = createLogger('events');

/** What happened to one event. Stored in received_events.outcome. */
export type EventOutcome =
  | 'applied' //         the model changed
  | 'already-current' // we already held this version (a scan or another event got there first)
  | 'stale' //           we hold a newer version, or a newer deletion: ignored
  | 'unsupported' //     a resource type we do not handle: recorded, ignored
  | 'unreadable' //      a "something changed" event whose resource we may not read (403)
  | 'not-found' //       a "something changed" event whose resource no longer exists (404)
  | 'invalid'; //        the payload did not hold a valid resource

export interface ApplyResult {
  outcome: EventOutcome;
  /** True when the account model changed: findings must be re-evaluated. */
  modelChanged: boolean;
}

/**
 * Applies one queued event to the account model. Safe to run more than once
 * for the same event and in any order with other events: every write goes
 * through the version rules in ResourceStore.
 *
 *   resource.created / resource.updated   upsert the resource in the event
 *   resource.deleted                      delete at the event's version
 *   anything else (policy attached/detached, bucket policy changed, snapshot
 *   permission changed, types we have never seen)
 *                                         the event only says "this changed":
 *                                         fetch the resource and upsert that
 */
@Injectable()
export class EventApplierService {
  constructor(
    private readonly db: DbService,
    private readonly store: ResourceStore,
    @Inject(INVENTORY_CLIENT) private readonly client: InventoryClient,
    @Inject(QueueService) private readonly queue: Pick<QueueService, 'send'>,
  ) {}

  async apply(job: InventoryEventJob): Promise<ApplyResult | null> {
    const { event } = job;
    if (await this.alreadyProcessed(event.eventId)) {
      log.debug({ eventId: event.eventId }, 'event job redelivered after it was processed, skipping');
      return null;
    }
    // "Heard about it" for reconciliation = when we apply it, the latest (most protective) moment.
    const at = new Date();

    if (!resourceType(event.resourceType)) {
      return this.finish(event, 'unsupported', `resource type ${event.resourceType} is not supported`, false);
    }

    if (event.type === DELETION_EVENT) {
      const result = await this.db.tx(async (tx) => {
        const r = await this.store.delete(tx, event, { kind: 'event', eventId: event.eventId, at }, 'deletion-event');
        return this.record(tx, event, ...fromDelete(r.decision, r.storedVersion));
      });
      return this.report(event, result);
    }

    let resource: Resource;
    let detail: string | null = null;
    // When the copy we apply was true: the event's time for a resource carried
    // in the webhook (it may have been delayed), null for one we fetched now.
    let asOf: Date | null = new Date(event.occurredAt);
    if (FULL_RESOURCE_EVENTS.has(event.type)) {
      const parsed = ResourceSchema.safeParse(event.resource);
      if (!parsed.success || parsed.data.arn !== event.arn) {
        const why = parsed.success ? 'resource.arn does not match event.arn' : parsed.error.issues[0].message;
        return this.finish(event, 'invalid', `payload is not a valid resource: ${why}`, false);
      }
      resource = parsed.data;
    } else {
      // Only says that something changed. Errors other than 403/404 propagate:
      // the queue retries the job with backoff, then dead-letters it.
      let fetched: Resource | null;
      try {
        fetched = await this.client.get(event.arn);
      } catch (err) {
        if (!(err instanceof AccessDeniedError)) throw err;
        await this.db.tx((tx) => this.store.noteEvent(tx, event.arn, at));
        return this.finish(event, 'unreadable', `fetch denied: ${err.message}`, false);
      }
      if (!fetched) {
        // Gone since. Deliberately NOT recorded as "heard about it": a 404 is evidence
        // the resource no longer exists, so it must not shield it from deletion by the
        // next complete scan (unlike a 403 above, where we genuinely cannot tell).
        return this.finish(event, 'not-found', 'resource no longer exists; its deletion event or the next complete scan will remove it', false);
      }
      resource = fetched;
      asOf = null;
      detail = `fetched version ${fetched.version}`;
    }

    const result = await this.db.tx(async (tx) => {
      const r = await this.store.upsert(tx, resource, { kind: 'event', eventId: event.eventId, at, asOf });
      const [outcome, d, changed] = fromUpsert(r.decision, r.storedVersion);
      return this.record(tx, event, outcome, [detail, d].filter(Boolean).join('; ') || null, changed);
    });
    return this.report(event, result);
  }

  private async alreadyProcessed(eventId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ processed_at: Date | null }>('SELECT processed_at FROM received_events WHERE event_id = $1', [eventId]);
    return rows[0]?.processed_at != null;
  }

  private async finish(event: InventoryEvent, outcome: EventOutcome, detail: string, changed: boolean) {
    const result = await this.db.tx((tx) => this.record(tx, event, outcome, detail, changed));
    return this.report(event, result);
  }

  /**
   * Stores the outcome on the event's row (created if the intake row is missing)
   * and, if the model changed, requests a findings evaluation in the same
   * transaction, so a crash cannot lose the request. That alone is not enough:
   * findings-evaluate holds at most one waiting job, so if one is already
   * waiting, this request is dropped, and if that waiting job starts before this
   * transaction commits, it never sees this change. report() therefore asks
   * again after the commit (see requestAfterCommit).
   */
  private async record(tx: Sql, event: InventoryEvent, outcome: EventOutcome, detail: string | null, modelChanged: boolean) {
    if (modelChanged) await this.queue.send(Q.findingsEvaluate, { trigger: `event ${event.eventId}` }, { tx });
    await tx.query(
      `INSERT INTO received_events (event_id, event_type, arn, version, resource_type, occurred_at, processed_at, outcome, detail)
       VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8)
       ON CONFLICT (event_id) DO UPDATE SET processed_at = now(), outcome = EXCLUDED.outcome, detail = EXCLUDED.detail`,
      [event.eventId, event.type, event.arn, event.version, event.resourceType, event.occurredAt, outcome, detail],
    );
    return { outcome, detail, modelChanged };
  }

  private async report(event: InventoryEvent, r: { outcome: EventOutcome; detail: string | null; modelChanged: boolean }): Promise<ApplyResult> {
    if (r.modelChanged) await requestAfterCommit(this.queue, `event ${event.eventId}`);
    const fields = { eventId: event.eventId, type: event.type, arn: event.arn, version: event.version, outcome: r.outcome, detail: r.detail };
    const message: Record<EventOutcome, string> = {
      applied: 'event applied',
      'already-current': 'event ignored: duplicate (this version is already stored)',
      stale: 'event ignored: older than the stored version',
      unsupported: 'event ignored: unsupported resource type',
      unreadable: 'event not applied: resource unreadable (access denied)',
      'not-found': 'event not applied: resource no longer exists',
      invalid: 'event rejected: invalid payload',
    };
    if (event.type === DELETION_EVENT && r.outcome === 'applied') log.info({ ...fields, reason: 'deletion event' }, 'resource deleted (deletion event)');
    else if (r.outcome === 'invalid') log.error(fields, message[r.outcome]);
    else if (r.outcome === 'unreadable' || r.outcome === 'unsupported') log.warn(fields, message[r.outcome]);
    else log.info(fields, message[r.outcome]);
    return { outcome: r.outcome, modelChanged: r.modelChanged };
  }
}

function fromUpsert(decision: UpsertDecision, stored: number | null): [EventOutcome, string | null, boolean] {
  switch (decision) {
    case 'create':
      return ['applied', 'created', true];
    case 'update':
      return ['applied', `updated from version ${stored}`, true];
    case 'same':
      return ['already-current', null, false];
    case 'stale':
      return ['stale', `stored version ${stored} is newer`, false];
    case 'deleted-newer':
      return ['stale', `resource was deleted at version ${stored}`, false];
    case 'gone':
      return ['stale', 'a complete scan that started after this event did not find the resource: already gone', false];
  }
}

function fromDelete(decision: DeleteDecision, stored: number | null): [EventOutcome, string | null, boolean] {
  switch (decision) {
    case 'delete':
      return ['applied', `deleted (was version ${stored})`, true];
    case 'tombstone':
      return ['applied', 'deleted before we ever saw it: tombstone stored', true];
    case 'already-deleted':
      return ['already-current', null, false];
    case 'stale':
      return ['stale', `stored version ${stored} is not older than the deletion`, false];
  }
}


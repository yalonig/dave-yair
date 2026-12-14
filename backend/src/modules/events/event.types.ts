import { z } from 'zod';

/**
 * The fields every simulator event has. `type` stays an open string: an event
 * type we do not know yet is accepted and recorded, then handled generically
 * (fetch the resource) or ignored, never rejected.
 */
export const InventoryEventSchema = z
  .object({
    eventId: z.string().min(1),
    type: z.string().min(1),
    occurredAt: z.string().datetime(),
    arn: z.string().startsWith('arn:'),
    resourceType: z.string().min(1),
    region: z.string().min(1),
    accountId: z.string().min(1),
    version: z.number().int().min(1),
    /** resource.created / resource.updated: the whole resource after the change. */
    resource: z.unknown().optional(),
    /** iam.policy.attached / detached. */
    policyArn: z.string().optional(),
  })
  .passthrough();

export type InventoryEvent = z.infer<typeof InventoryEventSchema>;

/** What the webhook receiver puts on the queue. */
export interface InventoryEventJob {
  event: InventoryEvent;
  receivedAt: string;
}

/** Event types that carry the whole resource. Everything else is "something changed: fetch it". */
export const FULL_RESOURCE_EVENTS = new Set(['resource.created', 'resource.updated']);
export const DELETION_EVENT = 'resource.deleted';

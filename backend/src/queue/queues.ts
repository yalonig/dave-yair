/**
 * Every queue in the system, in one place, with its delivery policy.
 * pg-boss gives at-least-once delivery: a job whose handler throws (or whose
 * process dies) is retried, and after retryLimit it is moved to its queue's
 * dead-letter queue (`<queue>-dead`), where the dead-letter consumer records
 * and logs it. Handlers are therefore written to be idempotent.
 */
export const Q = {
  /** Webhook → worker. Payload: the verified event. */
  inventoryEvent: 'inventory-event',
  /** Start a full scan (startup or the periodic rescan). */
  scanStart: 'scan-start',
  /** One (type, region) slice of a scan. */
  scanPart: 'scan-part',
  /** Close a scan once all its parts finished, then reconcile deletions. */
  scanFinalize: 'scan-finalize',
  /** Re-run the finding detectors against the current model. */
  findingsEvaluate: 'findings-evaluate',
  /** finding.opened / finding.resolved, consumed by findings-log. */
  findingEvents: 'finding-events',
} as const;

export type WorkQueueName = (typeof Q)[keyof typeof Q];
/** One dead-letter queue per work queue, so a dead job says where it came from. */
export type DeadLetterQueueName = `${WorkQueueName}-dead`;
export type QueueName = WorkQueueName | DeadLetterQueueName;

export const deadLetterOf = (name: WorkQueueName): DeadLetterQueueName => `${name}-dead`;

export interface QueueDefinition {
  name: QueueName;
  /** stately: at most one queued + one active job (debounce). standard: no limit. */
  policy: 'standard' | 'stately';
  retryLimit: number;
  retryDelay: number;
  retryBackoff: boolean;
  expireInSeconds: number;
  deadLetter?: QueueName;
}

const WORK_QUEUES: Omit<QueueDefinition, 'deadLetter'>[] = [
  { name: Q.inventoryEvent, policy: 'standard', retryLimit: 8, retryDelay: 2, retryBackoff: true, expireInSeconds: 120 },
  { name: Q.scanStart, policy: 'stately', retryLimit: 3, retryDelay: 5, retryBackoff: true, expireInSeconds: 60 },
  // A part retries its own HTTP calls internally; the job-level retry only covers a crashed worker.
  // Liveness is judged by the part's heartbeat (ScanService.reclaimDeadParts), not by this expiry:
  // a dead worker's part is failed within a minute; when its job later expires, the retry finds
  // the part already finished and skips it.
  { name: Q.scanPart, policy: 'standard', retryLimit: 2, retryDelay: 5, retryBackoff: true, expireInSeconds: 900 },
  { name: Q.scanFinalize, policy: 'standard', retryLimit: 5, retryDelay: 5, retryBackoff: true, expireInSeconds: 300 },
  { name: Q.findingsEvaluate, policy: 'stately', retryLimit: 5, retryDelay: 2, retryBackoff: true, expireInSeconds: 300 },
  { name: Q.findingEvents, policy: 'standard', retryLimit: 10, retryDelay: 2, retryBackoff: true, expireInSeconds: 60 },
];

/** Dead-letter queues first: a work queue's definition references its DLQ, which must exist. */
export const QUEUE_DEFINITIONS: QueueDefinition[] = [
  ...WORK_QUEUES.map((q) => ({
    name: deadLetterOf(q.name as WorkQueueName),
    policy: 'standard' as const,
    retryLimit: 3,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds: 60,
  })),
  ...WORK_QUEUES.map((q) => ({ ...q, deadLetter: deadLetterOf(q.name as WorkQueueName) })),
];

export const WORK_QUEUE_NAMES = WORK_QUEUES.map((q) => q.name as WorkQueueName);

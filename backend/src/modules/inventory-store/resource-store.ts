import { Injectable } from '@nestjs/common';
import { Sql } from '../../db/db.service';
import { Resource } from '../inventory-client/inventory.types';
import { resourceType } from '../resource-types/registry';
import { DeleteDecision, DeletionReason, StoredState, UpsertDecision, decideDelete, decideUpsert } from './write-decision';

/**
 * Where a write came from. Scans and events feed the same model. `at` is when
 * we applied it. For an event, `asOf` is when its data was true: the event's
 * occurredAt for a resource carried in the webhook, null when the worker
 * fetched the resource itself (a read of the present, like a scan).
 */
export type WriteSource =
  | { kind: 'scan'; scanJobId: number; at: Date }
  | { kind: 'event'; eventId: string; at: Date; asOf?: Date | null };

export interface DeletionRef {
  arn: string;
  resourceType: string;
  region: string;
  accountId: string;
  version: number;
}

export interface UpsertResult {
  decision: UpsertDecision;
  storedVersion: number | null;
}

export interface DeleteResult {
  decision: DeleteDecision;
  storedVersion: number | null;
}

/**
 * The only code that writes the account model (resources + relationships).
 * Every method takes the transaction to run in, so callers can make the write
 * atomic with their own bookkeeping (event dedupe, scan progress, findings).
 *
 * Concurrency: each write takes a transaction-scoped advisory lock on the ARN,
 * so two workers applying versions of the same resource are serialised and the
 * version check cannot race.
 */
@Injectable()
export class ResourceStore {
  async upsert(tx: Sql, resource: Resource, source: WriteSource): Promise<UpsertResult> {
    await lockArn(tx, resource.arn);
    const stored = await readState(tx, resource.arn);
    const asOf = source.kind === 'event' ? source.asOf ?? null : null;
    const goneSince = !stored && asOf ? await lastCompleteScanOfSlice(tx, resource) : null;
    const decision = decideUpsert(stored, resource.version, asOf, goneSince);

    if (decision === 'create' || decision === 'update') {
      await tx.query(
        `INSERT INTO resources (arn, resource_id, resource_type, region, account_id, version, deleted,
                                tags, attributes, last_modified, deleted_at, deleted_reason,
                                last_seen_scan_job_id, last_seen_at, last_event_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8, $9, NULL, NULL, $10, $11, $12, now())
         ON CONFLICT (arn) DO UPDATE SET
           resource_id = EXCLUDED.resource_id, resource_type = EXCLUDED.resource_type,
           region = EXCLUDED.region, account_id = EXCLUDED.account_id, version = EXCLUDED.version,
           deleted = false, deleted_at = NULL, deleted_reason = NULL, absent_as_of = NULL,
           tags = EXCLUDED.tags, attributes = EXCLUDED.attributes, last_modified = EXCLUDED.last_modified,
           last_seen_scan_job_id = COALESCE(EXCLUDED.last_seen_scan_job_id, resources.last_seen_scan_job_id),
           last_seen_at = COALESCE(EXCLUDED.last_seen_at, resources.last_seen_at),
           last_event_at = COALESCE(EXCLUDED.last_event_at, resources.last_event_at),
           updated_at = now()`,
        [
          resource.arn,
          resource.id,
          resource.type,
          resource.region,
          resource.accountId,
          resource.version,
          JSON.stringify(resource.tags),
          JSON.stringify(resource.attributes),
          resource.lastModified,
          source.kind === 'scan' ? source.scanJobId : null,
          source.kind === 'scan' ? source.at : null,
          source.kind === 'event' ? source.at : null,
        ],
      );
      await replaceRelationships(tx, resource);
    } else {
      await this.touch(tx, resource.arn, source, decision);
    }
    return { decision, storedVersion: stored?.version ?? null };
  }

  async delete(tx: Sql, ref: DeletionRef, source: WriteSource, reason: DeletionReason): Promise<DeleteResult> {
    await lockArn(tx, ref.arn);
    const stored = await readState(tx, ref.arn);
    const decision = decideDelete(stored, ref.version);

    if (decision === 'tombstone') {
      await tx.query(
        `INSERT INTO resources (arn, resource_id, resource_type, region, account_id, version, deleted,
                                deleted_at, deleted_reason, last_event_at)
         VALUES ($1, NULL, $2, $3, $4, $5, true, $6, $7, $8)`,
        [ref.arn, ref.resourceType, ref.region, ref.accountId, ref.version, source.at, reason, source.kind === 'event' ? source.at : null],
      );
    } else if (decision === 'delete') {
      await tx.query(
        `UPDATE resources SET deleted = true, version = $2, deleted_at = $3, deleted_reason = $4, absent_as_of = NULL,
                last_event_at = COALESCE($5, last_event_at), updated_at = now()
         WHERE arn = $1`,
        [ref.arn, ref.version, source.at, reason, source.kind === 'event' ? source.at : null],
      );
      await tx.query('DELETE FROM relationships WHERE from_arn = $1', [ref.arn]);
    } else {
      await this.touch(tx, ref.arn, source, decision);
    }
    return { decision, storedVersion: stored?.version ?? null };
  }

  /**
   * Marks a resource deleted because a complete scan did not return it.
   * Re-checks the conditions under the ARN lock, so an event that arrives while
   * reconciliation runs always wins: if anything touched the resource since the
   * scan started, it is not deleted. The version is kept (we never saw a
   * deletion version), and the scan's start is recorded as absent_as_of: a
   * later read of the present revives it, but a delayed event that happened
   * before that scan started does not (see decideUpsert).
   */
  async markAbsent(tx: Sql, arn: string, scan: { scanJobId: number; startedAt: Date; at: Date }): Promise<AbsentResult | null> {
    await lockArn(tx, arn);
    const { rows } = await tx.query<AbsentResult>(
      `UPDATE resources
          SET deleted = true, deleted_at = $4, deleted_reason = 'absent-from-scan', absent_as_of = $3, updated_at = now()
        WHERE arn = $1
          AND NOT deleted
          AND last_seen_scan_job_id IS DISTINCT FROM $2
          AND (last_event_at IS NULL OR last_event_at < $3)
        RETURNING arn, resource_type AS "resourceType", region, version,
                  last_seen_scan_job_id AS "lastSeenScanJobId", last_seen_at AS "lastSeenAt", last_event_at AS "lastEventAt"`,
      [arn, scan.scanJobId, scan.startedAt, scan.at],
    );
    if (!rows[0]) return null;
    await tx.query('DELETE FROM relationships WHERE from_arn = $1', [arn]);
    return rows[0];
  }

  /** Records that we heard about a resource, without changing it (e.g. it could not be fetched). */
  async noteEvent(tx: Sql, arn: string, at: Date): Promise<void> {
    await tx.query('UPDATE resources SET last_event_at = GREATEST(last_event_at, $2) WHERE arn = $1', [arn, at]);
  }

  async get(tx: Sql, arn: string): Promise<StoredResource | null> {
    const { rows } = await tx.query<StoredResource>(
      `SELECT arn, resource_id AS "resourceId", resource_type AS "resourceType", region, account_id AS "accountId",
              version, deleted, deleted_reason AS "deletedReason", tags, attributes,
              last_seen_scan_job_id AS "lastSeenScanJobId", last_seen_at AS "lastSeenAt", last_event_at AS "lastEventAt"
       FROM resources WHERE arn = $1`,
      [arn],
    );
    return rows[0] ?? null;
  }

  /**
   * A write that changed nothing still proves something: a scan that returned
   * the resource saw it alive (reconciliation must not delete it), and an event
   * about it means we heard about it after any scan that started earlier.
   */
  private async touch(tx: Sql, arn: string, source: WriteSource, decision: UpsertDecision | DeleteDecision) {
    if (source.kind === 'event') {
      await tx.query('UPDATE resources SET last_event_at = GREATEST(last_event_at, $2) WHERE arn = $1', [arn, source.at]);
    } else if (decision === 'same' || decision === 'stale') {
      await tx.query(
        'UPDATE resources SET last_seen_scan_job_id = $2, last_seen_at = $3 WHERE arn = $1 AND NOT deleted',
        [arn, source.scanJobId, source.at],
      );
    }
  }
}

export interface AbsentResult {
  arn: string;
  resourceType: string;
  region: string;
  version: number;
  lastSeenScanJobId: number | null;
  lastSeenAt: Date | null;
  lastEventAt: Date | null;
}

export interface StoredResource {
  arn: string;
  resourceId: string | null;
  resourceType: string;
  region: string;
  accountId: string;
  version: number;
  deleted: boolean;
  deletedReason: DeletionReason | null;
  tags: Record<string, string>;
  attributes: Record<string, unknown>;
  lastSeenScanJobId: number | null;
  lastSeenAt: Date | null;
  lastEventAt: Date | null;
}

async function lockArn(tx: Sql, arn: string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [arn]);
}

/** Start of the latest complete scan that read this resource's (type, region) slice. */
async function lastCompleteScanOfSlice(tx: Sql, resource: Resource): Promise<Date | null> {
  const region = resourceType(resource.type)?.scope === 'global' ? 'global' : resource.region;
  const { rows } = await tx.query<{ at: Date | null }>(
    `SELECT max(s.started_at) AS at FROM scan_jobs s JOIN scan_job_parts p ON p.scan_job_id = s.id
      WHERE s.status = 'complete' AND p.status = 'succeeded' AND p.resource_type = $1 AND p.region = $2`,
    [resource.type, region],
  );
  return rows[0]?.at ?? null;
}

async function readState(tx: Sql, arn: string): Promise<StoredState | null> {
  const { rows } = await tx.query<{ version: number; deleted: boolean; deleted_reason: DeletionReason | null; absent_as_of: Date | null }>(
    'SELECT version, deleted, deleted_reason, absent_as_of FROM resources WHERE arn = $1',
    [arn],
  );
  const r = rows[0];
  return r ? { version: r.version, deleted: r.deleted, deletedReason: r.deleted_reason, absentAsOf: r.absent_as_of } : null;
}

async function replaceRelationships(tx: Sql, resource: Resource) {
  await tx.query('DELETE FROM relationships WHERE from_arn = $1', [resource.arn]);
  const edges = resourceType(resource.type)?.relationships(resource.attributes) ?? [];
  if (edges.length === 0) return;
  await tx.query(
    `INSERT INTO relationships (from_arn, kind, target_ref)
     SELECT $1, kind, target FROM unnest($2::text[], $3::text[]) AS e(kind, target)
     ON CONFLICT DO NOTHING`,
    [resource.arn, edges.map((e) => e.kind), edges.map((e) => e.target)],
  );
}

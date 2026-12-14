import { Injectable } from '@nestjs/common';
import { Sql } from '../../db/db.service';
import { AbsentResult, ResourceStore } from '../inventory-store/resource-store';
import { RESOURCE_TYPES } from '../resource-types/registry';

export interface Deletion extends AbsentResult {
  reason: string;
}

/**
 * Infers deletions from a complete scan, per the brief:
 *
 *   A resource is gone if the scan read every slice successfully, did not
 *   return it, and we have not heard about it (any event) since the scan started.
 *
 * Only resources in the slices the scan covered are candidates: a type the
 * scan did not read (not offered by the account, or not supported by us) is
 * never deleted by absence. Global types are matched on type alone, because a
 * global resource still reports its own region (an S3 bucket in eu-west-1).
 *
 * Partial scans never reach this code: the caller checks first.
 *
 * Known limitation, kept on purpose because the brief states this rule: one
 * unreadable slice blocks deletions in every slice. A per-slice rule would be
 * equally safe (resources never move between slices) and would not miss
 * deletions while another slice is unreadable. See docs/decisions.md.
 */
@Injectable()
export class Reconciler {
  constructor(private readonly store: ResourceStore) {}

  async deleteAbsent(tx: Sql, scan: { scanJobId: number; startedAt: Date }): Promise<Deletion[]> {
    const globalTypes = [...RESOURCE_TYPES.values()].filter((d) => d.scope === 'global').map((d) => d.type);
    const { rows: candidates } = await tx.query<{ arn: string }>(
      `SELECT r.arn
         FROM resources r
        WHERE NOT r.deleted
          AND r.last_seen_scan_job_id IS DISTINCT FROM $1
          AND (r.last_event_at IS NULL OR r.last_event_at < $2)
          AND EXISTS (
                SELECT 1 FROM scan_job_parts p
                 WHERE p.scan_job_id = $1 AND p.status = 'succeeded' AND p.resource_type = r.resource_type
                   AND (p.region = r.region OR (p.region = 'global' AND r.resource_type = ANY($3))))
        ORDER BY r.arn`,
      [scan.scanJobId, scan.startedAt, globalTypes],
    );

    const at = new Date();
    const deletions: Deletion[] = [];
    for (const { arn } of candidates) {
      const deleted = await this.store.markAbsent(tx, arn, { ...scan, at });
      if (deleted) {
        deletions.push({
          ...deleted,
          reason: `not returned by complete scan ${scan.scanJobId}, and no event about it since the scan started`,
        });
      }
    }
    return deletions;
  }
}

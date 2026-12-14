import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '../../common/logger';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DbService, Sql } from '../../db/db.service';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';
import { INVENTORY_CLIENT, InventoryClient } from '../inventory-client/inventory-client';
import { AccessDeniedError, InventoryError } from '../inventory-client/inventory.errors';
import { Catalog, ScanSlice } from '../inventory-client/inventory.types';
import { listSlice } from '../inventory-client/list-slice';
import { ResourceStore } from '../inventory-store/resource-store';
import { RESOURCE_TYPES } from '../resource-types/registry';
import { Deletion, Reconciler } from './reconciler';
import { planScan, sliceLabel } from './scan-planner';

const log = createLogger('scan');

/** Queue payloads. Regions are stored as 'global' for global types. */
export interface ScanStartJob {
  trigger: 'startup' | 'schedule' | 'manual';
}
export interface ScanPartJob {
  scanJobId: number;
  type: string;
  region: string;
}
export interface ScanFinalizeJob {
  scanJobId: number;
}

export type PartStatus = 'succeeded' | 'denied' | 'failed';

export interface ScanSummary {
  scanJobId: number;
  status: 'complete' | 'partial';
  startedAt: Date;
  partsOk: number;
  unreadable: { slice: string; status: PartStatus; error: string | null }[];
  deletions: Deletion[];
}

/** Takes the lock that makes "is a scan running? if not, start one" atomic across workers. */
const SCAN_START_LOCK_KEY = 74_210_003;

/**
 * A full scan is a scan_jobs row plus one scan_job_parts row per (type, region).
 * Each part runs as its own queue job, so parts run in parallel, one failing
 * part does not stop the others, and a crashed worker's part is retried.
 * The last part to finish enqueues the finalize job.
 */
@Injectable()
export class ScanService {
  constructor(
    private readonly db: DbService,
    @Inject(QueueService) private readonly queue: Pick<QueueService, 'send'>,
    @Inject(INVENTORY_CLIENT) private readonly client: InventoryClient,
    private readonly store: ResourceStore,
    private readonly reconciler: Reconciler,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'INVENTORY_REGIONS' | 'SCAN_TIMEOUT_MINUTES'>,
  ) {}

  /** Starts a full scan unless one is already running. Returns its id, or null. */
  async start(job: ScanStartJob): Promise<number | null> {
    await this.abandonStaleScans();

    let catalog: Catalog | null = null;
    try {
      catalog = await this.client.catalog();
    } catch (err) {
      log.warn({ err: describe(err) }, 'catalog unavailable, scanning every supported type in the configured regions');
    }
    const plan = planScan(RESOURCE_TYPES, catalog, this.config.INVENTORY_REGIONS);

    const scanJobId = await this.db.tx(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [SCAN_START_LOCK_KEY]);
      const running = await tx.query<{ id: number }>("SELECT id FROM scan_jobs WHERE status = 'running' LIMIT 1");
      if (running.rows[0]) {
        log.info({ runningScanJobId: running.rows[0].id, trigger: job.trigger }, 'scan already running, not starting another');
        return null;
      }
      const { rows } = await tx.query<{ id: number }>(
        `INSERT INTO scan_jobs (trigger, parts_total, slice_source, unsupported_types)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [job.trigger, plan.slices.length, plan.source, plan.unsupportedTypes],
      );
      const id = rows[0].id;
      await tx.query(
        `INSERT INTO scan_job_parts (scan_job_id, resource_type, region)
         SELECT $1, t, r FROM unnest($2::text[], $3::text[]) AS p(t, r)`,
        [id, plan.slices.map((s) => s.type), plan.slices.map((s) => s.region ?? 'global')],
      );
      for (const s of plan.slices) {
        await this.queue.send<ScanPartJob>(Q.scanPart, { scanJobId: id, type: s.type, region: s.region ?? 'global' }, { tx });
      }
      return id;
    });

    if (scanJobId !== null) {
      if (plan.unsupportedTypes.length) {
        log.warn({ scanJobId, unsupportedTypes: plan.unsupportedTypes }, 'account offers resource types we do not support yet: not scanned');
      }
      log.info({ scanJobId, trigger: job.trigger, parts: plan.slices.length, sliceSource: plan.source }, 'scan started');
    }
    return scanJobId;
  }

  /** Reads one (type, region) slice, page by page, into the account model. */
  async runPart(job: ScanPartJob): Promise<void> {
    const { scanJobId, type, region } = job;
    const slice: ScanSlice = { type, region: region === 'global' ? null : region };
    const label = sliceLabel(slice);

    const claimed = await this.db.query(
      `UPDATE scan_job_parts p SET status = 'running', attempts = attempts + 1, started_at = now()
       FROM scan_jobs s
       WHERE p.scan_job_id = $1 AND p.resource_type = $2 AND p.region = $3
         AND s.id = p.scan_job_id AND s.status = 'running' AND p.status IN ('pending', 'running')
       RETURNING p.attempts`,
      [scanJobId, type, region],
    );
    if (!claimed.rowCount) {
      log.debug({ scanJobId, slice: label }, 'scan part already finished or its scan was closed, skipping');
      return;
    }

    const totals = { pages: 0, resources: 0, created: 0, updated: 0 };
    let status: PartStatus = 'succeeded';
    let error: string | null = null;
    try {
      const pages = listSlice(this.client, slice, {
        onRestart: (n, err) => log.warn({ scanJobId, slice: label, restart: n, err: err.message }, 'cursor rejected, listing the slice again from the start'),
      });
      for await (const page of pages) {
        const at = new Date();
        await this.db.tx(async (tx) => {
          let created = 0;
          let updated = 0;
          for (const resource of page.resources) {
            const { decision } = await this.store.upsert(tx, resource, { kind: 'scan', scanJobId, at });
            if (decision === 'create') created++;
            else if (decision === 'update') updated++;
          }
          await tx.query(
            `UPDATE scan_job_parts SET pages = pages + 1, resource_count = resource_count + $4,
                    created_count = created_count + $5, updated_count = updated_count + $6
             WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3`,
            [scanJobId, type, region, page.resources.length, created, updated],
          );
          totals.created += created;
          totals.updated += updated;
        });
        totals.pages++;
        totals.resources += page.resources.length;
      }
    } catch (err) {
      // The client has already retried everything retryable; record and move on.
      if (err instanceof AccessDeniedError) {
        status = 'denied';
        error = `AccessDenied: ${err.message}`;
      } else if (err instanceof InventoryError) {
        status = 'failed';
        error = `${err.name}: ${err.message}`;
      } else {
        throw err; // database or bug: let the queue retry the part
      }
    }

    await this.finishPart(job, status, error);
    const fields = { scanJobId, slice: label, ...totals };
    if (status === 'succeeded') log.info(fields, 'scan part succeeded');
    else if (status === 'denied') log.warn({ ...fields, error }, 'scan part unreadable (access denied), skipped');
    else log.error({ ...fields, error }, 'scan part failed after retries');
  }

  /**
   * Closes a scan once all its parts are done. Complete = every part succeeded.
   * Only a complete scan infers deletions, and it does so in the same
   * transaction that marks it complete: either both happen or neither does.
   * Logging happens after the commit, so the logs never claim a rolled-back deletion.
   */
  async finalize(job: ScanFinalizeJob): Promise<ScanSummary | null> {
    const summary = await this.db.tx(async (tx) => {
      const { rows } = await tx.query<{ status: string; started_at: Date }>(
        'SELECT status, started_at FROM scan_jobs WHERE id = $1 FOR UPDATE',
        [job.scanJobId],
      );
      if (rows[0]?.status !== 'running') return null;
      const parts = await tx.query<{ resource_type: string; region: string; status: PartStatus | 'pending' | 'running'; error: string | null }>(
        'SELECT resource_type, region, status, error FROM scan_job_parts WHERE scan_job_id = $1',
        [job.scanJobId],
      );
      if (parts.rows.some((p) => p.status === 'pending' || p.status === 'running')) return null;

      const ok = parts.rows.filter((p) => p.status === 'succeeded').length;
      const unreadable = parts.rows
        .filter((p) => p.status !== 'succeeded')
        .map((p) => ({ slice: `${p.resource_type}/${p.region}`, status: p.status as PartStatus, error: p.error }));
      const status = unreadable.length === 0 ? 'complete' : 'partial';
      const startedAt = rows[0].started_at;

      const deletions = status === 'complete' ? await this.reconciler.deleteAbsent(tx, { scanJobId: job.scanJobId, startedAt }) : [];

      await tx.query(
        `UPDATE scan_jobs SET status = $2, finished_at = now(), parts_ok = $3, parts_failed = $4, deleted_count = $5 WHERE id = $1`,
        [job.scanJobId, status, ok, unreadable.length, deletions.length],
      );
      // Partial scans still updated resources: re-evaluate findings either way.
      await this.queue.send(Q.findingsEvaluate, { trigger: `scan ${job.scanJobId} ${status}` }, { tx });
      return { scanJobId: job.scanJobId, status, startedAt, partsOk: ok, unreadable, deletions } satisfies ScanSummary;
    });
    if (!summary) return null;

    for (const d of summary.deletions) {
      log.info(
        { scanJobId: summary.scanJobId, arn: d.arn, resourceType: d.resourceType, region: d.region, version: d.version,
          lastSeenScanJobId: d.lastSeenScanJobId, lastSeenAt: d.lastSeenAt, lastEventAt: d.lastEventAt, reason: d.reason },
        'resource deleted (absent from complete scan)',
      );
    }
    if (summary.status === 'partial') {
      log.info({ scanJobId: summary.scanJobId, unreadable: summary.unreadable.map((u) => u.slice) }, 'scan partial: no deletions inferred from it');
    }
    log.info(
      { scanJobId: summary.scanJobId, status: summary.status, durationMs: Date.now() - summary.startedAt.getTime(),
        partsOk: summary.partsOk, partsUnreadable: summary.unreadable.length, unreadable: summary.unreadable, deleted: summary.deletions.length },
      'scan finished',
    );
    return summary;
  }

  /**
   * Records a part's outcome. The scan row is locked first, so when two parts
   * finish at the same moment exactly one of them sees "no parts left" and
   * enqueues the finalize job.
   */
  private async finishPart(job: ScanPartJob, status: PartStatus, error: string | null) {
    await this.db.tx(async (tx) => {
      await tx.query('SELECT 1 FROM scan_jobs WHERE id = $1 FOR UPDATE', [job.scanJobId]);
      await tx.query(
        `UPDATE scan_job_parts SET status = $4, error = $5, finished_at = now()
         WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3`,
        [job.scanJobId, job.type, job.region, status, error],
      );
      if (await remainingParts(tx, job.scanJobId)) return;
      await this.queue.send<ScanFinalizeJob>(Q.scanFinalize, { scanJobId: job.scanJobId }, { tx, singletonKey: `scan-${job.scanJobId}` });
    });
  }

  /** A worker that died mid-scan leaves it 'running'; close such scans so a new one can start. */
  private async abandonStaleScans() {
    const { rows } = await this.db.query<{ id: number }>(
      `UPDATE scan_jobs SET status = 'failed', finished_at = now(),
              error = $2
       WHERE status = 'running' AND started_at < now() - make_interval(mins => $1::int)
       RETURNING id`,
      [this.config.SCAN_TIMEOUT_MINUTES, `abandoned: still running after ${this.config.SCAN_TIMEOUT_MINUTES} minutes`],
    );
    for (const { id } of rows) {
      await this.db.query(
        `UPDATE scan_job_parts SET status = 'failed', error = 'scan abandoned', finished_at = now()
         WHERE scan_job_id = $1 AND status IN ('pending', 'running')`,
        [id],
      );
      log.warn({ scanJobId: id, timeoutMinutes: this.config.SCAN_TIMEOUT_MINUTES }, 'scan abandoned (timed out), marked failed');
    }
  }
}

async function remainingParts(tx: Sql, scanJobId: number): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM scan_job_parts WHERE scan_job_id = $1 AND status IN ('pending', 'running')",
    [scanJobId],
  );
  return rows[0].n;
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

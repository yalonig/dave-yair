import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '../../common/logger';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DbService, Sql } from '../../db/db.service';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';
import { INVENTORY_CLIENT, InventoryClient } from '../inventory-client/inventory-client';
import { AccessDeniedError, InventoryError, InventoryRequestError } from '../inventory-client/inventory.errors';
import { ScanSlice } from '../inventory-client/inventory.types';
import { listSlice } from '../inventory-client/list-slice';
import { requestAfterCommit } from '../findings/request-evaluation';
import { ResourceStore } from '../inventory-store/resource-store';
import { RESOURCE_TYPES, resourceType } from '../resource-types/registry';
import { Deletion, Reconciler } from './reconciler';
import { planScan, sliceLabel } from './scan-planner';

const log = createLogger('scan');

/** Queue payloads. Regions are stored as 'global' for global types. */
export interface ScanStartJob {
  /** recovery: started right after a scan left by a dead worker was closed. */
  trigger: 'startup' | 'schedule' | 'manual' | 'recovery';
}
export interface ScanPartJob {
  scanJobId: number;
  type: string;
  region: string;
}
export interface ScanFinalizeJob {
  scanJobId: number;
}

/** not-offered: an optional type the account does not have (the API rejected it). Not a failure. */
export type PartStatus = 'succeeded' | 'denied' | 'failed' | 'not-offered';

export interface ScanSummary {
  scanJobId: number;
  status: 'complete' | 'partial';
  startedAt: Date;
  partsOk: number;
  unreadable: { slice: string; status: PartStatus; error: string | null }[];
  /** Optional types this account does not offer: skipped, not a failure. */
  notOffered: string[];
  deletions: Deletion[];
}

/** Takes the lock that makes "is a scan running? if not, start one" atomic across workers. */
const SCAN_START_LOCK_KEY = 74_210_003;

/**
 * A full scan is a scan_jobs row plus one scan_job_parts row per (type, region).
 * Each part runs as its own queue job, so parts run in parallel, one failing
 * part does not stop the others, and a dead worker's part is reclaimed
 * (heartbeats, see reclaimDeadParts).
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
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'INVENTORY_REGIONS' | 'SCAN_TIMEOUT_MINUTES' | 'SCAN_PART_STALE_SECONDS'>,
  ) {}

  /** Starts a full scan unless one is already running. Returns its id, or null. */
  async start(job: ScanStartJob): Promise<number | null> {
    await this.reclaimDeadParts();
    await this.abandonStaleScans();

    const slices = planScan(RESOURCE_TYPES, this.config.INVENTORY_REGIONS);

    const scanJobId = await this.db.tx(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [SCAN_START_LOCK_KEY]);
      const running = await tx.query<{ id: number }>("SELECT id FROM scan_jobs WHERE status = 'running' LIMIT 1");
      if (running.rows[0]) {
        log.info({ runningScanJobId: running.rows[0].id, trigger: job.trigger }, 'scan already running, not starting another');
        return null;
      }
      const { rows } = await tx.query<{ id: number }>(
        'INSERT INTO scan_jobs (trigger, parts_total) VALUES ($1, $2) RETURNING id',
        [job.trigger, slices.length],
      );
      const id = rows[0].id;
      await tx.query(
        `INSERT INTO scan_job_parts (scan_job_id, resource_type, region)
         SELECT $1, t, r FROM unnest($2::text[], $3::text[]) AS p(t, r)`,
        [id, slices.map((s) => s.type), slices.map((s) => s.region ?? 'global')],
      );
      for (const s of slices) {
        await this.queue.send<ScanPartJob>(Q.scanPart, { scanJobId: id, type: s.type, region: s.region ?? 'global' }, { tx });
      }
      return id;
    });

    if (scanJobId !== null) log.info({ scanJobId, trigger: job.trigger, parts: slices.length }, 'scan started');
    return scanJobId;
  }

  /** Reads one (type, region) slice, page by page, into the account model. */
  async runPart(job: ScanPartJob): Promise<void> {
    const { scanJobId, type, region } = job;
    const slice: ScanSlice = { type, region: region === 'global' ? null : region };
    const label = sliceLabel(slice);

    const claimed = await this.db.query(
      `UPDATE scan_job_parts p SET status = 'running', attempts = attempts + 1, started_at = now(), heartbeat_at = now()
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
    // Proof of life while the part runs, including while it waits out a 429 or a
    // retry: a part whose heartbeat stops is reclaimed (see reclaimDeadParts).
    const heartbeat = setInterval(() => void this.beat(job), heartbeatMs(this.config.SCAN_PART_STALE_SECONDS));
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
      } else if (err instanceof InventoryRequestError && err.status === 400 && totals.pages === 0 && resourceType(type)?.optional) {
        // The API rejected the type itself: this account does not offer it.
        status = 'not-offered';
        error = `${err.code ?? 'rejected'}: ${err.message}`;
      } else if (err instanceof InventoryError) {
        status = 'failed';
        error = `${err.name}: ${err.message}`;
      } else {
        throw err; // database or bug: let the queue retry the part
      }
    } finally {
      clearInterval(heartbeat);
    }

    if (!(await this.finishPart(job, status, error))) {
      log.warn({ scanJobId, slice: label }, 'scan part finished after it was reclaimed as dead; its result is not counted');
      return;
    }
    const fields = { scanJobId, slice: label, ...totals };
    if (status === 'succeeded') log.info(fields, 'scan part succeeded');
    else if (status === 'not-offered') log.info(fields, 'scan part skipped: the account does not offer this resource type');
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
      const notOffered = parts.rows.filter((p) => p.status === 'not-offered').map((p) => `${p.resource_type}/${p.region}`);
      // Complete = every slice the account has was read. A type it does not offer is not a gap.
      const unreadable = parts.rows
        .filter((p) => p.status === 'denied' || p.status === 'failed')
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
      return { scanJobId: job.scanJobId, status, startedAt, partsOk: ok, unreadable, notOffered, deletions } satisfies ScanSummary;
    });
    if (!summary) return null;
    await requestAfterCommit(this.queue, `scan ${summary.scanJobId} ${summary.status}`); // see requestAfterCommit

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
        partsOk: summary.partsOk, partsUnreadable: summary.unreadable.length, unreadable: summary.unreadable,
        ...(summary.notOffered.length ? { notOffered: summary.notOffered } : {}), deleted: summary.deletions.length },
      'scan finished',
    );
    return summary;
  }

  /**
   * Records a part's outcome. The scan row is locked first, so when two parts
   * finish at the same moment exactly one of them sees "no parts left" and
   * enqueues the finalize job.
   */
  private async finishPart(job: ScanPartJob, status: PartStatus, error: string | null): Promise<boolean> {
    return this.db.tx(async (tx) => {
      await tx.query('SELECT 1 FROM scan_jobs WHERE id = $1 FOR UPDATE', [job.scanJobId]);
      // Only a part still marked running: one reclaimed as dead meanwhile stays failed.
      const updated = await tx.query(
        `UPDATE scan_job_parts SET status = $4, error = $5, finished_at = now()
         WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3 AND status = 'running'`,
        [job.scanJobId, job.type, job.region, status, error],
      );
      if (!updated.rowCount) return false;
      if (await remainingParts(tx, job.scanJobId)) return true;
      await this.queue.send<ScanFinalizeJob>(Q.scanFinalize, { scanJobId: job.scanJobId }, { tx, singletonKey: `scan-${job.scanJobId}` });
      return true;
    });
  }

  private async beat(job: ScanPartJob) {
    try {
      await this.db.query(
        `UPDATE scan_job_parts SET heartbeat_at = now()
         WHERE scan_job_id = $1 AND resource_type = $2 AND region = $3 AND status = 'running'`,
        [job.scanJobId, job.type, job.region],
      );
    } catch (err) {
      log.warn({ scanJobId: job.scanJobId, err: describe(err) }, 'scan part heartbeat failed; will retry');
    }
  }

  /**
   * A worker that dies mid-part (crash, OOM, kill) leaves the part 'running'
   * with nobody working on it, and the scan 'running' so no new scan may start.
   * pg-boss cannot tell a dead worker from a slow one until the job expires, so
   * liveness is judged by the part's heartbeat instead: a part silent for
   * SCAN_PART_STALE_SECONDS is marked failed. If that was the last part, the
   * scan is closed now, as partial (so it deletes nothing), and the next scan
   * can start. Called before every scan start and on each worker tick.
   * A late finish from a worker that was only stalled is then ignored (finishPart).
   * Returns how many parts were reclaimed and how many scans that closed.
   */
  async reclaimDeadParts(): Promise<{ parts: number; scansClosed: number }> {
    const stale = this.config.SCAN_PART_STALE_SECONDS;
    const { rows } = await this.db.query<{ scan_job_id: number; resource_type: string; region: string }>(
      `UPDATE scan_job_parts p SET status = 'failed', error = $2, finished_at = now()
         FROM scan_jobs s
        WHERE s.id = p.scan_job_id AND s.status = 'running' AND p.status = 'running'
          AND coalesce(p.heartbeat_at, p.started_at) < now() - make_interval(secs => $1::int)
        RETURNING p.scan_job_id, p.resource_type, p.region`,
      [stale, `worker stopped: no heartbeat for ${stale} s`],
    );
    for (const r of rows) {
      log.warn({ scanJobId: r.scan_job_id, slice: `${r.resource_type}/${r.region}`, staleSeconds: stale },
        'scan part reclaimed: its worker stopped responding; marked failed, so the scan will be partial');
    }
    let scansClosed = 0;
    for (const scanJobId of new Set(rows.map((r) => r.scan_job_id))) {
      const left = await this.db.tx((tx) => remainingParts(tx, scanJobId));
      // finalize is idempotent: a finalize job may also be on its way.
      if (left === 0 && (await this.finalize({ scanJobId }))) scansClosed++;
    }
    return { parts: rows.length, scansClosed };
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

/** Six beats per stale window: a dead part is noticed, a slow one never mistaken for dead. */
function heartbeatMs(staleSeconds: number): number {
  return Math.max(1000, Math.floor((staleSeconds * 1000) / 6));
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

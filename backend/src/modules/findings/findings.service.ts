import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '../../common/logger';
import { DbService, Sql } from '../../db/db.service';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';
import { AccountModel, ModelResource, loadAccountModel } from './account-model';
import { Detector } from './detector';
import { DETECTORS } from './detectors';

const log = createLogger('findings');

/** Serialises evaluations across worker processes. */
const FINDINGS_LOCK_KEY = 74_210_004;

export interface FindingEvent {
  type: 'finding.opened' | 'finding.resolved';
  findingId: number;
  kind: string;
  title: string;
  severity: string;
  resourceArn: string;
  resourceType: string | null;
  region: string | null;
  details: Record<string, unknown>;
  /** finding.resolved only: why. */
  resolution?: string;
  /**
   * What triggered the evaluation that produced this event ("scan 12 complete",
   * "event evt_..."): the correlation id that links a finding back through the
   * logs to the scan or webhook that changed the model. When several changes
   * were collapsed into one evaluation, it names the first of them.
   */
  cause: string;
  at: string;
}

export interface EvaluationSummary {
  opened: FindingEvent[];
  resolved: FindingEvent[];
  open: number;
  frozen: number;
}

interface OpenFinding {
  id: number;
  kind: string;
  resource_arn: string;
  details: Record<string, unknown>;
}

/**
 * Runs every detector against the current model and moves findings to match:
 *
 *   detected now, not open      -> open it,    publish finding.opened
 *   open, not detected now      -> resolve it, publish finding.resolved
 *   anything else               -> nothing published (details refreshed quietly)
 *
 * Except "frozen" resources, whose findings stay exactly as they are:
 *   - resources in a slice the latest scan could not read, whose copy is older
 *     than the loss of access (a newer copy from an event is judged normally)
 *   - resources a detector reports as undetermined (data it needs is missing)
 * so that missing data never opens or resolves anything.
 *
 * The whole evaluation is one transaction (repeatable read, so every detector
 * sees one snapshot): the finding rows and their queued events commit
 * together, so each problem is opened once and resolved once even if the
 * worker crashes mid-way or two evaluations are requested at the same time.
 */
@Injectable()
export class FindingsService {
  constructor(
    private readonly db: DbService,
    @Inject(QueueService) private readonly queue: Pick<QueueService, 'send'>,
  ) {}

  /** The registered detectors; tests may replace them. */
  detectors: Detector[] = DETECTORS;

  async evaluate(trigger: string): Promise<EvaluationSummary | null> {
    const started = Date.now();
    const summary = await this.inLockedSnapshot(async (tx) => {
      // Until one scan has finished the model is half-loaded (e.g. an instance
      // read before its route tables): judging it would open findings that the
      // rest of the scan disproves.
      const scanned = await tx.query("SELECT 1 FROM scan_jobs WHERE status IN ('complete', 'partial') LIMIT 1");
      if (!scanned.rowCount) return null;

      const model = await loadAccountModel(tx);
      return this.reconcile(tx, model, trigger);
    });

    if (!summary) {
      log.info({ trigger }, 'findings evaluation skipped: no scan has finished yet');
      return null;
    }
    for (const e of summary.opened) log.info(logFields(e), `finding opened: ${e.title}`);
    for (const e of summary.resolved) log.info(logFields(e), `finding resolved: ${e.title}`);
    log.info(
      { trigger, opened: summary.opened.length, resolved: summary.resolved.length, open: summary.open, frozen: summary.frozen, durationMs: Date.now() - started },
      'findings evaluated',
    );
    return summary;
  }

  /**
   * One evaluation at a time, each on a fresh snapshot. The lock is taken
   * BEFORE the repeatable-read transaction begins: taken inside it, the
   * snapshot would date from before the lock wait, i.e. before the previous
   * evaluation committed, and its writes would conflict.
   */
  private async inLockedSnapshot<T>(fn: (tx: Sql) => Promise<T>): Promise<T> {
    const client = await this.db.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [FINDINGS_LOCK_KEY]);
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        try {
          const result = await fn(client);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [FINDINGS_LOCK_KEY]).catch(() => undefined);
      }
    } finally {
      client.release();
    }
  }

  private async reconcile(tx: Sql, model: AccountModel, cause: string): Promise<EvaluationSummary> {
    const kinds = new Map(this.detectors.map((d) => [d.kind, d]));
    const detected = new Map<string, { detector: Detector; details: Record<string, unknown> }>();
    const frozen = new Set<string>();

    for (const detector of this.detectors) {
      const result = detector.detect(model);
      for (const arn of result.undetermined) frozen.add(key(detector.kind, arn));
      for (const p of result.problems) {
        const r = model.find(p.arn);
        if (r && model.isStale(r)) frozen.add(key(detector.kind, p.arn));
        detected.set(key(detector.kind, p.arn), { detector, details: p.details });
      }
    }

    const { rows: open } = await tx.query<OpenFinding>("SELECT id, kind, resource_arn, details FROM findings WHERE status = 'open'");
    // An open finding on a resource we can no longer read, whose copy predates the
    // loss of access, stays as it is: we cannot see whether it really changed.
    // (A copy delivered by an event after that is judged normally.)
    for (const f of open) {
      const r = model.find(f.resource_arn);
      if (r && model.isStale(r)) frozen.add(key(f.kind, f.resource_arn));
    }
    const openByKey = new Map(open.map((f) => [key(f.kind, f.resource_arn), f]));
    const now = new Date();
    const opened: FindingEvent[] = [];
    const resolved: FindingEvent[] = [];

    // Open what is newly detected.
    for (const [k, d] of detected) {
      if (openByKey.has(k) || frozen.has(k)) continue;
      const [, arn] = splitKey(k);
      const r = model.find(arn);
      const { rows } = await tx.query<{ id: number }>(
        `INSERT INTO findings (kind, resource_arn, status, title, severity, resource_type, region, details, opened_at, updated_at)
         VALUES ($1, $2, 'open', $3, $4, $5, $6, $7, $8, $8) RETURNING id`,
        [d.detector.kind, arn, d.detector.title, d.detector.severity, r?.type ?? null, r?.region ?? null, JSON.stringify(d.details), now],
      );
      opened.push(event('finding.opened', rows[0].id, d.detector, arn, r, d.details, now, cause));
    }

    // Resolve what is open but no longer detected; refresh details of the rest.
    for (const [k, f] of openByKey) {
      if (frozen.has(k)) continue;
      const still = detected.get(k);
      if (still) {
        if (!sameJson(still.details, f.details)) {
          await tx.query('UPDATE findings SET details = $2, updated_at = $3 WHERE id = $1', [f.id, JSON.stringify(still.details), now]);
          log.debug({ findingId: f.id, kind: f.kind, resourceArn: f.resource_arn }, 'finding details changed (still open)');
        }
        continue;
      }
      const detector = kinds.get(f.kind);
      if (!detector) continue; // a kind that is no longer registered: leave it alone
      // Not live = deleted (a partial scan never deletes, so an unreadable resource is still live and frozen above).
      const r = model.find(f.resource_arn);
      const resolution = r ? 'configuration no longer has the problem' : 'resource no longer exists';
      await tx.query(
        `UPDATE findings SET status = 'resolved', resolved_at = $2, resolution = $3, updated_at = $2 WHERE id = $1`,
        [f.id, now, resolution],
      );
      resolved.push({ ...event('finding.resolved', f.id, detector, f.resource_arn, r, f.details, now, cause), resolution });
    }

    for (const e of [...opened, ...resolved]) {
      await this.queue.send<FindingEvent>(Q.findingEvents, e, { tx });
    }
    const openCount = open.length + opened.length - resolved.length;
    return { opened, resolved, open: openCount, frozen: frozen.size };
  }
}

/**
 * Deep equality for JSON values, ignoring key order. Postgres stores jsonb with
 * its keys reordered, so comparing JSON.stringify output would report a change
 * on every evaluation and rewrite every open finding each time.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function key(kind: string, arn: string) {
  return `${kind}\u0000${arn}`;
}
function splitKey(k: string): [string, string] {
  const i = k.indexOf('\u0000');
  return [k.slice(0, i), k.slice(i + 1)];
}

function event(
  type: FindingEvent['type'],
  findingId: number,
  d: Detector,
  arn: string,
  r: ModelResource | undefined,
  details: Record<string, unknown>,
  at: Date,
  cause: string,
): FindingEvent {
  return { type, findingId, kind: d.kind, title: d.title, severity: d.severity, resourceArn: arn, resourceType: r?.type ?? null, region: r?.region ?? null, details, cause, at: at.toISOString() };
}

function logFields(e: FindingEvent) {
  return { findingId: e.findingId, kind: e.kind, severity: e.severity, resourceArn: e.resourceArn, resourceType: e.resourceType, region: e.region, details: e.details, resolution: e.resolution, cause: e.cause };
}

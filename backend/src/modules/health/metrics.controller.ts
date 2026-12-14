import { Controller, Get, Header } from '@nestjs/common';
import { DbService } from '../../db/db.service';

type Sample = { labels?: Record<string, string>; value: number };
interface Metric {
  name: string;
  help: string;
  type: 'gauge' | 'counter';
  samples: Sample[];
}

/**
 * GET /metrics, Prometheus text format. Every value is read from Postgres at
 * scrape time, so one endpoint on the api reports what all three processes
 * did (scans, events, findings, queue depth, dead letters) with no shared
 * in-process state. In-process client counters (429s, retries) are logged,
 * not exported; adding prom-client to the worker is the next step.
 */
@Controller()
export class MetricsController {
  constructor(private readonly db: DbService) {}

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4')
  async metrics(): Promise<string> {
    const q = async <T = any>(sql: string) => (await this.db.query<T & object>(sql)).rows as T[];
    const metrics: Metric[] = [
      {
        name: 'inventory_resources',
        help: 'Live resources in the account model, by type.',
        type: 'gauge',
        samples: (await q<{ t: string; n: number }>("SELECT resource_type t, count(*)::int n FROM resources WHERE NOT deleted GROUP BY 1")).map((r) => ({ labels: { type: r.t }, value: r.n })),
      },
      {
        name: 'inventory_resources_deleted',
        help: 'Deleted resources kept as tombstones, by reason.',
        type: 'gauge',
        samples: (await q<{ r: string; n: number }>("SELECT coalesce(deleted_reason, 'unknown') r, count(*)::int n FROM resources WHERE deleted GROUP BY 1")).map((r) => ({ labels: { reason: r.r }, value: r.n })),
      },
      {
        name: 'scan_jobs',
        help: 'Scans by status.',
        type: 'gauge',
        samples: (await q<{ s: string; n: number }>('SELECT status s, count(*)::int n FROM scan_jobs GROUP BY 1')).map((r) => ({ labels: { status: r.s }, value: r.n })),
      },
      ...(await this.lastScan(q)),
      {
        name: 'webhook_events',
        help: 'Distinct webhook events, by what the worker did with them (pending = not processed yet).',
        type: 'gauge',
        samples: (await q<{ o: string; n: number }>("SELECT coalesce(outcome, 'pending') o, count(*)::int n FROM received_events GROUP BY 1")).map((r) => ({ labels: { outcome: r.o }, value: r.n })),
      },
      {
        name: 'webhook_duplicate_deliveries',
        help: 'Deliveries of an event id we already had.',
        type: 'gauge',
        samples: [{ value: (await q<{ n: number }>('SELECT coalesce(sum(deliveries - 1), 0)::int n FROM received_events'))[0].n }],
      },
      {
        name: 'findings_open',
        help: 'Open findings, by kind and severity.',
        type: 'gauge',
        samples: (await q<{ k: string; s: string; n: number }>("SELECT kind k, coalesce(severity, 'unknown') s, count(*)::int n FROM findings WHERE status = 'open' GROUP BY 1, 2")).map((r) => ({ labels: { kind: r.k, severity: r.s }, value: r.n })),
      },
      {
        name: 'findings_resolved',
        help: 'Resolved findings, by kind.',
        type: 'gauge',
        samples: (await q<{ k: string; n: number }>("SELECT kind k, count(*)::int n FROM findings WHERE status = 'resolved' GROUP BY 1")).map((r) => ({ labels: { kind: r.k }, value: r.n })),
      },
      {
        name: 'queue_jobs',
        help: 'Jobs not yet completed, by queue and state (backlog; failed = retries exhausted).',
        type: 'gauge',
        samples: (await q<{ q: string; s: string; n: number }>("SELECT name q, state::text s, count(*)::int n FROM pgboss.job WHERE state IN ('created', 'retry', 'active', 'failed') GROUP BY 1, 2")).map((r) => ({ labels: { queue: r.q, state: r.s }, value: r.n })),
      },
      {
        name: 'dead_letters',
        help: 'Jobs that exhausted their retries, by source queue.',
        type: 'gauge',
        samples: (await q<{ q: string; n: number }>('SELECT queue q, count(*)::int n FROM dead_letters GROUP BY 1')).map((r) => ({ labels: { queue: r.q }, value: r.n })),
      },
    ];
    return render(metrics);
  }

  private async lastScan(q: <T>(sql: string) => Promise<T[]>): Promise<Metric[]> {
    const [last] = await q<{ age: number; duration: number; complete: boolean; parts_failed: number }>(
      `SELECT extract(epoch FROM now() - finished_at)::float age, extract(epoch FROM finished_at - started_at)::float duration,
              status = 'complete' complete, parts_failed
         FROM scan_jobs WHERE finished_at IS NOT NULL AND status IN ('complete', 'partial') ORDER BY finished_at DESC LIMIT 1`,
    );
    const [complete] = await q<{ age: number }>(
      "SELECT extract(epoch FROM now() - max(finished_at))::float age FROM scan_jobs WHERE status = 'complete' HAVING max(finished_at) IS NOT NULL",
    );
    const g = (name: string, help: string, value: number | undefined): Metric => ({ name, help, type: 'gauge', samples: value === undefined ? [] : [{ value }] });
    return [
      g('scan_last_finished_age_seconds', 'Seconds since the latest scan finished (alert if it grows: scans stopped).', last?.age),
      g('scan_last_duration_seconds', 'Duration of the latest finished scan.', last?.duration),
      g('scan_last_unreadable_parts', 'Slices the latest scan could not read (denied or failed).', last?.parts_failed),
      g('scan_last_complete_age_seconds', 'Seconds since the latest COMPLETE scan (deletions are inferred only from those).', complete?.age),
    ];
  }
}

function render(metrics: Metric[]): string {
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  return (
    metrics
      .flatMap((m) => [
        `# HELP ${m.name} ${m.help}`,
        `# TYPE ${m.name} ${m.type}`,
        ...m.samples.map((s) => {
          const labels = s.labels ? `{${Object.entries(s.labels).map(([k, v]) => `${k}="${esc(v)}"`).join(',')}}` : '';
          return `${m.name}${labels} ${Number.isFinite(s.value) ? s.value : 0}`;
        }),
      ])
      .join('\n') + '\n'
  );
}

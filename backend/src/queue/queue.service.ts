import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import PgBoss from 'pg-boss';
import { createLogger } from '../common/logger';
import { APP_CONFIG, AppConfig } from '../config/config';
import { DbService, Sql } from '../db/db.service';
import { QUEUE_DEFINITIONS, QueueName } from './queues';

export const QUEUE_OPTIONS = Symbol('QUEUE_OPTIONS');
export interface QueueOptions {
  /** Run pg-boss maintenance (expiry, retention, dead-lettering) in this process (worker only). */
  maintenance: boolean;
}

export interface SendOptions {
  /** Enqueue inside an open transaction: the job exists iff the transaction commits. */
  tx?: Sql;
  singletonKey?: string;
  /** With singletonKey: at most one job per key per window of this many seconds (throttling). */
  singletonSeconds?: number;
  startAfter?: number | string | Date;
}

const log = createLogger('queue');

/**
 * Serialises queue setup across processes. Creating a pg-boss queue alters
 * shared tables; when api, worker and findings-log all do it on an empty
 * database at the same moment, Postgres can deadlock them. Same pattern as
 * the migration lock, different key.
 */
const QUEUE_SETUP_LOCK_KEY = 74_210_002;

/**
 * The lock covers our own processes, but pg-boss's maintenance loop in the
 * worker also touches the queue tables on its own schedule. Postgres resolves
 * that by aborting one side with 40P01; the documented remedy is to retry.
 */
async function retryOnDeadlock(queue: string, fn: () => Promise<void>, attempts = 5): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if ((err as { code?: string }).code !== '40P01' || i >= attempts) throw err;
      const delayMs = 100 * 2 ** i + Math.floor(Math.random() * 100);
      log.warn({ queue, attempt: i, delayMs }, 'deadlock during queue setup, retrying');
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

@Injectable()
export class QueueService implements OnModuleInit, OnModuleDestroy {
  private readonly boss: PgBoss;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(QUEUE_OPTIONS) opts: QueueOptions,
    private readonly db: DbService,
  ) {
    this.boss = new PgBoss({
      connectionString: config.DATABASE_URL,
      schema: 'pgboss',
      supervise: opts.maintenance,
      // pg-boss's cron is not used: it depends on an internal queue whose creation
      // fails silently when processes start together (see ScanWorker). Periodic
      // work is scheduled by our own timer + throttled send instead.
      schedule: false,
    });
    this.boss.on('error', (err) => log.error({ err }, 'pg-boss error'));
  }

  async onModuleInit() {
    await this.boss.start();
    const lock = await this.db.pool.connect();
    try {
      await lock.query('SELECT pg_advisory_lock($1)', [QUEUE_SETUP_LOCK_KEY]);
      for (const def of QUEUE_DEFINITIONS) {
        const options = def as PgBoss.Queue;
        await retryOnDeadlock(def.name, async () => {
          if (await this.boss.getQueue(def.name)) await this.boss.updateQueue(def.name, options);
          else await this.boss.createQueue(def.name, options);
        });
      }
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [QUEUE_SETUP_LOCK_KEY]).catch(() => undefined);
      lock.release();
    }
    log.info({ queues: QUEUE_DEFINITIONS.map((q) => q.name) }, 'queues ready');
  }

  async send<T extends object>(name: QueueName, data: T, opts: SendOptions = {}): Promise<string | null> {
    const options: PgBoss.SendOptions = {};
    if (opts.singletonKey) options.singletonKey = opts.singletonKey;
    if (opts.singletonSeconds) options.singletonSeconds = opts.singletonSeconds;
    if (opts.startAfter !== undefined) options.startAfter = opts.startAfter as any;
    if (opts.tx) {
      const tx = opts.tx;
      options.db = { executeSql: (text: string, values: unknown[]) => tx.query(text, values) as any };
    }
    return this.boss.send(name, data, options);
  }

  /**
   * Registers `concurrency` independent pollers for a queue. A handler that
   * throws fails that job, which pg-boss retries per the queue definition, then
   * dead-letters.
   *
   * Each poll takes up to `batchSize` jobs, oldest first, and handles them one
   * by one. Batches matter for throughput: a poller that finds work waits until
   * half a second has passed since its last fetch, so one job per fetch caps a
   * poller at 2 jobs a second. A failing job is failed on its own, so it never
   * takes the rest of its batch down with it: pg-boss then completes only the
   * jobs still active.
   */
  async work<T extends object>(
    name: QueueName,
    concurrency: number,
    handler: (job: PgBoss.Job<T>) => Promise<void>,
    opts: { batchSize?: number; includeMetadata?: boolean } = {},
  ) {
    const batchSize = opts.batchSize ?? 1;
    for (let i = 0; i < concurrency; i++) {
      const options = { batchSize, pollingIntervalSeconds: 0.5, includeMetadata: opts.includeMetadata ?? false } as PgBoss.WorkOptions;
      await this.boss.work<T>(name, options as any, async (jobs: PgBoss.Job<T>[]) => {
        for (const job of jobs) {
          try {
            await handler(job);
          } catch (err) {
            log.warn({ queue: name, jobId: job.id, err: err instanceof Error ? err.message : String(err) }, 'job failed; it will be retried');
            await this.boss.fail(name, job.id, err instanceof Error ? { message: err.message, stack: err.stack } : { message: String(err) });
          }
        }
      });
    }
  }

  async onModuleDestroy() {
    await this.boss.stop({ graceful: true, wait: true, timeout: 10_000 });
  }
}

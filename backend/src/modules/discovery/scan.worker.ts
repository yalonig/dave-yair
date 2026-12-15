import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createLogger } from '../../common/logger';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { QueueService } from '../../queue/queue.service';
import { Q } from '../../queue/queues';
import { ScanFinalizeJob, ScanPartJob, ScanService, ScanStartJob } from './scan.service';

const log = createLogger('scan-worker');

/** How often each worker checks whether the current rescan window has its scan yet. */
const TICK_MS = 15_000;

/**
 * Wires scans to the queue: consumes scan-start / scan-part / scan-finalize,
 * kicks off a scan when the worker starts, and requests the periodic rescan.
 *
 * Rescans: every worker ticks every 15 s and sends "the scan for this window"
 * with singletonKey + singletonSeconds = the rescan interval. pg-boss's unique
 * index lets exactly one such job exist per window, however many workers tick,
 * so a scan starts at most ~15 s after each window opens.
 *
 * Why not pg-boss's own cron: it relies on an internal queue that pg-boss
 * creates at start with errors swallowed. When api, worker and findings-log
 * start together that creation can lose a deadlock, and from then on no
 * scheduled job is ever sent, silently. Seen in testing; this has no such
 * hidden dependency.
 */
@Injectable()
export class ScanWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly scans: ScanService,
    private readonly queue: QueueService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap() {
    await this.queue.work<ScanStartJob>(Q.scanStart, 1, async (job) => {
      await this.scans.start(job.data);
    });
    // Parts run in parallel; the inventory client's limiter keeps the total request rate in check.
    await this.queue.work<ScanPartJob>(Q.scanPart, this.config.INVENTORY_CONCURRENCY, async (job) => {
      await this.scans.runPart(job.data);
    });
    await this.queue.work<ScanFinalizeJob>(Q.scanFinalize, 1, async (job) => {
      await this.scans.finalize(job.data);
    });

    // The startup scan claims the current window, so the first tick does not scan
    // again seconds later (and a restart within a window adds no extra scan).
    await this.requestScan('startup');
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    log.info({ rescanEveryMinutes: this.config.RESCAN_INTERVAL_MINUTES }, 'scans scheduled; initial scan requested');
  }

  /** Reclaims parts left by a dead worker (so a stuck scan closes), then asks for this window's scan. */
  private async tick() {
    try {
      const { scansClosed } = await this.scans.reclaimDeadParts();
      // This window's scan was likely refused while the dead scan still looked alive:
      // scan again now rather than wait for the next window. One per 30 s across workers.
      if (scansClosed) await this.queue.send<ScanStartJob>(Q.scanStart, { trigger: 'recovery' }, { singletonKey: 'recovery-scan', singletonSeconds: 30 });
    } catch (err) {
      log.error({ err }, 'could not check for dead scan parts; will try again on the next tick');
    }
    await this.requestScan('schedule');
  }

  /** Idempotent per window: only the first request in each window creates a job. */
  async requestScan(trigger: ScanStartJob['trigger'] = 'schedule'): Promise<string | null> {
    try {
      return await this.queue.send<ScanStartJob>(
        Q.scanStart,
        { trigger },
        { singletonKey: 'scheduled-rescan', singletonSeconds: this.config.RESCAN_INTERVAL_MINUTES * 60 },
      );
    } catch (err) {
      log.error({ err }, 'could not request the scheduled rescan; will try again on the next tick');
      return null;
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}

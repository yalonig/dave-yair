import 'reflect-metadata';
import { createLogger } from './common/logger';
import { loadConfig } from './config/config';
import { DbService } from './db/db.service';
import { replayDeadLetters } from './modules/dead-letters/replay';
import { QueueService } from './queue/queue.service';

/**
 * Replays dead-lettered jobs onto their queues, once the cause is fixed:
 *
 *   docker compose exec worker node dist/main-replay-dead-letters.js [--queue inventory-event] [--id 12] [--dry-run]
 *
 * A one-off command, not a long-running process.
 */
async function main() {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const id = value('--id');
  const config = loadConfig();
  const db = new DbService(config);
  const queue = new QueueService(config, { maintenance: false }, db);
  await queue.onModuleInit();
  try {
    const result = await replayDeadLetters(db, queue, { queue: value('--queue'), id: id ? Number(id) : undefined, dryRun: args.includes('--dry-run') });
    createLogger('dead-letters').info(result, 'replay finished');
  } finally {
    await queue.onModuleDestroy();
    await db.onModuleDestroy();
  }
}

main().catch((err) => {
  createLogger('dead-letters').fatal({ err: err instanceof Error ? err.message : String(err) }, 'replay failed');
  process.exit(1);
});

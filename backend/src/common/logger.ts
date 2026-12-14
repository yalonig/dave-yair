import { LoggerService } from '@nestjs/common';
import pino, { Logger } from 'pino';

/**
 * One JSON line per log entry on stdout. Every line carries `process`
 * (api / worker / findings-log) and `component`, so `docker compose logs`
 * can be filtered with grep or jq.
 */
/** 'api' | 'worker' | 'findings-log', taken from the entrypoint file (dist/main-<name>.js). */
function processName(): string {
  if (process.env.PROCESS_NAME) return process.env.PROCESS_NAME;
  const m = /main-([\w-]+)\.[jt]s$/.exec(process.argv[1] ?? '');
  return m ? m[1] : 'cli';
}

const root = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { process: processName() },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
});

export function createLogger(component: string): Logger {
  return root.child({ component });
}

/** Routes NestJS's own framework logs through pino. */
export class NestPinoLogger implements LoggerService {
  private readonly log_ = createLogger('nest');
  // Nest's own info chatter (module wiring, route mapping) goes to debug so the
  // review logs show what the system did, not how it booted.
  log(message: unknown, context?: string) {
    this.log_.debug({ context }, String(message));
  }
  error(message: unknown, trace?: string, context?: string) {
    this.log_.error({ context, trace }, String(message));
  }
  warn(message: unknown, context?: string) {
    this.log_.warn({ context }, String(message));
  }
  debug(message: unknown, context?: string) {
    this.log_.debug({ context }, String(message));
  }
  verbose(message: unknown, context?: string) {
    this.log_.trace({ context }, String(message));
  }
}

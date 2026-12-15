import { z } from 'zod';

/**
 * Typed, validated configuration. Every process reads the environment once,
 * at startup, and fails fast with a readable message if something is wrong.
 */
const schema = z.object({
  DATABASE_URL: z.string().url(),
  INVENTORY_API_URL: z.string().url().default('http://localhost:4000'),
  SIM_WEBHOOK_SECRET: z.string().min(1),
  BACKEND_PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),

  /** Regions to scan (the account's three, per the inventory API's README). */
  INVENTORY_REGIONS: z
    .string()
    .default('us-east-1,eu-west-1,ap-southeast-2')
    .transform((s) => s.split(',').map((r) => r.trim()).filter(Boolean)),
  /**
   * A running scan part whose worker has not sent a heartbeat for this long is
   * treated as dead: the part is marked failed and the scan closes as partial,
   * so a crashed worker delays the next scan by about a minute, not a timeout.
   * Workers beat every sixth of this (10 s by default), also while waiting out
   * a 429 or a retry, so a slow but live part is never mistaken for a dead one.
   */
  SCAN_PART_STALE_SECONDS: z.coerce.number().int().min(6).max(3600).default(60),
  /**
   * Backstop: a scan still running after this long is abandoned and marked
   * failed (e.g. a part job lost to the dead-letter queue never finished).
   */
  SCAN_TIMEOUT_MINUTES: z.coerce.number().int().min(1).max(240).default(15),
  /**
   * Minutes between scheduled full rescans (cron granularity is one minute).
   * Rescans are what catch changes that send no event. A full scan of this
   * account is ~40 requests and ~5 s, so every minute is cheap, and it keeps
   * the window for a silent deletion to slip past (before another slice turns
   * unreadable and makes scans partial) as small as cron allows.
   */
  RESCAN_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(59).default(1),
  /** Concurrent requests to the inventory API across one worker process. */
  INVENTORY_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  /** Client-side request budget; kept under the upstream limit so 429s are the exception. */
  INVENTORY_RPS: z.coerce.number().positive().max(1000).default(8),
  /** Page size for list calls (the API allows 1 to 100). */
  INVENTORY_PAGE_SIZE: z.coerce.number().int().min(1).max(100).default(100),
  /** Per-request timeout; a slow response is treated like a 5xx and retried. */
  INVENTORY_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),
  /** Attempts for one request on 5xx / network errors / timeouts (429s have their own budget). */
  INVENTORY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),
  /** Max age of a webhook timestamp before it is rejected as a replay. */
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

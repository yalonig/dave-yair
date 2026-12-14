import { ZodType } from 'zod';
import { createLogger } from '../../common/logger';
import { InventoryClient } from './inventory-client';
import {
  AccessDeniedError,
  InvalidCursorError,
  InventoryRequestError,
  InventoryResponseError,
  RetriesExhaustedError,
} from './inventory.errors';
import { Catalog, CatalogSchema, Page, PageSchema, Resource, ResourceSchema, ScanSlice } from './inventory.types';
import { Clock, RequestLimiter, realClock } from './request-limiter';

export interface HttpInventoryClientOptions {
  baseUrl: string;
  pageSize: number;
  timeoutMs: number;
  /** Attempts per request for 5xx / network errors / timeouts. */
  maxAttempts: number;
  /** 429s tolerated per request before giving up (each one already waited Retry-After). */
  maxThrottles?: number;
  /** Upper bound on a single Retry-After wait, in seconds. */
  maxRetryAfterSeconds?: number;
  /** Exponential backoff: base and cap, in ms (full jitter). */
  backoffBaseMs?: number;
  backoffCapMs?: number;
}

export interface HttpInventoryClientDeps {
  limiter: RequestLimiter;
  fetch?: typeof fetch;
  clock?: Clock;
  random?: () => number;
}

type Outcome = { kind: 'ok'; body: unknown } | { kind: 'not-found' };

const log = createLogger('inventory-client');

/**
 * HTTP implementation of InventoryClient. Retry policy, by response:
 *
 *   2xx            validate the body; a body of the wrong shape is not retried
 *   429            wait Retry-After (pausing all requests), then retry; own budget
 *   5xx / timeout / network error
 *                  exponential backoff with full jitter, up to maxAttempts
 *   403            AccessDeniedError: this slice is unreadable; never retried
 *   400 InvalidCursor  InvalidCursorError: the caller restarts the listing
 *   404 on get     null
 *   other 4xx      InventoryRequestError: our bug; never retried
 */
export class HttpInventoryClient implements InventoryClient {
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly limiter: RequestLimiter;
  private readonly maxThrottles: number;
  private readonly maxRetryAfterMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;

  constructor(
    private readonly opts: HttpInventoryClientOptions,
    deps: HttpInventoryClientDeps,
  ) {
    this.limiter = deps.limiter;
    this.fetchFn = deps.fetch ?? fetch;
    this.clock = deps.clock ?? realClock;
    this.random = deps.random ?? Math.random;
    this.maxThrottles = opts.maxThrottles ?? 20;
    this.maxRetryAfterMs = (opts.maxRetryAfterSeconds ?? 120) * 1000;
    this.backoffBaseMs = opts.backoffBaseMs ?? 250;
    this.backoffCapMs = opts.backoffCapMs ?? 8_000;
  }

  async catalog(): Promise<Catalog> {
    const res = await this.request('/v1/catalog');
    return this.parse(CatalogSchema, okBody(res), '/v1/catalog');
  }

  async listPage(slice: ScanSlice, cursor: string | null): Promise<Page> {
    const params = new URLSearchParams({ type: slice.type, limit: String(this.opts.pageSize) });
    // Global types must not carry a region (the API answers 400 if they do).
    if (slice.region) params.set('region', slice.region);
    if (cursor) params.set('cursor', cursor);
    const path = `/v1/resources?${params.toString()}`;
    return this.parse(PageSchema, okBody(await this.request(path)), path);
  }

  async get(arn: string): Promise<Resource | null> {
    const path = `/v1/resources/${encodeURIComponent(arn)}`;
    const res = await this.request(path);
    if (res.kind === 'not-found') return null;
    return this.parse(ResourceSchema, res.body, path);
  }

  private async request(path: string): Promise<Outcome> {
    let failures = 0;
    let throttles = 0;
    for (;;) {
      let status: number | undefined;
      let failure: string;
      let response: Response | undefined;

      await this.limiter.acquire();
      try {
        response = await this.fetchFn(`${this.opts.baseUrl}${path}`, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      } catch (err) {
        failure = describeNetworkError(err);
      } finally {
        this.limiter.release();
      }

      if (response) {
        status = response.status;
        if (status >= 200 && status < 300) {
          try {
            return { kind: 'ok', body: await response.json() };
          } catch {
            failure = `unreadable JSON body (status ${status})`; // truncated / interrupted: transient
          }
        } else if (status === 429) {
          throttles++;
          const waitMs = Math.min(parseRetryAfter(response.headers.get('retry-after'), this.clock.now()), this.maxRetryAfterMs);
          await response.body?.cancel();
          if (throttles > this.maxThrottles) {
            throw new RetriesExhaustedError(`${path}: still rate limited after ${throttles} waits`, failures + throttles, 'status 429');
          }
          log.warn({ path, retryAfterMs: waitMs, throttles }, 'rate limited (429), waiting Retry-After');
          this.limiter.pauseFor(waitMs);
          continue;
        } else if (status >= 500) {
          failure = `status ${status}`;
          await response.body?.cancel();
        } else {
          const err = await readError(response);
          if (status === 404) return { kind: 'not-found' };
          if (status === 403) throw new AccessDeniedError(err.message ?? `${path}: access denied`, status, err.code);
          if (status === 400 && err.code === 'InvalidCursor') throw new InvalidCursorError(err.message ?? 'invalid cursor', status, err.code);
          throw new InventoryRequestError(`${path}: ${status} ${err.code ?? ''} ${err.message ?? ''}`.trim(), status, err.code);
        }
      }

      failures++;
      if (failures >= this.opts.maxAttempts) {
        log.error({ path, attempts: failures, lastFailure: failure! }, 'inventory request failed, retries exhausted');
        throw new RetriesExhaustedError(`${path}: ${failure!} after ${failures} attempts`, failures, failure!);
      }
      const delayMs = Math.floor(this.random() * Math.min(this.backoffCapMs, this.backoffBaseMs * 2 ** failures));
      log.warn({ path, attempt: failures, failure: failure!, delayMs }, 'inventory request failed, retrying');
      await this.clock.sleep(delayMs);
    }
  }

  private parse<T>(schema: ZodType<T, any, any>, body: unknown, path: string): T {
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new InventoryResponseError(`${path}: unexpected response shape at ${issue.path.join('.') || '<root>'}: ${issue.message}`);
    }
    return parsed.data;
  }
}

function okBody(res: Outcome): unknown {
  // Only `get` may see a 404; for list/catalog it means a wrong URL.
  if (res.kind === 'not-found') throw new InventoryRequestError('unexpected 404', 404);
  return res.body;
}

/** Retry-After is either delta-seconds or an HTTP date. Missing/garbled: 1 s. */
export function parseRetryAfter(header: string | null, nowMs: number): number {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - nowMs);
  }
  return 1000;
}

async function readError(response: Response): Promise<{ code?: string; message?: string }> {
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    return {
      code: typeof body.error === 'string' ? body.error : undefined,
      message: typeof body.message === 'string' ? body.message : undefined,
    };
  } catch {
    return {};
  }
}

function describeNetworkError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timeout';
    const code = (err as { cause?: { code?: string } }).cause?.code;
    return code ? `network ${code}` : `network ${err.message}`;
  }
  return 'network error';
}

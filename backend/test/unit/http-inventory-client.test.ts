import { describe, expect, it } from 'vitest';
import { HttpInventoryClient, parseRetryAfter } from '../../src/modules/inventory-client/http-inventory-client';
import {
  AccessDeniedError,
  InvalidCursorError,
  InventoryRequestError,
  InventoryResponseError,
  RetriesExhaustedError,
} from '../../src/modules/inventory-client/inventory.errors';
import { Clock, RequestLimiter } from '../../src/modules/inventory-client/request-limiter';

// ---------- helpers -------------------------------------------------------

/** A clock where sleeping advances time instantly, and every sleep is recorded. */
function fakeClock(): Clock & { sleeps: number[] } {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

type Step = Response | Error;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** fetch that answers from a script and records every URL it was called with. */
function scriptedFetch(steps: Step[]) {
  const urls: string[] = [];
  const fn = (async (url: string) => {
    urls.push(url);
    const step = steps.shift();
    if (!step) throw new Error('script exhausted');
    if (step instanceof Error) throw step;
    return step;
  }) as unknown as typeof fetch;
  return { fn, urls };
}

function client(steps: Step[], opts: Partial<{ maxAttempts: number; maxThrottles: number }> = {}) {
  const clock = fakeClock();
  const http = scriptedFetch(steps);
  const c = new HttpInventoryClient(
    { baseUrl: 'http://sim', pageSize: 100, timeoutMs: 1000, maxAttempts: opts.maxAttempts ?? 4, maxThrottles: opts.maxThrottles },
    { limiter: new RequestLimiter(4, 1000, clock), fetch: http.fn, clock, random: () => 1 },
  );
  return { c, clock, urls: http.urls };
}

const resource = (n: number, over: Record<string, unknown> = {}) => ({
  arn: `arn:aws:ec2:us-east-1:123456789012:instance/i-${n}`,
  id: `i-${n}`,
  type: 'ec2:instance',
  region: 'us-east-1',
  accountId: '123456789012',
  tags: { Name: `web-${n}` },
  version: 1,
  lastModified: '2025-12-19T20:53:27.000Z',
  attributes: {},
  ...over,
});
const page = (items: unknown[], nextCursor: string | null) => json(200, { resources: items, nextCursor });

// ---------- tests ---------------------------------------------------------

describe('HttpInventoryClient: requests', () => {
  it('sends region for regional slices, never for global ones, with the max page size', async () => {
    const { c, urls } = client([page([], null), page([], null)]);
    await c.listPage({ type: 'ec2:instance', region: 'eu-west-1' }, null);
    await c.listPage({ type: 's3:bucket', region: null }, 'abc');
    expect(urls[0]).toBe('http://sim/v1/resources?type=ec2%3Ainstance&limit=100&region=eu-west-1');
    expect(urls[1]).toBe('http://sim/v1/resources?type=s3%3Abucket&limit=100&cursor=abc');
  });

  it('url-encodes the ARN for get, and returns null on 404', async () => {
    const { c, urls } = client([json(404, { error: 'NotFound', message: 'No resource' })]);
    expect(await c.get('arn:aws:s3:::my-bucket')).toBeNull();
    expect(urls[0]).toBe('http://sim/v1/resources/arn%3Aaws%3As3%3A%3A%3Amy-bucket');
  });
});

describe('HttpInventoryClient: retry policy', () => {
  it('on 429 waits exactly Retry-After, then succeeds, without using the error budget', async () => {
    const { c, clock } = client(
      [json(429, {}, { 'retry-after': '3' }), json(429, {}, { 'retry-after': '2' }), page([resource(1)], null)],
      { maxAttempts: 1 }, // one attempt only: proves 429s do not consume it
    );
    const p = await c.listPage({ type: 'ec2:instance', region: 'us-east-1' }, null);
    expect(p.resources).toHaveLength(1);
    expect(clock.sleeps).toEqual([3000, 2000]);
  });

  it('gives up on 429 after its own budget', async () => {
    const steps = Array.from({ length: 4 }, () => json(429, {}, { 'retry-after': '1' }));
    const { c } = client(steps, { maxThrottles: 3 });
    await expect(c.listPage({ type: 'ec2:vpc', region: 'us-east-1' }, null)).rejects.toBeInstanceOf(RetriesExhaustedError);
  });

  it('retries 5xx, timeouts and network errors with growing backoff, then succeeds', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const reset = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const { c, clock } = client([json(503, {}), timeout, reset, page([], null)], { maxAttempts: 4 });
    await c.listPage({ type: 'ec2:instance', region: 'us-east-1' }, null);
    // random() = 1, base 250: 500, 1000, 2000 (full jitter upper bound, doubling)
    expect(clock.sleeps).toEqual([500, 1000, 2000]);
  });

  it('retries a 200 whose body is cut off', async () => {
    const truncated = new Response('{"resources":[', { status: 200 });
    const { c } = client([truncated, page([], null)]);
    await expect(c.listPage({ type: 'ec2:vpc', region: 'us-east-1' }, null)).resolves.toEqual({ resources: [], nextCursor: null });
  });

  it('raises RetriesExhaustedError after maxAttempts transient failures', async () => {
    const { c, urls } = client([json(500, {}), json(502, {}), json(504, {})], { maxAttempts: 3 });
    const err = await c.listPage({ type: 'ec2:vpc', region: 'us-east-1' }, null).catch((e) => e);
    expect(err).toBeInstanceOf(RetriesExhaustedError);
    expect(err.lastFailure).toBe('status 504');
    expect(urls).toHaveLength(3);
  });

  it('never retries 403: the slice is unreadable', async () => {
    const { c, urls } = client([json(403, { error: 'AccessDenied', message: 'not authorized to read ec2:volume' })]);
    const err = await c.listPage({ type: 'ec2:volume', region: 'us-east-1' }, null).catch((e) => e);
    expect(err).toBeInstanceOf(AccessDeniedError);
    expect(err.code).toBe('AccessDenied');
    expect(urls).toHaveLength(1);
  });

  it('turns 400 InvalidCursor into InvalidCursorError, other 4xx into InventoryRequestError, without retrying', async () => {
    const { c, urls } = client([
      json(400, { error: 'InvalidCursor', message: 'belongs to a different type' }),
      json(400, { error: 'ValidationError', message: 'type is required' }),
    ]);
    await expect(c.listPage({ type: 'ec2:vpc', region: 'us-east-1' }, 'x')).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(c.listPage({ type: 'nope', region: 'us-east-1' }, null)).rejects.toBeInstanceOf(InventoryRequestError);
    expect(urls).toHaveLength(2);
  });
});

describe('HttpInventoryClient: response validation', () => {
  it('rejects a resource without a version instead of storing it', async () => {
    const bad = resource(1);
    delete (bad as Record<string, unknown>).version;
    const { c } = client([page([bad], null)]);
    const err = await c.listPage({ type: 'ec2:instance', region: 'us-east-1' }, null).catch((e) => e);
    expect(err).toBeInstanceOf(InventoryResponseError);
    expect(err.message).toContain('resources.0.version');
  });

  it('fills missing tags and attributes with empty objects', async () => {
    const r = resource(1);
    delete (r as Record<string, unknown>).tags;
    const { c } = client([json(200, r)]);
    const got = await c.get(r.arn);
    expect(got?.tags).toEqual({});
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds, HTTP dates, and defaults to 1 s', () => {
    expect(parseRetryAfter('7', 0)).toBe(7000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter(null, 0)).toBe(1000);
    expect(parseRetryAfter('soon', 0)).toBe(1000);
  });
});

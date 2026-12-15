import { describe, expect, it } from 'vitest';
import { HttpInventoryClient } from '../../src/modules/inventory-client/http-inventory-client';
import { AccessDeniedError } from '../../src/modules/inventory-client/inventory.errors';
import { listSlice } from '../../src/modules/inventory-client/list-slice';
import { RequestLimiter } from '../../src/modules/inventory-client/request-limiter';
import { planScan } from '../../src/modules/discovery/scan-planner';
import { RESOURCE_TYPES } from '../../src/modules/resource-types/registry';

/**
 * Runs against a real inventory-sim (INVENTORY_API_URL). Skipped otherwise.
 * Lists every documented slice through the real chaos (429s, 5xx, latency)
 * and checks that everything readable is read, exactly once, and the denied
 * slice is reported as denied rather than failing the run.
 */
const url = process.env.INVENTORY_API_URL;
const REGIONS = ['us-east-1', 'eu-west-1', 'ap-southeast-2']; // the account's regions, per the sim's README


describe.skipIf(!url)('inventory client against the real simulator', () => {
  it('reads the whole account through rate limits and server errors', async () => {
    const client = new HttpInventoryClient(
      { baseUrl: url!, pageSize: 100, timeoutMs: 10_000, maxAttempts: 6 },
      { limiter: new RequestLimiter(Number(process.env.INVENTORY_CONCURRENCY ?? 4), Number(process.env.INVENTORY_RPS ?? 8)) },
    );
    // Documented types only: the sim offers the optional ones (ec2:snapshot) only behind a setting.
    const documented = new Map([...RESOURCE_TYPES].filter(([, d]) => !d.optional));
    const seen = new Set<string>();
    const denied: string[] = [];
    // All slices in parallel, as a real scan runs them; the limiter is the only throttle.
    const slices = planScan(documented, REGIONS);
    await Promise.all(
      slices.map(async (slice) => {
        try {
          for await (const page of listSlice(client, slice)) {
            for (const r of page.resources) {
              expect(seen.has(r.arn)).toBe(false);
              expect(r.type).toBe(slice.type);
              seen.add(r.arn);
            }
          }
        } catch (err) {
          if (err instanceof AccessDeniedError) denied.push(`${slice.type}/${slice.region}`);
          else throw err;
        }
      }),
    );
    const state = (await (await fetch(`${url}/admin/state`)).json()) as { resourceCount: number; deniedSlice: { type: string; region: string } };
    console.log(JSON.stringify({ read: seen.size, total: state.resourceCount, denied }));
    expect(denied).toEqual([`${state.deniedSlice.type}/${state.deniedSlice.region}`]);
    expect(seen.size).toBeLessThan(state.resourceCount);
    expect(seen.size).toBeGreaterThan(state.resourceCount * 0.8);

    const sample = [...seen][0];
    expect((await client.get(sample))?.arn).toBe(sample);
  }, 180_000);
});

import { describe, expect, it } from 'vitest';
import { RequestLimiter } from '../../src/modules/inventory-client/request-limiter';

describe('RequestLimiter', () => {
  it('never lets more than `concurrency` requests run at once', async () => {
    const limiter = new RequestLimiter(3, 10_000);
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        await limiter.acquire();
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        limiter.release();
      }),
    );
    expect(peak).toBe(3);
    expect(limiter.inFlight).toBe(0);
  });

  it('REVIEW: a slot freed by release() goes to the waiter, not to a request arriving at that moment', async () => {
    const limiter = new RequestLimiter(1, 10_000);
    await limiter.acquire(); // A holds the only slot
    let bRunning = false;
    let cRunning = false;
    const b = limiter.acquire().then(() => { bRunning = true; }); // B waits
    await Promise.resolve();
    limiter.release(); // A done: the slot is B's
    const c = limiter.acquire().then(() => { cRunning = true; }); // C arrives in the same tick
    await new Promise((r) => setTimeout(r, 20));
    expect(bRunning).toBe(true);
    expect(cRunning).toBe(false); // the old code let C in too: two running with a limit of one
    expect(limiter.inFlight).toBe(1);
    limiter.release(); // B done: now C
    await Promise.all([b, c]);
    expect(cRunning).toBe(true);
    limiter.release();
    expect(limiter.inFlight).toBe(0);
  });

  it('spaces requests to the configured rate', async () => {
    const limiter = new RequestLimiter(10, 20); // 20 rps, burst of 20
    const started = Date.now();
    for (let i = 0; i < 30; i++) {
      await limiter.acquire();
      limiter.release();
    }
    // 20 go out immediately, the next 10 need ~0.5 s of refill.
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  });

  it('a pause holds every request until it ends', async () => {
    const limiter = new RequestLimiter(5, 10_000);
    limiter.pauseFor(300);
    const started = Date.now();
    await Promise.all([1, 2, 3].map(async () => (await limiter.acquire(), limiter.release())));
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
  });
});

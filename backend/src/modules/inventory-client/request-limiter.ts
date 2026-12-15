export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Shapes outgoing traffic to the inventory API:
 *  - at most `concurrency` requests in flight,
 *  - a token bucket of `rps` requests per second, so we stay under the
 *    upstream limit instead of discovering it through 429s,
 *  - a shared pause: when one request gets a 429 with Retry-After, every
 *    request waits, because the limit is per client, not per request.
 */
export class RequestLimiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private tokens: number;
  private lastRefill: number;
  private pausedUntil = 0;

  constructor(
    private readonly concurrency: number,
    private readonly rps: number,
    private readonly clock: Clock = realClock,
  ) {
    this.tokens = Math.max(1, rps);
    this.lastRefill = clock.now();
  }

  async acquire(): Promise<void> {
    if (this.active >= this.concurrency) {
      // Wait for a slot to be handed over by release(): it stays counted in
      // `active`, so a request arriving meanwhile cannot take it first.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    for (;;) {
      const now = this.clock.now();
      if (now < this.pausedUntil) {
        await this.clock.sleep(this.pausedUntil - now);
        continue;
      }
      this.refill(now);
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.clock.sleep(Math.ceil(((1 - this.tokens) / this.rps) * 1000));
    }
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next(); // hand the slot straight to the oldest waiter
    else this.active--;
  }

  /** Hold every request (in flight or queued) until `ms` from now. */
  pauseFor(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + ms);
  }

  get inFlight(): number {
    return this.active;
  }

  private refill(now: number) {
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(Math.max(1, this.rps), this.tokens + elapsed * this.rps);
    this.lastRefill = now;
  }
}

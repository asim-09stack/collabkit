/**
 * Token bucket.
 *
 * A collaborative editor is naturally bursty — a paste is hundreds of
 * operations in one tick — so a fixed per-second cap would reject normal use.
 * A bucket absorbs the burst and still bounds the sustained rate.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    readonly capacity: number,
    readonly refillPerSecond: number,
    now: number = Date.now(),
  ) {
    if (capacity <= 0) throw new Error('capacity must be positive');
    if (refillPerSecond <= 0) throw new Error('refillPerSecond must be positive');
    this.tokens = capacity;
    this.lastRefill = now;
  }

  /** Spend `cost` tokens if available. Returns false when the caller is over budget. */
  take(cost = 1, now: number = Date.now()): boolean {
    this.refill(now);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }

  private refill(now: number): void {
    const elapsed = Math.max(0, now - this.lastRefill) / 1000;
    if (elapsed === 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSecond);
    this.lastRefill = now;
  }

  get available(): number {
    return this.tokens;
  }
}

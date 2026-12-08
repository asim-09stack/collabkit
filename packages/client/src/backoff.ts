/**
 * Reconnection delays.
 *
 * Full jitter is the important part: without it, every client dropped by a
 * server restart reconnects in lockstep and knocks it over again.
 */
export interface BackoffOptions {
  initialMs?: number;
  maxMs?: number;
  multiplier?: number;
  random?: () => number;
}

export class Backoff {
  private attempt = 0;
  private readonly initialMs: number;
  private readonly maxMs: number;
  private readonly multiplier: number;
  private readonly random: () => number;

  constructor(options: BackoffOptions = {}) {
    this.initialMs = options.initialMs ?? 500;
    this.maxMs = options.maxMs ?? 15_000;
    this.multiplier = options.multiplier ?? 2;
    this.random = options.random ?? Math.random;
  }

  /** Delay for the next attempt, capped before jitter so it never exceeds max. */
  next(): number {
    const capped = Math.min(this.initialMs * this.multiplier ** this.attempt, this.maxMs);
    this.attempt += 1;
    return Math.round(capped * this.random());
  }

  reset(): void {
    this.attempt = 0;
  }

  get attempts(): number {
    return this.attempt;
  }
}

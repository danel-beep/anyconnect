/**
 * What a service said about slowing down, per key (one connected account): after a 429 the calls
 * for that account wait until the service's Retry-After is over instead of asking again on every
 * turn of the AI. Without a Retry-After the pause is a guess that doubles with each 429 in a row
 * (1 s, 2 s, 4 s … up to a minute); a call that goes through forgets it.
 *
 * In memory, like `CircuitBreaker` and `RateLimiter`: each instance learns on its own, which is
 * enough to stop one instance's AI apps from hammering a service that asked them to wait.
 */
export interface BackoffOptions {
  /** The first guess when the service gave no Retry-After. */
  baseMs?: number;
  /** The longest guess. */
  maxGuessMs?: number;
  /** The longest pause kept, whatever the service asked (a daily quota says "tomorrow"). */
  maxPauseMs?: number;
  now?: () => number;
}

interface Entry {
  until: number;
  /** 429s in a row without a call getting through. */
  strikes: number;
}

export class ServiceBackoff {
  private readonly entries = new Map<string, Entry>();
  private readonly baseMs: number;
  private readonly maxGuessMs: number;
  private readonly maxPauseMs: number;
  private readonly now: () => number;

  constructor(options: BackoffOptions = {}) {
    this.baseMs = options.baseMs ?? 1_000;
    this.maxGuessMs = options.maxGuessMs ?? 60_000;
    this.maxPauseMs = options.maxPauseMs ?? 60 * 60_000;
    this.now = options.now ?? Date.now;
  }

  /** How long calls for `key` still wait; 0 when they may go. */
  remainingMs(key: string): number {
    const entry = this.entries.get(key);
    if (!entry) return 0;
    return Math.max(0, entry.until - this.now());
  }

  /**
   * The service asked to slow down: `retryAfterMs` when it said for how long. Returns the pause.
   */
  slowDown(key: string, retryAfterMs?: number): number {
    const now = this.now();
    const strikes = (this.entries.get(key)?.strikes ?? 0) + 1;
    const pause = Math.min(
      retryAfterMs ?? Math.min(this.baseMs * 2 ** (strikes - 1), this.maxGuessMs),
      this.maxPauseMs,
    );
    // Keys of accounts nobody calls again are dropped once their pause is long over.
    if (this.entries.size >= 10_000) {
      for (const [k, entry] of this.entries) if (entry.until + this.maxGuessMs < now) this.entries.delete(k);
    }
    this.entries.set(key, { until: now + pause, strikes });
    return pause;
  }

  /** A call got through: the next 429 starts from the first guess again. */
  clear(key: string): void {
    this.entries.delete(key);
  }
}

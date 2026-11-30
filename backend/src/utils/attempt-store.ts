/**
 * Fixed-window attempt counters per key (a client address), bounded in both
 * time and size.
 *
 * Login's throttle used to be a plain `Map` that was written on every attempt
 * from a new address and never deleted from, so a client with many source
 * addresses (an IPv6 prefix, or forwarding headers through a loopback proxy)
 * could grow the heap for as long as it liked.
 *
 * - **TTL.** An entry lives one window. Expired entries are dropped when
 *   touched and by a periodic {@link AttemptStore.sweep}.
 * - **Cap.** At most `maxEntries` keys. Insertion order is recency order (a
 *   touched key is moved to the end), so when a new key arrives at the cap the
 *   least recently used key is evicted.
 *
 * Why evict rather than refuse when full: refusing new keys under a flood
 * would let whoever filled the table lock everyone else out of login, the
 * operator included. Eviction can only ever forget a count, so the worst a
 * flood can do is forgive an attacker's own oldest address early. Per-key
 * semantics are otherwise unchanged: a key is refused once it has used its
 * budget, until its window ends, whatever any other key does.
 */
export interface AttemptStoreOptions {
  maxAttempts: number;
  windowMs: number;
  maxEntries: number;
  /** For tests. */
  now?: () => number;
}

interface Entry {
  count: number;
  resetAt: number;
}

export class AttemptStore {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;

  constructor(private readonly opts: AttemptStoreOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Record an attempt for `key`. False when its budget for this window is already spent. */
  hit(key: string): boolean {
    const now = this.now();
    const entry = this.entries.get(key);
    if (entry && now <= entry.resetAt) {
      // Move to the most-recent end.
      this.entries.delete(key);
      this.entries.set(key, entry);
      if (entry.count >= this.opts.maxAttempts) return false;
      entry.count++;
      return true;
    }
    if (entry) this.entries.delete(key);
    while (this.entries.size >= this.opts.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { count: 1, resetAt: now + this.opts.windowMs });
    return true;
  }

  /** Drop every expired entry. */
  sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (now > entry.resetAt) this.entries.delete(key);
    }
  }

  /** Sweep every `intervalMs` on an unref'd timer. Returns the stop function. */
  startSweeping(intervalMs = this.opts.windowMs): () => void {
    const timer = setInterval(() => this.sweep(), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * The daemon-wide budget on buffered event payloads, with a share per caller.
 *
 * Each listener's buffer has its own byte budget (BaseIngestor), but listeners
 * are many: without a shared ceiling, one caller's instances could each fill
 * theirs. Every buffered event reserves its payload bytes here before it is
 * buffered. A webhook delivered to several matching instances is parsed (and
 * scrubbed) by each of them, so each copy is a separate object and is counted
 * separately.
 *
 * Nothing is ever refused: a reservation makes room by evicting.
 *  - Over the caller's share: that caller's oldest event goes, from whichever
 *    of its listeners holds it.
 *  - Over the pool: the oldest event of the caller holding the most bytes
 *    goes. Not the globally oldest: that would let a caller filling the pool
 *    push out a quiet listener's (the operator's default listener's) events
 *    instead of its own. A caller that isn't the largest holder never loses
 *    events to the pool.
 */

/** A listener whose buffered events count against the pool. */
export interface PoolMember {
  readonly callerAlias: string;
  /** When the oldest buffered event arrived, or undefined if there is none. */
  oldestEventAt(): number | undefined;
  /** Evict the oldest buffered event. Releases its bytes from the pool. */
  evictOldest(): void;
}

interface CallerUsage {
  bytes: number;
  members: Set<PoolMember>;
}

export class EventBytePool {
  private total = 0;
  private readonly callers = new Map<string, CallerUsage>();

  constructor(
    private maxBytes: number,
    private callerShare: number,
  ) {}

  /** Change the limits; they apply from the next reservation. */
  configure(maxBytes: number, callerShare: number): void {
    this.maxBytes = maxBytes;
    this.callerShare = callerShare;
  }

  /** The largest payload that could ever fit. */
  get largestReservation(): number {
    return Math.min(this.maxBytes, this.callerShare);
  }

  /** Bytes held, in total or by one caller. */
  usage(callerAlias?: string): number {
    if (callerAlias === undefined) return this.total;
    return this.callers.get(callerAlias)?.bytes ?? 0;
  }

  join(member: PoolMember): void {
    this.usageOf(member.callerAlias).members.add(member);
  }

  /** Remove a member. Its bytes must already be released. */
  leave(member: PoolMember): void {
    const usage = this.callers.get(member.callerAlias);
    if (!usage) return;
    usage.members.delete(member);
    if (usage.members.size === 0 && usage.bytes <= 0) this.callers.delete(member.callerAlias);
  }

  /** Make room for `bytes` of `member`'s, evicting as above, and count them. */
  reserve(member: PoolMember, bytes: number): void {
    const own = this.usageOf(member.callerAlias);
    while (own.bytes + bytes > this.callerShare) {
      if (!this.evictOldestOf(own)) break;
    }
    while (this.total + bytes > this.maxBytes) {
      const largest = this.largestHolder();
      if (!largest || !this.evictOldestOf(largest)) break;
    }
    own.bytes += bytes;
    this.total += bytes;
  }

  release(member: PoolMember, bytes: number): void {
    const usage = this.callers.get(member.callerAlias);
    if (!usage) return;
    usage.bytes -= bytes;
    this.total -= bytes;
  }

  private usageOf(callerAlias: string): CallerUsage {
    let usage = this.callers.get(callerAlias);
    if (!usage) {
      usage = { bytes: 0, members: new Set() };
      this.callers.set(callerAlias, usage);
    }
    return usage;
  }

  private largestHolder(): CallerUsage | undefined {
    let largest: CallerUsage | undefined;
    for (const usage of this.callers.values()) {
      if (usage.bytes > 0 && (!largest || usage.bytes > largest.bytes)) largest = usage;
    }
    return largest;
  }

  /** Evict the oldest event among a caller's listeners; false if it has none. */
  private evictOldestOf(usage: CallerUsage): boolean {
    let oldest: PoolMember | undefined;
    let oldestAt = Infinity;
    for (const member of usage.members) {
      const at = member.oldestEventAt();
      if (at !== undefined && at < oldestAt) {
        oldest = member;
        oldestAt = at;
      }
    }
    if (!oldest) return false;
    oldest.evictOldest();
    return true;
  }
}

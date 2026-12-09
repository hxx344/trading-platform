// ASTER request budget kept in a SharedArrayBuffer so the executor's main thread and the aster-wick worker thread
// (docs/aster-wick.md section 17.4) spend one per-process allowance: the ADL reserve, the venue-reported exit IP
// weight and the back-off all stay common. Behaviour matches RequestBudget except that spent weight is kept in
// 100 ms buckets, so it leaves the rolling minute up to 100 ms later (more conservative, never over the limit).
import {
  IP_CEILING, IP_CEILING_ADL, validateBudgetLimits,
  type AsterRequestBudget, type BudgetOptions, type Priority, type RequestBudgetState,
} from './aster-client.ts';

const BUCKET_MS = 100;
/**
 * Ring slots: the 600 buckets of a minute plus the current one. Weight spent in bucket B counts until bucket B + 601
 * starts, so it leaves at most 100 ms after the minute is over and never before.
 */
const BUCKETS = 601;
const REASON_UNITS = 120;
/** A holder that has not let go after this long died inside the critical section (worker terminated); take it over. */
const LOCK_STEAL_MS = 50;

// Layout: Int32[0] lock word, Int32[1] steals; then Float64 header, bucket ids, bucket weights; then UTF-16 reason.
const INT_SLOTS = 2;
const H_LIMIT = 0, H_ADL = 1, H_REPORTED_MINUTE = 2, H_REPORTED_WEIGHT = 3, H_COOL_UNTIL = 4, H_REASON_LEN = 5, H_MAGIC = 6;
const HEADER = 8;
const FLOAT_OFFSET = INT_SLOTS * 4;
const FLOAT_SLOTS = HEADER + BUCKETS * 2;
const REASON_OFFSET = FLOAT_OFFSET + FLOAT_SLOTS * 8;
export const SHARED_BUDGET_BYTES = REASON_OFFSET + REASON_UNITS * 2;
const MAGIC = 0x5741_4b31; // layout version marker

export class SharedRequestBudget implements AsterRequestBudget {
  readonly buffer: SharedArrayBuffer;
  readonly limitPerMinute: number;
  readonly adlReserve: number;
  private readonly now: () => number;
  private readonly ints: Int32Array;
  private readonly floats: Float64Array;
  private readonly reasonUnits: Uint16Array;

  constructor({ limitPerMinute, adlReserve, now = Date.now }: BudgetOptions) {
    validateBudgetLimits(limitPerMinute, adlReserve);
    const buffer = new SharedArrayBuffer(SHARED_BUDGET_BYTES);
    const floats = new Float64Array(buffer, FLOAT_OFFSET, FLOAT_SLOTS);
    floats[H_LIMIT] = limitPerMinute;
    floats[H_ADL] = adlReserve;
    floats[H_REPORTED_MINUTE] = -1;
    floats[H_MAGIC] = MAGIC;
    for (let i = 0; i < BUCKETS; i++) floats[HEADER + i] = -1;
    this.buffer = buffer;
    this.limitPerMinute = limitPerMinute;
    this.adlReserve = adlReserve;
    this.now = now;
    this.ints = new Int32Array(buffer, 0, INT_SLOTS);
    this.floats = floats;
    this.reasonUnits = new Uint16Array(buffer, REASON_OFFSET, REASON_UNITS);
  }

  /** Views a budget another thread created. Throws for anything that is not one. */
  static attach(buffer: unknown, now: () => number = Date.now): SharedRequestBudget {
    if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== SHARED_BUDGET_BYTES) throw new Error('共享请求额度的内存块无效');
    const floats = new Float64Array(buffer, FLOAT_OFFSET, FLOAT_SLOTS);
    if (floats[H_MAGIC] !== MAGIC) throw new Error('共享请求额度的内存块版本不符');
    const limitPerMinute = floats[H_LIMIT]!, adlReserve = floats[H_ADL]!;
    validateBudgetLimits(limitPerMinute, adlReserve);
    const view = Object.create(SharedRequestBudget.prototype) as SharedRequestBudget;
    Object.assign(view, {
      buffer, limitPerMinute, adlReserve, now,
      ints: new Int32Array(buffer, 0, INT_SLOTS), floats, reasonUnits: new Uint16Array(buffer, REASON_OFFSET, REASON_UNITS),
    });
    return view;
  }

  /** Times the lock was taken over from a holder that never released it. */
  get lockSteals(): number { return Atomics.load(this.ints, 1); }

  private lock(): void {
    if (Atomics.compareExchange(this.ints, 0, 0, 1) === 0) return;
    const deadline = performance.now() + LOCK_STEAL_MS;
    for (let spins = 1; ; spins++) {
      if (Atomics.compareExchange(this.ints, 0, 0, 1) === 0) return;
      // The critical section only adds integers; a holder still inside after 50 ms was killed mid-section (a
      // terminated or out-of-memory worker). Taking the word over keeps ADL and the pairs able to send.
      if ((spins & 1023) === 0 && performance.now() > deadline) {
        Atomics.add(this.ints, 1, 1);
        Atomics.store(this.ints, 0, 1);
        return;
      }
    }
  }

  private unlock(): void { Atomics.store(this.ints, 0, 0); }

  private locked<T>(work: () => T): T {
    this.lock();
    try { return work(); } finally { this.unlock(); }
  }

  /** Weight spent in the buckets still inside the rolling minute ending at `at`. */
  private usedAt(at: number): number {
    const bucket = Math.floor(at / BUCKET_MS);
    let sum = 0;
    for (let i = 0; i < BUCKETS; i++) {
      const id = this.floats[HEADER + i]!;
      if (id > bucket - BUCKETS) sum += this.floats[HEADER + BUCKETS + i]!;
    }
    return sum;
  }

  private reasonText(): string {
    const length = Math.min(REASON_UNITS, Math.max(0, Math.trunc(this.floats[H_REASON_LEN]!)));
    return String.fromCharCode(...this.reasonUnits.subarray(0, length));
  }

  private reportedThisMinute(at: number): number | null {
    return this.floats[H_REPORTED_MINUTE] === Math.floor(at / 60_000) ? this.floats[H_REPORTED_WEIGHT]! : null;
  }

  take(weight: number, priority: Priority): string | null {
    const at = this.now();
    return this.locked(() => {
      const coolUntil = this.floats[H_COOL_UNTIL]!;
      if (at < coolUntil) return `ASTER 接口冷却中（${this.reasonText()}），约 ${Math.ceil((coolUntil - at) / 1000)} 秒后恢复`;
      const ceiling = priority === 'adl' ? this.limitPerMinute : this.limitPerMinute - this.adlReserve;
      if (this.usedAt(at) + weight > ceiling) return `本进程 ASTER 请求额度已用完（每分钟 ${ceiling}），稍后重试`;
      const shared = this.reportedThisMinute(at) ?? 0;
      const ipCeiling = priority === 'adl' ? IP_CEILING_ADL : IP_CEILING;
      if (shared + weight > ipCeiling) return `出口 IP 本分钟 ASTER 请求权重已用 ${shared}（含工作台），超过 ${ipCeiling}，稍后重试`;
      const bucket = Math.floor(at / BUCKET_MS);
      const slot = ((bucket % BUCKETS) + BUCKETS) % BUCKETS;
      if (this.floats[HEADER + slot] !== bucket) {
        this.floats[HEADER + slot] = bucket;
        this.floats[HEADER + BUCKETS + slot] = 0;
      }
      this.floats[HEADER + BUCKETS + slot] = this.floats[HEADER + BUCKETS + slot]! + weight;
      return null;
    });
  }

  observe(weight: number): void {
    if (!Number.isSafeInteger(weight) || weight < 0) return;
    const minute = Math.floor(this.now() / 60_000);
    this.locked(() => {
      if (this.floats[H_REPORTED_MINUTE] === minute && this.floats[H_REPORTED_WEIGHT]! >= weight) return;
      this.floats[H_REPORTED_MINUTE] = minute;
      this.floats[H_REPORTED_WEIGHT] = weight;
    });
  }

  cooldown(ms: number, reason: string): void {
    const until = this.now() + ms;
    const text = reason.slice(0, REASON_UNITS);
    this.locked(() => {
      if (!(until > this.floats[H_COOL_UNTIL]!)) return;
      this.floats[H_COOL_UNTIL] = until;
      for (let i = 0; i < text.length; i++) this.reasonUnits[i] = text.charCodeAt(i);
      this.floats[H_REASON_LEN] = text.length;
    });
  }

  state(): RequestBudgetState {
    const at = this.now();
    return this.locked(() => {
      const coolUntil = this.floats[H_COOL_UNTIL]!;
      const cooling = at < coolUntil;
      return {
        usedLastMinute: this.usedAt(at), limitPerMinute: this.limitPerMinute, adlReserve: this.adlReserve,
        ipUsedThisMinute: this.reportedThisMinute(at), ipCeiling: IP_CEILING, ipCeilingAdl: IP_CEILING_ADL,
        coolingUntil: cooling ? coolUntil : null, reason: cooling ? this.reasonText() : null,
      };
    });
  }
}

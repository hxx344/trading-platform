// 仅记录人工停止的失败环节。可排除其他原因留下的硬冲突，不能证明成交、恢复授权或替代命令重放。
export type StopCheck =
  | 'order-read' | 'order-history' | 'order-fields' | 'order-missing' | 'order-time' | 'order-amount'
  | 'order-witness' | 'order-average' | 'order-mismatch' | 'order-page' | 'trade-read' | 'trade-page' | 'trade-fields'
  | 'trade-identity' | 'trade-duplicate' | 'trade-window' | 'trade-missing' | 'trade-quantity'
  | 'trade-amount' | 'trade-conflict' | 'progress' | 'two-reads' | 'scope' | 'account-read'
  | 'account-positions' | 'account-identity' | 'position-time' | 'account-version' | 'private-reads' | 'commit';

export interface StopFailure {
  /** 同一作用域的旧分段拒绝。重查断流时也保留其原始环节，不把新失败误认成旧反证。 */
  priorProgress?: Omit<StopFailure, 'priorProgress'>;
  at: number;
  round: 1 | 2;
  leg: 'maker' | 'hedge' | 'both';
  check: StopCheck;
  rows?: number;
  reportedTotal?: number;
  matched?: number;
  matchedQty?: string;
  matchedAmount?: string;
  timeDeltaMs?: number;
  readFailure?: 'auth' | 'network' | 'http' | 'invalid' | 'pagination';
}

export class StopTrace {
  scope?: string;
  priorProgress?: StopFailure['priorProgress'];
  round: 1 | 2 = 1;
  leg: StopFailure['leg'] = 'both';
  check: StopCheck = 'scope';
  rows?: number;
  reportedTotal?: number;
  matched?: number;
  matchedQty?: string;
  matchedAmount?: string;
  timeDeltaMs?: number;
  readFailure?: StopFailure['readFailure'];

  step(check: StopCheck, leg: StopFailure['leg'] = 'both') {
    this.check = check;
    this.leg = leg;
    this.rows = this.reportedTotal = this.matched = this.timeDeltaMs = undefined;
    this.matchedQty = this.matchedAmount = this.readFailure = undefined;
  }

  failure(at: number): StopFailure {
    const { round, leg, check, rows, reportedTotal, matched, matchedQty, matchedAmount, timeDeltaMs, readFailure } = this;
    return { at, round, leg, check, rows, reportedTotal, matched, matchedQty, matchedAmount, timeDeltaMs, readFailure,
      ...(this.priorProgress && { priorProgress: this.priorProgress }) };
  }
}

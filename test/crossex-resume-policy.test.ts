import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { afterReconcile, nextRepairTry, recoveryFailure, type CloseAttempt } from '../src/crossex/auto-resume-policy.ts';
import { emptyEvidence, flat, type Ledger } from '../src/crossex/ledger.ts';

const at = 1_800_000_000_000, until = at + 86_400_000;
function paused(): Ledger {
  return {
    ...emptyEvidence(), binding: { uid: '42', fingerprint: 'fixture' }, bindingVersion: 'v1',
    owned: flat(), inBatch: false, pendingAt: null, notice: null, leverage: null,
    job: {
      id: 'job', status: 'paused', message: '', done: '0', batches: 0, nextAt: null,
      createdAt: at, updatedAt: at, validUntil: until, pending: null, lastOrders: [],
      plan: { action: 'open', short: 'BINANCE', qty: '20', slice: '5', intervalSec: 1,
        spreadBps: '-20', slippageBps: '20', capital: '150000',
        gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
      autoResume: { until, done: '0', attempts: 6 },
    },
  };
}

test('已配平的恢复失败第六次提醒，开仓熔断或复核冲突直接交接，终态不再改写', () => {
  const s = paused(), close = { restoring: false, backoff: 0 };
  const cause = new ContractError(409, 'conflict', '核仓失败');
  assert.deepEqual(recoveryFailure(s, cause, false, close),
    { kind: 'retry', reason: cause.message, retry: 60_000, attempts: 6, warn: true });
  for (const code of ['loss_breaker_open', 'loss_breaker_unknown']) {
    const breaker = new ContractError(409, code, '停止开仓');
    assert.deepEqual(recoveryFailure(s, breaker, false, close), { kind: 'stop', reason: breaker.message });
  }
  assert.deepEqual(recoveryFailure(s, cause, true, close), { kind: 'stop', reason: cause.message });
  s.job!.status = 'completed';
  assert.deepEqual(recoveryFailure(s, cause, false, close), { kind: 'done' });
});

test('只减规则拒绝的退避仅对当前残腿有效，原号未决按查单间隔，紧急通知从第十次开始', () => {
  const s = paused(), job = s.job!;
  job.plan.action = 'close';
  s.owned.BINANCE = '-1';
  const close: CloseAttempt = { ruleIssue: '规则限制', restoring: true, backoff: 0 };
  const failed = () => recoveryFailure(s, new ContractError(409, 'conflict', '额度不足'), false, close);
  const reason = '规则限制，只减仓委托已拒绝。Gate 回补未完成，额度不足';
  assert.deepEqual(failed(), { kind: 'retry', reason, retry: 600, attempts: 6, warn: false });
  close.backoff = 2500;
  assert.deepEqual(failed(), { kind: 'retry', reason: '接口限频', retry: 2500, attempts: 6, warn: false });
  job.pending = { venue: 'GATE', text: 'koru-bh-123', tif: 'FOK', side: 'BUY', qty: '1', price: '20', reduceOnly: false };
  assert.deepEqual(failed(), { kind: 'retry', reason, retry: 5000, attempts: 6, warn: false });
  job.autoResume!.attempts = 10;
  assert.deepEqual(failed(), { kind: 'retry', reason, retry: 60_000, attempts: 10, warn: true });
});

test('开仓第三次补齐失败须等满三秒，回减后的重开冷却先于同进度熔断且不超过授权期限', () => {
  const s = paused(), a = s.job!.autoResume!;
  a.tries = 2;
  a.residualAt = at;
  assert.equal(nextRepairTry(a, 'open', () => at + 2999), undefined);
  assert.equal(nextRepairTry(a, 'open', () => at + 3000), 3);
  assert.equal(nextRepairTry(a, 'close', () => at + 100), 3);
  assert.equal(a.tries, 2);
  a.reduces = 3;
  a.lastReductionAt = at;
  const next = (ms: number) => afterReconcile(s, 'open', s.bindingVersion, () => at + ms);
  assert.deepEqual(next(44_999), { kind: 'wait', nextAt: at + 45_000 });
  assert.equal(next(45_000).kind, 'stop');
  a.lastReductionAt = until - 5000;
  assert.deepEqual(next(86_399_999), { kind: 'wait', nextAt: until });
  s.inBatch = true;
  assert.throws(() => next(86_399_999), /委托或两腿仍待核对/);
});

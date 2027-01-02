import { canonical } from './portfolio.ts';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { validTradeRequestId } from '../trade-request.ts';
import type { Runtime } from './execution.ts';
import type { StopTrace } from './stop-trace.ts';
import { currentAsterQuote } from './aster-rules.ts';
import { conflict, digest, type Command, type Ledger } from './ledger.ts';
import type { Market } from './market.ts';
import type { VerifiedRebalance } from './rebalance.ts';
import { resolveMakerLeg } from './pair.ts';
import { isFokMode, isMakerMode, type Order, type PairConfig, type Preview, type Receipt } from './types.ts';
import { sessionScope, reason } from './service-access.ts';

const options = {
  portfolio: ['bindingVersion', 'version', 'action'],
  setup: ['credentials', 'bindingVersion'], leverage: ['venue', 'leverage', 'uid', 'expectedLeverage'],
  'settle-leverage': ['pendingRequestId', 'uid', 'observed'], start: ['previewId'], control: ['jobId', 'action'],
  balance: ['previewId'], rebalance: ['previewId'], 'rebalance-config': ['config'],
};
export type Operation = keyof typeof options;

export function isOperation(name: string) { return Object.hasOwn(options, name); }

export function normalizeCommand(operation: Operation, raw: unknown, subject: string) {
  const action = operation === 'control' && (raw as { action?: unknown } | null)?.action;
  const extra = action === 'edit-plan'
    ? ['uid', 'bindingVersion', 'revision', 'remaining', 'qty', 'slice', 'intervalSec', 'spreadBps', 'slippageBps']
    : action === 'archive-missing' ? ['pendingText']
    : action === 'resume' ? ['uid', 'remaining', 'revision']
      : action === 'resume-hedge' ? ['uid', 'residualQty', 'revision']
        : action === 'resolve-conflict' ? ['slot', 'pendingText', 'uid', 'revision', 'expectedGate', 'expectedBinance', 'expectedOkx']
          : action === 'handoff-conflict' ? ['uid', 'revision'] : [];
  // Keep old, flat-only commands replayable with their original digest.
  const scope = operation === 'leverage' ? ['revision', 'expectedPosition', 'positionVersion', 'symbol']
    : action === 'stop' ? ['revision', 'bindingVersion', 'pendingText', 'pendingId']
    : action === 'handoff' ? ['revision']
    : operation === 'settle-leverage' ? ['revision', 'positionVersion']
      : operation === 'rebalance-config' ? ['activePair', 'bindingVersion', 'revision', 'authorizationEpoch']
        : action === 'resolve-conflict' ? ['positionVersion']
          : action === 'handoff-conflict' ? ['pendingText', 'iocText', 'version', 'unknownIoc', 'bindingVersion'] : [];
  const mode = operation === 'start' || action === 'edit-plan' || action === 'resume' || action === 'resume-hedge' ? ['mode', 'makerLeg', 'hedgeOrderType'] : [];
  const grants = operation === 'start' ? ['restoreClose', 'continuousReprice', 'exitUntil'] :
    action === 'resume' ? ['restoreClose', 'continuousReprice'] : [];
  const maxPair = operation === 'leverage' && !!raw && typeof raw === 'object' && Object.hasOwn(raw, 'maxPair');
  const body = maxPair
    ? exactSecretKeys(raw, ['requestId', 'confirm', 'uid', 'portfolioKey', 'bindingVersion', 'revision', 'maxPair'], ['sessionScope', 'positionVersion'])
    : exactSecretKeys(raw, ['requestId', 'confirm', ...options[operation], ...extra], ['sessionScope', 'portfolioKey', ...scope, ...mode, ...grants]);
  if (body.sessionScope !== undefined && body.sessionScope !== sessionScope(subject)) throw conflict('登录会话已变化，请重新确认');
  if (action === 'stop' && (body.pendingText !== undefined || body.pendingId !== undefined) &&
      (!body.bindingVersion || !body.pendingText || !body.pendingId)) throw conflict('账户或任务状态已变化，请刷新后重新确认');
  if (!validTradeRequestId(body.requestId) || !subject || body.confirm !== true) throw conflict('须携带请求编号并明确确认操作');
  const fields = [...Object.keys(body), 'key', 'secret'].sort();
  // 调仓确认包含嵌套的限额与两条腿，顶层键白名单会把这些字段排除在幂等校验外。
  const payload = operation === 'rebalance-config' || maxPair ? canonical(body) : JSON.stringify(body, fields);
  const cmd: Command = { requestId: body.requestId, subject: digest(subject), hash: digest(payload), operation };
  return { body, action, maxPair, cmd };
}

export function checkInFlight(commanding: Command | undefined, cmd: Command) {
  if (commanding?.requestId === cmd.requestId) {
    if (commanding.operation !== cmd.operation || commanding.subject !== cmd.subject || commanding.hash !== cmd.hash) {
      throw new ContractError(409, 'request_reused', '请求编号已被其他操作使用');
    }
    throw new ContractError(503, 'busy', '原请求仍在处理中，请稍候核对');
  }
}

export function executionConfirmation(body: Record<string, unknown>) {
  const confirmMode = (expected: Preview['plan']['mode']) => {
    if (isFokMode(expected) ? !isFokMode(body.mode) : !isMakerMode(expected) || body.mode !== expected) {
      throw conflict('请重新确认执行模式');
    }
  };
  const confirmMakerLeg = (plan: Preview['plan']) => {
    const expected = resolveMakerLeg(plan);
    if (expected === 'B' ? body.makerLeg !== 'B' : (body.makerLeg !== undefined && body.makerLeg !== 'A')) {
      throw conflict('请重新确认挂单腿');
    }
  };
  const confirmHedgeOrderType = (plan: Preview['plan']) => {
    const expected = plan.hedgeOrderType === 'market' ? 'market' : 'ioc';
    if (expected === 'market' ? body.hedgeOrderType !== 'market' : (body.hedgeOrderType !== undefined && body.hedgeOrderType !== 'ioc')) {
      throw conflict('请重新确认对冲方式');
    }
  };
  return { confirmMode, confirmMakerLeg, confirmHedgeOrderType };
}

export type ExecutionConfirmation = ReturnType<typeof executionConfirmation>;

export type Accept = (receipt: Receipt, change: (s: Ledger, at: number) => void, order?: Order) => Receipt;

// 受理与账本变更原子写入。已受理后出现异常，除非明确拒单已入账，否则沿用原回执。
export function commandJournal(
  { book, now }: Pick<Runtime, 'book' | 'now'>, cmd: Command, beforeAccept: () => void, wake: () => void,
) {
  let accepted: Receipt | undefined;
  let alreadyRecorded = false;
  const accept: Accept = (receipt, change, order) => {
    beforeAccept();
    const at = now();
    book.update(draft => change(draft, at), { ...cmd, at, receipt, rejection: null }, order);
    accepted = receipt;
    wake();
    return receipt;
  };
  function recordRebalance(result: string | VerifiedRebalance) {
    const receipt: Receipt = typeof result === 'string' ? { message: result } : {
      message: result.message,
      verifiedRebalance: { requestId: cmd.requestId, pairKey: result.pairKey, orderIds: result.orderIds },
    };
    book.update(() => {}, { ...cmd, at: now(), receipt, rejection: null });
    accepted = receipt;
    alreadyRecorded = true;
    wake();
    return receipt;
  }
  function rejected() {
    accepted = undefined;
    alreadyRecorded = true;
  }
  function failed(error: unknown, release: () => void, trace?: StopTrace) {
    if (accepted) return accepted;
    if (!book.state.binding) release();
    const message = error instanceof ContractError ? error.message : reason(error);
    if (!alreadyRecorded) book.refuse(cmd, message, now(), trace);
    throw conflict(message);
  }
  return {
    accept, recordRebalance, rejected, failed,
    progress(receipt: Receipt) { accepted = receipt; },
    get alreadyRecorded() { return alreadyRecorded; },
  };
}

export type CommandJournal = ReturnType<typeof commandJournal>;

export function validateCommandMarkets(
  { market, now }: Pick<Runtime, 'market' | 'now'>, pair: PairConfig, markets: (Market | undefined)[],
  adlConfig: Record<string, unknown> | undefined,
) {
  for (const quotes of markets) {
    for (const [leg, q] of [[pair.legA, quotes?.gate], [pair.legB, quotes?.short]] as const) {
      if (leg.venue === 'ASTER') {
        if (!currentAsterQuote(q, leg.symbol, now()) || q.error || market.isBookCurrent?.(q) === false) {
          throw conflict('Aster 交易规格或行情不可用，请刷新后重新确认');
        }
      } else if (adlConfig?.adl === true && (!q?.rule || q.symbol !== leg.symbol || q.venue !== leg.venue ||
          q.halted || q.error || !(q.ruleAt <= now() + 1000 && now() - q.ruleAt < 30_000) || market.isBookCurrent?.(q) === false)) {
        throw conflict('合约规则或风险档位缺失或过期');
      }
    }
  }
}

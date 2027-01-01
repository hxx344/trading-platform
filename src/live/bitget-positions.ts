import { isZero } from '../decimal.ts';
import { bitgetDecimal } from './bitget-market.ts';
import { BITGET_PRODUCT_TYPE } from './bitget-signing.ts';
import { UTA, utaPositions } from './bitget-uta.ts';
import { ShapeError, cashAmount, record } from './values.ts';

interface Clock {
  serverWindow(startMono: number): { earliest: number; latest: number } | null;
  invalidateClock(): void;
}

interface PositionRead {
  binding: string;
  assertCurrent(): void;
  get(path: string, params: Record<string, string>): Promise<{ data: unknown; requestTime: number | null }>;
}

// 连接器按绑定隔离观察结果。只保留当前绑定的水位，旧请求先重核绑定，不能替换新账户的证据。
export function createUtaPositionReader(clock: Clock, monotonic: () => number, isolationMs: number) {
  type Seen = { serverThrough: number; holdUntilMono: number };
  let active: string | undefined;
  const seen = new Map<string, Seen>();
  function remember(symbol: string, observation: Seen) {
    const previous = seen.get(symbol);
    if (!previous) seen.set(symbol, { ...observation });
    else {
      previous.serverThrough = Math.max(previous.serverThrough, observation.serverThrough);
      previous.holdUntilMono = Math.max(previous.holdUntilMono, observation.holdUntilMono);
    }
  }
  function observe(binding: string, symbols: Set<string>, window: ReturnType<Clock['serverWindow']>, requestTime: number | null) {
    if (binding !== active) { active = binding; seen.clear(); }
    const stamp = { serverThrough: 0, holdUntilMono: 0 };
    if (!window || requestTime === null || requestTime > window.latest + isolationMs) {
      stamp.holdUntilMono = monotonic() + isolationMs;
      clock.invalidateClock();
    } else {
      stamp.serverThrough = Math.max(window.latest, requestTime);
      if (requestTime > window.latest) clock.invalidateClock();
    }
    // 与单次列表上限一致。超出时把旧证据合并为全户限制，不能因淘汰而放过在途的旧空仓。
    if (seen.size + symbols.size > 2000 && [...symbols].some(symbol => !seen.has(symbol))) {
      for (const [symbol, prior] of seen) if (!symbols.has(symbol) && symbol !== '*') {
        remember('*', prior);
        seen.delete(symbol);
      }
    }
    for (const symbol of symbols) remember(symbol, stamp);
  }

  return async function read({ binding, assertCurrent, get }: PositionRead) {
    const positionStart = monotonic();
    const { data, requestTime } = await get(UTA.positions, { category: BITGET_PRODUCT_TYPE });
    assertCurrent();
    const body = record(data, '统一账户持仓');
    const keys = Object.keys(body);
    const missing = keys.length === 0 || (keys.length === 1 && keys[0] === 'list' && body.list === null);
    // 固定持仓回报到达时的校时窗口。交付时再看最新实仓，不能把等待挂单或其他账户的时间算进来。
    const positionWindow = clock.serverWindow(positionStart);
    const timed = positionWindow && requestTime !== null &&
      requestTime >= positionWindow.earliest && requestTime <= positionWindow.latest;
    const held = new Set<string>();
    const confirm = () => {
      assertCurrent();
      if (active !== binding) return;
      for (const [symbol, last] of seen) {
        if (!held.has(symbol) && (!timed || positionStart < last.holdUntilMono || requestTime <= last.serverThrough)) {
          throw new ShapeError('空仓回报时间未晚于已见持仓，等待重新读取');
        }
      }
    };
    if (!missing) {
      let rows: ReturnType<typeof utaPositions>;
      try {
        rows = utaPositions(body);
        for (const row of rows) {
          if (!isZero(bitgetDecimal(row.total, '持仓数量', 'nonnegative'))) held.add(String(row.symbol));
        }
      } catch (error) {
        // 损坏的非空回报无法确定所涉及的合约，仍保留全户反证。
        if (Array.isArray(body.list) && body.list.length) observe(binding, new Set(['*']), positionWindow, requestTime);
        throw error;
      }
      if (held.size) observe(binding, held, positionWindow, requestTime);
      return { rows, confirm };
    }

    if (!timed) {
      throw new ShapeError('持仓列表缺失，持仓回报时间无法确认');
    }
    const start = monotonic();
    const reply = await get(UTA.assets, {});
    assertCurrent();
    const assetWindow = clock.serverWindow(start);
    if (!assetWindow || reply.requestTime === null || reply.requestTime < requestTime
      || reply.requestTime < assetWindow.earliest || reply.requestTime > assetWindow.latest) {
      throw new ShapeError('持仓列表缺失，空仓复核的资产时间无法确认');
    }
    const assets = record(reply.data, '统一账户资产');
    // 保证金与仓位价值必须都是明确的零，不能用净盈亏或已缓存的余额推断空仓。
    const extra = ['usdtUnrealisedPnl', 'btcUnrealizedPnl', 'positionMgnRatio'].filter(field => Object.hasOwn(assets, field));
    for (const field of ['positionValue', 'imr', 'mmr', 'unrealisedPnl', ...extra]) {
      if (!isZero(cashAmount(assets[field], `空仓复核 ${field}`))) {
        throw new ShapeError(`持仓列表缺失，统一账户 ${field} 非零，无法确认空仓`);
      }
    }
    return { rows: [], confirm };
  };
}

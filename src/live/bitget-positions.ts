import { isZero } from '../decimal.ts';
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
  let last: { binding: string; serverThrough: number; holdUntilMono: number } | undefined;
  function observe(binding: string, start: number, requestTime: number | null) {
    const previous = last?.binding === binding ? last : undefined;
    let serverThrough = previous?.serverThrough ?? 0;
    let holdUntilMono = previous?.holdUntilMono ?? 0;
    const window = clock.serverWindow(start);
    if (!window || requestTime === null || requestTime > window.latest + isolationMs) {
      holdUntilMono = Math.max(holdUntilMono, monotonic() + isolationMs);
      clock.invalidateClock();
    } else {
      serverThrough = Math.max(serverThrough, window.latest, requestTime);
      if (requestTime > window.latest) clock.invalidateClock();
    }
    last = { binding, serverThrough, holdUntilMono };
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
    const confirmEmpty = () => {
      assertCurrent();
      if (last?.binding === binding && (!timed || positionStart < last.holdUntilMono || requestTime <= last.serverThrough)) {
        throw new ShapeError('空仓回报时间未晚于已见持仓，等待重新读取');
      }
    };
    if (!missing) {
      // 先记录非空结果，再逐行验证和筛选。别的合约有仓或部分行损坏时也不能放行迟到的空仓。
      if (Array.isArray(body.list) && body.list.length) observe(binding, positionStart, requestTime);
      const rows = utaPositions(body);
      return { rows, confirm: rows.length ? assertCurrent : confirmEmpty };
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
    return { rows: [], confirm: confirmEmpty };
  };
}

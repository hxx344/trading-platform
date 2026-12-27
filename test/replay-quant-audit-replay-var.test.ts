// 离线回放引擎与 Var 标的筛选审查修复单测（P1-11、P1-12、P2-25、P2-26、P2-27、P3-30）：
// 全部使用内存/临时目录替身与独立手算真值断言，零外网请求、零真实账户。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { loadReplayDataset, recordingsDirOf } from '../src/replay/datasets.ts';
import {
  type LegMarketSnapshot,
  type ReplayStrategyInstance,
  runReplaySimulation,
} from '../src/replay/engine.ts';
import {
  isValidDepthBook,
  MAX_DECOMPRESSED_BYTES,
  parseRecordingBuffer,
  parseRecordingText,
} from '../src/replay/format.ts';
import { createBoundedRecorder } from '../src/replay/recorder.ts';
import { createReplayStrategy } from '../src/replay/strategies.ts';
import {
  DEFAULT_EXECUTION_PARAMS,
  type DualLegStrategyParams,
  REPLAY_FORMAT_VERSION,
  type ReplayEvent,
  type ReplayMeta,
} from '../src/replay/types.ts';
import {
  computePairPayback,
  DEFAULT_VAR_SCREENER_FILTERS,
  filterAndRankVarScreener,
} from '../src/var-screener/analytics.ts';
import {
  createVarScreenerFeed,
  type VarScreenerSocket,
} from '../src/var-screener/feed.ts';
import {
  parsePriceFrame,
  VAR_STATS_V2_URL,
  VAR_WS_PRICES_URL,
  type VarScreenerItem,
  type VarScreenerView,
} from '../src/var-screener/model.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

function twoLegMeta(datasetId = 'audit-replay'): ReplayMeta {
  return {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId,
    title: 'Audit Replay Dataset',
    createdAt: 1_000,
    instruments: [
      {
        venue: 'binance',
        symbol: 'BTCUSDT',
        priceStep: '0.01',
        qtyStep: '0.01',
        minQty: '0.01',
        minNotional: '5',
        contractMultiplier: '1',
        quoteCurrency: 'USDT',
      },
      {
        venue: 'okx',
        symbol: 'BTCUSDT',
        priceStep: '0.01',
        qtyStep: '0.01',
        minQty: '0.01',
        minNotional: '5',
        contractMultiplier: '1',
        quoteCurrency: 'USDT',
      },
    ],
  };
}

function defaultDualLegParams(): DualLegStrategyParams {
  return {
    legA: { venue: 'binance', symbol: 'BTCUSDT' },
    legB: { venue: 'okx', symbol: 'BTCUSDT' },
    spreadMode: 'absolute',
    direction: 'long-spread',
    anchorSpread: 0,
    openThreshold: -2,
    closeThreshold: 0,
    orderNotionalUsd: 208,
    maxPositionNotionalUsd: 500,
    minHoldMs: 0,
    cooldownMs: 0,
    stopLossBps: 0,
    useMakerLead: false,
  };
}

test('P1-11 restart_resume 的 gap.sourceTs 不受跨流 mark 污染，同腿同 recvTs 按录制 seq 保因果序，t=2510 盘口为 {bid:"102",ask:"103"}', async () => {
  const dir = makeTempDir('tp-audit-p1-11-');
  try {
    const recDir = recordingsDirOf(dir);
    const meta = twoLegMeta('p1-11');

    // 第 1 段录制：quote(sourceTs=1000, recvTs=1000) + mark(sourceTs=2000, recvTs=2000)
    const r1 = createBoundedRecorder({
      dir: recDir,
      fileName: 'resume-causal.jsonl',
      meta,
      now: () => 2_000,
    });
    assert.equal(r1.record({
      type: 'quote',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: 1_000,
      recvTs: 1_000,
      bid: '100',
      ask: '101',
    }), true);
    assert.equal(r1.record({
      type: 'mark',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: 2_000,
      recvTs: 2_000,
      markPrice: '100.5',
    }), true);
    assert.equal(r1.close(), true);

    // 第 2 段重启续录：quote(sourceTs=1500, recvTs=2500, bid='102', ask='103')，即使本机时钟 now()=2500 > 1500
    const r2 = createBoundedRecorder({
      dir: recDir,
      fileName: 'resume-causal.jsonl',
      meta,
      now: () => 2_500,
    });
    assert.equal(r2.record({
      type: 'quote',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: 1_500,
      recvTs: 2_500,
      bid: '102',
      ask: '103',
    }), true);
    assert.equal(r2.record({
      type: 'quote',
      venue: 'okx',
      symbol: 'BTCUSDT',
      sourceTs: 2_510,
      recvTs: 2_510,
      bid: '106',
      ask: '107',
    }), true);
    assert.equal(r2.record({
      type: 'quote',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: 2_600,
      recvTs: 2_600,
      bid: '104',
      ask: '105',
    }), true);
    assert.equal(r2.record({
      type: 'quote',
      venue: 'okx',
      symbol: 'BTCUSDT',
      sourceTs: 2_610,
      recvTs: 2_610,
      bid: '103',
      ask: '104',
    }), true);
    assert.equal(r2.close(), true);

    const parsed = parseRecordingBuffer(readFileSync(join(recDir, 'resume-causal.jsonl')));
    const bnEvents = parsed.events.filter(e => e.venue === 'binance');
    assert.deepEqual(
      bnEvents.map(e => ({ type: e.type, seq: e.seq })),
      [
        { type: 'quote', seq: 1 },
        { type: 'mark', seq: 2 },
        { type: 'gap', seq: 3 },
        { type: 'quote', seq: 4 },
        { type: 'quote', seq: 5 },
      ],
      '重启续录后同腿同 recvTs 须严格保持 gap#3 -> quote#4 因果序',
    );
    const resumeGap = bnEvents[2]!;
    assert.equal(resumeGap.type, 'gap');
    assert.ok(resumeGap.sourceTs <= 1_500, `gap.sourceTs (${resumeGap.sourceTs}) 不得超过恢复首帧 sourceTs (1500)`);
    assert.equal(resumeGap.sourceTs, 1_500);

    // 独立手算真值断言：
    // 1) t=2510 观察到 binance 盘口必须为 { bid: '102', ask: '103' }（绝非 null）
    // 2) t=2510 开仓买 binance @ ask=103 (qty=1)、卖 okx @ bid=106 (qty=1)；
    //    t=2600 平仓卖 binance @ bid=104、买 okx @ ask=104；
    //    零费率零滑点下毛利 = (104 - 103)*1 + (106 - 104)*1 = +3.0000 USD
    let observedAt2510: { bid: string; ask: string } | null = null;
    const probeStrategy: ReplayStrategyInstance = {
      id: 'dual-leg',
      onEvent(ev, ctx) {
        if (ev.recvTs === 2_510) {
          const leg = ctx.getLeg('binance', 'BTCUSDT');
          observedAt2510 = leg?.quote ? { bid: leg.quote.bid, ask: leg.quote.ask } : null;
          return {
            kind: 'open',
            direction: 'long-spread',
            orderNotionalUsd: 106,
            equalQty: true,
            batches: 1,
            entrySpread: -3,
            legA: { venue: 'binance', symbol: 'BTCUSDT', side: 'buy', delayMs: 0, maker: false },
            legB: { venue: 'okx', symbol: 'BTCUSDT', side: 'sell', delayMs: 0, maker: false },
          };
        }
        if (ev.recvTs === 2_610 && ev.venue === 'okx' && ctx.positions.length === 1) {
          return {
            kind: 'close',
            positionId: ctx.positions[0]!.id,
            legADelayMs: 0,
            legBDelayMs: 0,
            legAMaker: false,
            legBMaker: false,
            exitSpread: 0,
            exitReason: 'regression',
          };
        }
        return null;
      },
    };

    const strategyParams = defaultDualLegParams();
    const report = await runReplaySimulation({
      dataset: parsed,
      strategy: probeStrategy,
      execution: {
        ...DEFAULT_EXECUTION_PARAMS,
        latencyMs: 0,
        takerFeeBps: 0,
        makerFeeBps: 0,
        slippageBps: 0,
        maxQuoteAgeMs: 5_000,
        maxWindowSkewMs: 5_000,
      },
      strategyParams,
    });

    assert.deepEqual(observedAt2510, { bid: '102', ask: '103' });
    assert.equal(report.stats.rejectionsByReason.missing_quote ?? 0, 0);
    assert.equal(report.trades.length, 1);
    assert.equal(report.trades[0]!.legA.openPrice, '103.000000');
    assert.equal(report.trades[0]!.legB.openPrice, '106.000000');
    assert.equal(report.trades[0]!.netPnlUsd, 3);

    // 兼容历史已落盘文件（旧文件若已写出 gap.sourceTs=2000 > quote.sourceTs=1500，且同刻夹有跨腿事件 sourceTs=1800）
    const legacyText = [
      JSON.stringify(meta),
      JSON.stringify({ type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 1_000, recvTs: 1_000, seq: 1, bid: '100', ask: '101' }),
      JSON.stringify({ type: 'mark', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 2_000, recvTs: 2_000, seq: 2, markPrice: '100.5' }),
      JSON.stringify({ type: 'gap', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 2_000, recvTs: 2_500, seq: 3, reason: 'restart_resume' }),
      JSON.stringify({ type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: 1_800, recvTs: 2_500, seq: 1, bid: '105', ask: '106' }),
      JSON.stringify({ type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 1_500, recvTs: 2_500, seq: 4, bid: '102', ask: '103' }),
      JSON.stringify({ type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: 2_510, recvTs: 2_510, seq: 2, bid: '106', ask: '107' }),
    ].join('\n');
    const parsedLegacy = parseRecordingText(legacyText);
    const legacyBnAt2500 = parsedLegacy.events.filter(e => e.venue === 'binance' && e.recvTs === 2_500);
    assert.deepEqual(legacyBnAt2500.map(e => e.type), ['gap', 'quote']);

    // 引擎直接防御：即使外部直接传入未重排 [quote#4(2500), gap#3(2500)]，applyEvent('gap') 亦不得抹除 seq 更大的新盘口
    let directBookAt2510: { bid: string; ask: string } | null = null;
    const directEvents: ReplayEvent[] = [
      { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 1_500, recvTs: 2_500, seq: 4, bid: '102', ask: '103' },
      { type: 'gap', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 2_000, recvTs: 2_500, seq: 3, reason: 'restart_resume' },
      { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: 2_510, recvTs: 2_510, seq: 1, bid: '106', ask: '107' },
    ];
    await runReplaySimulation({
      dataset: {
        meta,
        events: directEvents,
        malformedLines: 0,
        duplicateDropped: 0,
        outOfOrderDropped: 0,
        sourceFormat: 'tp-rec-v1',
        truncated: false,
      },
      strategy: {
        id: 'dual-leg',
        onEvent(ev, ctx) {
          if (ev.recvTs === 2_510) {
            const snap: LegMarketSnapshot | null = ctx.getLeg('binance', 'BTCUSDT');
            directBookAt2510 = snap?.quote ? { bid: snap.quote.bid, ask: snap.quote.ask } : null;
          }
          return null;
        },
      },
      execution: DEFAULT_EXECUTION_PARAMS,
      strategyParams,
    });
    assert.deepEqual(directBookAt2510, { bid: '102', ask: '103' });
  } finally {
    removeTempDir(dir);
  }
});

test('P2-25 采用 L2 depth 前校验 bids 严格降序、asks 严格升序与顶档不倒挂，违背记 crossed_book 绝不产生负滑点假收益', async () => {
  assert.equal(
    isValidDepthBook(
      [{ price: '100.00', qty: '5' }, { price: '99.90', qty: '5' }],
      [{ price: '100.10', qty: '5' }, { price: '100.20', qty: '5' }],
    ),
    true,
  );
  // 顶档倒挂 (105 >= 90)
  assert.equal(
    isValidDepthBook(
      [{ price: '105', qty: '10' }],
      [{ price: '90', qty: '10' }],
    ),
    false,
  );
  // 顶档相等 (100 >= 100)
  assert.equal(
    isValidDepthBook(
      [{ price: '100', qty: '10' }],
      [{ price: '100', qty: '10' }],
    ),
    false,
  );
  // bids 非降序 (99.90 -> 100.00)
  assert.equal(
    isValidDepthBook(
      [{ price: '99.90', qty: '5' }, { price: '100.00', qty: '5' }],
      [{ price: '101.00', qty: '5' }, { price: '101.10', qty: '5' }],
    ),
    false,
  );
  // asks 非升序 (101.20 -> 101.10)
  assert.equal(
    isValidDepthBook(
      [{ price: '100.00', qty: '5' }, { price: '99.90', qty: '5' }],
      [{ price: '101.20', qty: '5' }, { price: '101.10', qty: '5' }],
    ),
    false,
  );

  const meta = twoLegMeta('p2-25');
  const params = defaultDualLegParams();

  // 场景 A（42.md 样例：L1 quote 100/101 后到达倒挂 depth(bid=105, ask=90)，随后对侧报价触发策略评估）：
  // 旧代码按 90 买入 2 份产生 slippageUsd = -22、netPnlUsd = +22；修复后在信号窗口即拒单 crossed_book = 1、0 成交。
  const signalCrossedEvents: ReplayEvent[] = [
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 1_000, recvTs: 1_000, seq: 1, bid: '100', ask: '101', bidQty: '10', askQty: '10' },
    {
      type: 'depth',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: 1_010,
      recvTs: 1_010,
      seq: 2,
      bids: [{ price: '105', qty: '10' }],
      asks: [{ price: '90', qty: '10' }],
    },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: 1_020, recvTs: 1_020, seq: 1, bid: '104', ask: '105', bidQty: '10', askQty: '10' },
  ];

  const reportSignalCrossed = await runReplaySimulation({
    dataset: {
      meta,
      events: signalCrossedEvents,
      malformedLines: 0,
      duplicateDropped: 0,
      outOfOrderDropped: 0,
      sourceFormat: 'tp-rec-v1',
      truncated: false,
    },
    strategy: createReplayStrategy('dual-leg', params),
    execution: {
      ...DEFAULT_EXECUTION_PARAMS,
      latencyMs: 50,
      takerFeeBps: 0,
      makerFeeBps: 0,
      slippageBps: 0,
    },
    strategyParams: params,
  });

  assert.equal(reportSignalCrossed.trades.length, 0, '倒挂 L2 depth 不得成交');
  assert.equal(reportSignalCrossed.stats.slippageUsd, 0, '不得产生 -22 虚假负滑点');
  assert.equal(reportSignalCrossed.stats.netPnlUsd, 0, '不得产生 +22 虚假正收益');
  assert.equal(reportSignalCrossed.stats.rejectionsByReason.crossed_book, 1);

  // 场景 B（延迟窗口 (t, dueAt] 内到达倒挂 depth）：
  // t=1000 双腿信号正常排入 dueAt=1050，t=1020 binance 到达倒挂 depth(105/90)；
  // t=1050 结算时 binance 腿必须因 crossed_book 拒单（qty='0'，不以 90 成交），仅对侧 okx 按 #254 独立成交留残仓。
  const latencyCrossedEvents: ReplayEvent[] = [
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 1_000, recvTs: 1_000, seq: 1, bid: '100', ask: '101', bidQty: '10', askQty: '10' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: 1_000, recvTs: 1_000, seq: 1, bid: '104', ask: '105', bidQty: '10', askQty: '10' },
    {
      type: 'depth',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: 1_020,
      recvTs: 1_020,
      seq: 2,
      bids: [{ price: '105', qty: '10' }],
      asks: [{ price: '90', qty: '10' }],
    },
    { type: 'mark', venue: 'okx', symbol: 'BTCUSDT', sourceTs: 1_100, recvTs: 1_100, seq: 2, markPrice: '104.5' },
  ];

  const reportLatency = await runReplaySimulation({
    dataset: {
      meta,
      events: latencyCrossedEvents,
      malformedLines: 0,
      duplicateDropped: 0,
      outOfOrderDropped: 0,
      sourceFormat: 'tp-rec-v1',
      truncated: false,
    },
    strategy: createReplayStrategy('dual-leg', params),
    execution: {
      ...DEFAULT_EXECUTION_PARAMS,
      latencyMs: 50,
      takerFeeBps: 0,
      makerFeeBps: 0,
      slippageBps: 0,
    },
    strategyParams: params,
  });

  assert.equal(reportLatency.stats.rejectionsByReason.crossed_book, 1);
  assert.equal(reportLatency.trades.length, 1);
  assert.equal(reportLatency.trades[0]!.legA.qty, '0', '倒挂 depth 所在的 binance 买入腿必须拒单未成交');
  assert.equal(reportLatency.trades[0]!.partialFill?.filledLeg, 'legB');
  assert.equal(reportLatency.stats.slippageUsd, 0, '不得按倒挂价 90 产生 -22 负滑点');

  // 场景 C（信号时刻已存在档位乱序 L2 depth：顶档 100 < 101 未倒挂，但 asks 第 2 档 95 < 101 乱序）：
  const unsortedAtSignalEvents: ReplayEvent[] = [
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: 1_000, recvTs: 1_000, seq: 1, bid: '100', ask: '101', bidQty: '10', askQty: '10' },
    {
      type: 'depth',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: 1_000,
      recvTs: 1_000,
      seq: 2,
      bids: [{ price: '100', qty: '1' }, { price: '99.5', qty: '10' }],
      asks: [{ price: '101', qty: '1' }, { price: '95', qty: '10' }],
    },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: 1_000, recvTs: 1_000, seq: 1, bid: '104', ask: '105', bidQty: '10', askQty: '10' },
  ];
  const reportUnsorted = await runReplaySimulation({
    dataset: {
      meta,
      events: unsortedAtSignalEvents,
      malformedLines: 0,
      duplicateDropped: 0,
      outOfOrderDropped: 0,
      sourceFormat: 'tp-rec-v1',
      truncated: false,
    },
    strategy: createReplayStrategy('dual-leg', params),
    execution: {
      ...DEFAULT_EXECUTION_PARAMS,
      latencyMs: 0,
      takerFeeBps: 0,
      makerFeeBps: 0,
      slippageBps: 0,
    },
    strategyParams: params,
  });
  assert.equal(reportUnsorted.trades.length, 0, '乱序 L2 depth 在信号窗口即应拒单');
  assert.equal(reportUnsorted.stats.rejectionsByReason.crossed_book, 1);
});

test('P2-26 统一 .jsonl.gz 未压缩字节上限：写入封顶、重启续录与 loadReplayDataset 三处一致不抛 400', () => {
  const dir = makeTempDir('tp-audit-p2-26-');
  try {
    const recDir = recordingsDirOf(dir);
    const meta = twoLegMeta('p2-26');

    // 1. 小配额边界（maxFileBytes=2048 -> maxPlainBytes=16384）：写满至触发配额封顶后重启续录不得因旧版 4x (8192) 上限失败降级
    const small1 = createBoundedRecorder({
      dir: recDir,
      fileName: 'small-cap.jsonl.gz',
      meta,
      maxFileBytes: 2_048,
    });
    for (let i = 0; i < 200; i++) {
      small1.record({
        type: 'quote',
        venue: 'binance',
        symbol: 'BTCUSDT',
        sourceTs: 1_000 + i,
        recvTs: 1_000 + i,
        bid: '100.00',
        ask: '100.05',
      });
    }
    assert.ok(small1.stats().droppedQuota > 0, '须触达未压缩字节配额上限');
    assert.equal(small1.close(), true);
    assert.equal(small1.stats().degradedReason, null);

    const small2 = createBoundedRecorder({
      dir: recDir,
      fileName: 'small-cap.jsonl.gz',
      meta,
      maxFileBytes: 2_048,
    });
    assert.equal(small2.stats().degradedReason, null, '重启续录解压上限须与写入上限一致，不得降级');
    assert.equal(small2.close(), true);

    // 2. 默认 16 MiB 下连续写入 29 万条报价（原文 > 32 MiB MAX_DECOMPRESSED_BYTES，压缩后 ~2.5 MiB <= 16 MiB）：
    //    录制器在 MAX_DECOMPRESSED_BYTES 处封顶且 close() === true，重启续录与 loadReplayDataset 均成功。
    const full1 = createBoundedRecorder({
      dir: recDir,
      fileName: 'large-290k.jsonl.gz',
      meta,
    });
    let accepted = 0;
    for (let i = 0; i < 290_000; i++) {
      const ok = full1.record({
        type: 'quote',
        venue: 'binance',
        symbol: 'BTCUSDT',
        sourceTs: 10_000 + i,
        recvTs: 10_000 + i,
        bid: '100.00',
        ask: '100.05',
      });
      if (ok) accepted++;
    }
    assert.ok(accepted > 200_000 && accepted < 290_000, `应在 32 MiB 原文上限封顶（实际接收 ${accepted} 条）`);
    assert.equal(full1.stats().droppedQuota, 290_000 - accepted);
    assert.equal(full1.close(), true);
    assert.equal(full1.stats().degradedReason, null);
    assert.ok(full1.stats().fileBytes > 0 && full1.stats().fileBytes <= 16 * 1024 * 1024);

    // 验证重启续录不会超过解压上限而降级
    const full2 = createBoundedRecorder({
      dir: recDir,
      fileName: 'large-290k.jsonl.gz',
      meta,
    });
    assert.equal(full2.stats().degradedReason, null);
    assert.equal(full2.close(), true);

    // 验证 loadReplayDataset 使用相同 MAX_DECOMPRESSED_BYTES (32 MiB) 正常加载，绝不抛 400 invalid_dataset_format
    assert.equal(MAX_DECOMPRESSED_BYTES, 32 * 1024 * 1024);
    const loaded = loadReplayDataset(dir, 'large-290k.jsonl.gz');
    assert.equal(loaded.parsed.events.length, 200_000);
    assert.equal(loaded.parsed.truncated, true);
  } finally {
    removeTempDir(dir);
  }
});

class MiniFakeSocket implements VarScreenerSocket {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listeners: Record<string, ((event: any) => void)[]> = {};
  sent: string[] = [];
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addEventListener(type: string, listener: (event: any) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  emit(type: string, event: unknown = {}): void {
    for (const fn of this.listeners[type] ?? []) fn(event);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
}

test('P1-12 parsePriceFrame 拒绝 >+60s 未来时间戳与非法时间戳 tick 帧（不回退 receivedAt 伪造 live 实时价）', async t => {
  const T0 = Date.parse('2026-12-02T08:00:00Z');

  // 1. 纯函数级断言
  const valid2s = parsePriceFrame({
    channel: 'instrument_price:P-BTC-USDC-3600',
    pricing: { price: '98000', underlying_price: '97990', timestamp: new Date(T0 + 2_000).toISOString() },
  }, T0);
  assert.equal(valid2s?.kind, 'tick');
  assert.equal(valid2s?.at, T0 + 2_000);

  // +10s 在 parseVarTimestamp (+60s) 容差内返回 at=T0+10s，交由下游 feed +5s 门控拦截为 pending
  const ahead10s = parsePriceFrame({
    channel: 'instrument_price:P-BTC-USDC-3600',
    pricing: { price: '98100', timestamp: new Date(T0 + 10_000).toISOString() },
  }, T0);
  assert.equal(ahead10s?.kind, 'tick');
  assert.equal(ahead10s?.at, T0 + 10_000);

  // +65s、无时区、非法格式在 parseVarTimestamp 返回 null 时必须直接丢弃 tick 帧，绝不 ?? receivedAt
  const ahead65s = parsePriceFrame({
    channel: 'instrument_price:P-BTC-USDC-3600',
    pricing: { price: '99999', timestamp: new Date(T0 + 65_000).toISOString() },
  }, T0);
  assert.equal(ahead65s, null, '超前 +65s 的 tick 帧必须直接丢弃');

  const malformedTs = parsePriceFrame({
    channel: 'instrument_price:P-BTC-USDC-3600',
    pricing: { price: '99999', timestamp: 'not-a-timestamp' },
  }, T0);
  assert.equal(malformedTs, null, '非法时间戳 tick 帧必须直接丢弃');

  const noTzTs = parsePriceFrame({
    channel: 'instrument_price:P-BTC-USDC-3600',
    pricing: { price: '99999', timestamp: '2026-12-02T08:00:00' },
  }, T0);
  assert.equal(noTzTs, null, '缺失时区后缀的 tick 帧必须直接丢弃');

  // heartbeat 心跳帧与行情可用性分离（L228），仍保持心跳时间兜底
  const hb = parsePriceFrame({ type: 'heartbeat', timestamp: 'not-a-timestamp' }, T0);
  assert.deepEqual(hb, { kind: 'heartbeat', at: T0 });

  // 2. Feed + directory() 端到端断言：+10s、+65s、"not-a-timestamp" 均不得使 livePrice 变为 'live'
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const sockets: MiniFakeSocket[] = [];
  const feed = createVarScreenerFeed({
    fetchImpl: async (url: string) => {
      if (url === VAR_STATS_V2_URL) {
        return new Response(JSON.stringify({
          listings: [
            {
              ticker: 'BTC-PERP',
              contract_type: 'perpetual',
              name: 'Bitcoin',
              mark_price: '95000',
              volume_24h: '1000000',
              open_interest: { long_open_interest: '500000', short_open_interest: '500000' },
              funding: { next: { annualized_rate: '0.05' }, interval_seconds: 3600 },
              base_spread_bps: '2',
              quotes: {
                updated_at: new Date(T0 - 5_000).toISOString(),
                base: { bid: '94990', ask: '95010' },
                size_1k: { bid: '94990', ask: '95010' },
                size_100k: { bid: '94980', ask: '95020' },
              },
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 200 });
    },
    connect: (url: string) => {
      const s = new MiniFakeSocket(url);
      sockets.push(s);
      return s;
    },
    externalFundingFallback: false,
    log: () => {},
  });
  t.after(() => {
    feed.close();
    mock.timers.reset();
  });
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

  sockets[0]!.emit('open');
  sockets[0]!.emit('message', { data: JSON.stringify([['BTC', 'open']]) });

  // 唤醒 /prices WS
  feed.view();
  const priceSock = sockets.find(s => s.url === VAR_WS_PRICES_URL)!;
  assert.ok(priceSock);
  priceSock.emit('open');
  for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));

  for (const badTs of [
    new Date(T0 + 10_000).toISOString(),
    new Date(T0 + 65_000).toISOString(),
    'not-a-timestamp',
  ]) {
    priceSock.emit('message', {
      data: JSON.stringify({
        channel: 'instrument_price:P-BTC-USDC-3600',
        pricing: { price: '99999', underlying_price: '99990', timestamp: badTs },
      }),
    });
    const item = feed.view().items.find(x => x.symbol === 'BTC')!;
    assert.equal(item.livePrice.state, 'pending', `异常时间戳 ${badTs} 不得伪造为 state='live'`);
    const dirSnap = feed.directory();
    assert.equal(dirSnap?.rows[0]?.livePrice.state, 'pending', `异常时间戳 ${badTs} 不得将原生跨所目录 livePrice 置为 live`);
    assert.equal(dirSnap?.rows[0]?.livePrice.markPrice, null);
  }

  // 合法新鲜帧 (+1s) 正常进入 live
  priceSock.emit('message', {
    data: JSON.stringify({
      channel: 'instrument_price:P-BTC-USDC-3600',
      pricing: { price: '95123', underlying_price: '95120', timestamp: new Date(T0 + 1_000).toISOString() },
    }),
  });
  const liveItem = feed.view().items.find(x => x.symbol === 'BTC')!;
  assert.equal(liveItem.livePrice.state, 'live');
  assert.equal(liveItem.livePrice.markPrice, 95_123);
});

test('P2-27 Taker 模式下 maxPaybackDays 筛选严格要求 pb.complete === true，拒绝缺失外所成本的下界误命中', () => {
  const T0 = Date.parse('2026-12-02T09:00:00Z');

  const baseItem = (symbol: string, overrides: Partial<VarScreenerItem>): VarScreenerItem => ({
    ticker: `${symbol}-PERP`,
    symbol,
    name: symbol,
    contractType: 'perpetual',
    category: 'crypto',
    markPrice: 100,
    volume24hUsd: 1_000_000,
    longOiUsd: 50_000,
    shortOiUsd: 50_000,
    totalOiUsd: 100_000,
    fundingAnnualized: 0,
    fundingIntervalS: 3600,
    spreadBaseBps: 1,
    spread1kBps: 1,
    spread100kBps: 2,
    quoteUpdatedAt: T0 - 5_000,
    marketStatus: 'open',
    quoteStale: false,
    oiMedian24h: 100_000,
    spreadBaseMedian24h: 1,
    spread1kMedian24h: 1,
    spread100kMedian24h: 2,
    historySamples: 30,
    watched: false,
    livePrice: {
      state: 'idle',
      markPrice: null,
      indexPrice: null,
      at: null,
      receivedAt: null,
      driftBps: null,
    },
    externalFunding: [],
    ...overrides,
  });

  // 独立手算真值（42.md 样例）：
  // varSpread = 1 bp, gap = 10%/yr (0.10), 缺外所点差与费率：
  // hours = 1 * 0.876 / 0.10 = 8.76 h -> days = 8.76 / 24 = 0.365 d，complete = false
  const incompleteExt = {
    venue: 'binance' as const,
    symbol: 'INCOMPUSDT',
    annualized: 0.10,
    rate: 0.10 / 1095,
    intervalHours: 8,
    nextAt: T0 + 3_600_000,
    spreadBps: null,
    takerFeeBps: null,
  };
  const pbIncomplete = computePairPayback(1, 0, incompleteExt, null, 'current', 'taker');
  assert.ok(pbIncomplete);
  assert.equal(pbIncomplete.complete, false);
  assert.equal(pbIncomplete.hours, 8.76);
  assert.equal(pbIncomplete.days, 0.365);

  // 完整成本外所：varSpread=1 bp, extSpread=2 bp, extTakerFee=4 bp -> totalCost = 1 + 2 + 2*4 = 11 bp；
  // gap = 50%/yr (0.50) -> hours = 11 * 0.876 / 0.50 = 19.272 h -> days = 19.272 / 24 = 0.803 d <= 1 d，complete = true
  const completeExt = {
    venue: 'bybit' as const,
    symbol: 'MIXEDUSDT',
    annualized: 0.50,
    rate: 0.50 / 1095,
    intervalHours: 8,
    nextAt: T0 + 3_600_000,
    spreadBps: 2,
    takerFeeBps: 4,
  };
  const pbComplete = computePairPayback(1, 0, completeExt, null, 'current', 'taker');
  assert.ok(pbComplete);
  assert.equal(pbComplete.complete, true);
  assert.equal(pbComplete.totalCostBps, 11);
  assert.equal(pbComplete.hours, 19.272);
  assert.ok(pbComplete.days !== null && Math.abs(pbComplete.days - 0.803) < 1e-12);

  const items = [
    baseItem('INCOMP', { externalFunding: [incompleteExt] }),
    baseItem('MIXED', { externalFunding: [{ ...incompleteExt, symbol: 'MIXEDUSDT' }, completeExt] }),
  ];
  const view: VarScreenerView = {
    rest: { at: T0, error: null, staleAfterMs: 90_000, stale: false },
    marketStatusWs: {
      state: 'open',
      since: T0 - 60_000,
      lastMessageAt: T0,
      reconnects: 0,
      knownCount: items.length,
      openCount: items.length,
      closedCount: 0,
    },
    pricesWs: {
      active: false,
      state: 'closed',
      since: T0 - 30_000,
      lastTickAt: null,
      reconnects: 0,
      watching: [],
      confirmedCount: 0,
      unsupportedCount: 0,
      limit: 20,
    },
    history: { windowHours: 2.5, totalSnapshots: 30, oldestAt: T0 - 9_000_000 },
    externalFunding: { source: 'public_rest', updatedAt: T0, matchedSymbols: 2, venues: [] },
    platform: {
      totalVolume24hUsd: 1_000_000,
      cumulativeVolumeUsd: 50_000_000,
      tvlUsd: 10_000_000,
      totalOpenInterestUsd: 5_000_000,
      numMarkets: items.length,
    },
    items,
  };

  // 1) Taker 模式 + maxPaybackDays = 1：仅含下界 0.365d (complete=false) 的 INCOMP 必须被过滤；
  //    MIXED 仅保留完整成本的 bybit (0.803d, complete=true) 作为焦点外所
  const takerFiltered = filterAndRankVarScreener(view, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    maxOiUsd: null,
    maxSpreadBps: null,
    extExecMode: 'taker',
    maxPaybackDays: 1,
    sort: 'paybackAsc',
  }, T0, null);
  assert.deepEqual(takerFiltered.rows.map(r => r.item.symbol), ['MIXED']);
  assert.equal(takerFiltered.rows[0]!.focusVenue, 'bybit');
  assert.equal(takerFiltered.rows[0]!.focusPayback?.complete, true);
  assert.ok(
    takerFiltered.rows[0]!.focusPayback?.days !== null
    && takerFiltered.rows[0]!.focusPayback?.days !== undefined
    && Math.abs(takerFiltered.rows[0]!.focusPayback.days - 0.803) < 1e-12,
  );

  // 2) Maker 0 费模式 (extExecMode='maker') 下 totalCost = varSpreadBps = 1 bp 本身即为完整成本 (complete=true)，允许命中 <= 1 天
  const makerFiltered = filterAndRankVarScreener(view, {
    ...DEFAULT_VAR_SCREENER_FILTERS,
    maxOiUsd: null,
    maxSpreadBps: null,
    extExecMode: 'maker',
    maxPaybackDays: 1,
    sort: 'paybackAsc',
  }, T0, null);
  assert.deepEqual(makerFiltered.rows.map(r => r.item.symbol).sort(), ['INCOMP', 'MIXED']);
});

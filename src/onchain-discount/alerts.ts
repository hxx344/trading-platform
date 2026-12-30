// Top 100 链上折价与「砸盘 vs 超发」飞书 Card 2.0 告警引擎（docs/onchain-discount.md）。
// - 复用 Layer 0 公共迟滞状态机 src/core/alert-hysteresis.ts（L228：缺数/过期/缺证绝不误恢复）；
// - 支持归因升级突破冷却（例如 dump -> mint_and_dump / overmint 立即发红卡）；
// - 默认关闭（enabled: false），须由用户在页面保存启用。
import { ContractError, exactKeys } from '../contracts.ts';
import {
  createAlertHysteresis,
  type AlertHysteresis,
} from '../core/alert-hysteresis.ts';
import {
  buildFeishuCard,
  cardColumns,
  cardDivider,
  cardMetric,
  cardText,
  formatFeishuStamp,
  type FeishuCard,
  type FeishuCardTemplate,
  type FeishuTextColor,
} from '../service/feishu-card.ts';
import {
  ALERTABLE_VERDICTS,
  ASSET_CATEGORY_LABELS,
  CHAIN_CONFIGS,
  ONCHAIN_DISCOUNT_SNAPSHOT_STALE_MS,
  VERDICT_LABELS,
  VERDICT_SEVERITY_RANK,
  shortAddress,
} from './contracts.ts';
import type { OnchainDiscountStore, PersistedAlertState } from './store.ts';
import type {
  AttributionVerdict,
  OnchainDiscountAlertConfig,
  OnchainDiscountAlertsView,
  OnchainDiscountSnapshotRow,
  OnchainDiscountTarget,
} from './types.ts';

export type OnchainDiscountNotifyFn = (
  text: string,
  card?: FeishuCard,
  eventKeys?: readonly string[],
) => boolean;

export interface OnchainDiscountAlertEngineOptions {
  readonly store: OnchainDiscountStore | null;
  readonly storageError?: string | null;
  readonly robotName?: string | null;
  readonly outboxAvailable?: boolean;
  readonly notify?: OnchainDiscountNotifyFn;
  readonly sendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  readonly clock?: () => number;
  readonly log?: (line: string) => void;
}

function fmtUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(2)}`;
}

function fmtPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value >= 100) return `$${value.toFixed(2)}`;
  if (value >= 1) return `$${value.toFixed(4)}`;
  return `$${value.toPrecision(5)}`;
}

function fmtPct(value: number | null, signed = false): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const prefix = signed && value > 0 ? '+' : '';
  return `${prefix}${value.toFixed(2)}%`;
}

export function parseAlertConfigBody(raw: unknown): OnchainDiscountAlertConfig {
  const body = exactKeys(
    raw,
    [
      'enabled',
      'minDiscountPct',
      'recoverDiscountPct',
      'minLiquidityUsd',
      'overmintSupplyJumpPct',
      'alertVerdicts',
      'cooldownMinutes',
      'includeStablecoins',
      'notifyRecovery',
    ],
  );
  if (typeof body.enabled !== 'boolean') {
    throw new ContractError(400, 'invalid_input', 'enabled 须为布尔值');
  }
  if (typeof body.minDiscountPct !== 'number' || !Number.isFinite(body.minDiscountPct) || body.minDiscountPct < 0.5 || body.minDiscountPct > 95) {
    throw new ContractError(400, 'invalid_input', '折价触发阈值须在 0.5%–95% 之间');
  }
  if (typeof body.recoverDiscountPct !== 'number' || !Number.isFinite(body.recoverDiscountPct) || body.recoverDiscountPct < 0 || body.recoverDiscountPct >= body.minDiscountPct) {
    throw new ContractError(400, 'invalid_input', '折价恢复阈值须为非负数且严格小于触发阈值');
  }
  if (typeof body.minLiquidityUsd !== 'number' || !Number.isFinite(body.minLiquidityUsd) || body.minLiquidityUsd < 0 || body.minLiquidityUsd > 100_000_000) {
    throw new ContractError(400, 'invalid_input', '最低流动性门槛须在 0–100,000,000 USD 之间');
  }
  if (typeof body.overmintSupplyJumpPct !== 'number' || !Number.isFinite(body.overmintSupplyJumpPct) || body.overmintSupplyJumpPct < 0.5 || body.overmintSupplyJumpPct > 500) {
    throw new ContractError(400, 'invalid_input', '超发 1h 增幅阈值须在 0.5%–500% 之间');
  }
  if (typeof body.cooldownMinutes !== 'number' || !Number.isInteger(body.cooldownMinutes) || body.cooldownMinutes < 1 || body.cooldownMinutes > 1440) {
    throw new ContractError(400, 'invalid_input', '提醒冷却时间须为 1–1440 分钟的整数');
  }
  if (typeof body.includeStablecoins !== 'boolean' || typeof body.notifyRecovery !== 'boolean') {
    throw new ContractError(400, 'invalid_input', 'includeStablecoins 与 notifyRecovery 须为布尔值');
  }
  if (!Array.isArray(body.alertVerdicts) || body.alertVerdicts.length === 0) {
    throw new ContractError(400, 'invalid_input', '请至少选择一种需要告警的归因类别');
  }
  const uniqueVerdicts: Exclude<AttributionVerdict, 'normal'>[] = [];
  for (const item of body.alertVerdicts) {
    if (typeof item !== 'string' || !(ALERTABLE_VERDICTS as readonly string[]).includes(item)) {
      throw new ContractError(400, 'invalid_input', `不支持的告警归因类别：${String(item)}`);
    }
    const v = item as Exclude<AttributionVerdict, 'normal'>;
    if (!uniqueVerdicts.includes(v)) uniqueVerdicts.push(v);
  }
  return {
    enabled: body.enabled,
    minDiscountPct: Math.round(body.minDiscountPct * 100) / 100,
    recoverDiscountPct: Math.round(body.recoverDiscountPct * 100) / 100,
    minLiquidityUsd: Math.round(body.minLiquidityUsd),
    overmintSupplyJumpPct: Math.round(body.overmintSupplyJumpPct * 100) / 100,
    alertVerdicts: uniqueVerdicts,
    cooldownMinutes: body.cooldownMinutes,
    includeStablecoins: body.includeStablecoins,
    notifyRecovery: body.notifyRecovery,
  };
}

function alertTemplateFor(
  kind: 'triggered' | 'upgraded' | 'reminded' | 'recovered',
  verdict: AttributionVerdict,
  discountPct: number | null,
): { template: FeishuCardTemplate; color: FeishuTextColor } {
  if (kind === 'recovered') return { template: 'green', color: 'green' };
  if (
    verdict === 'overmint'
    || verdict === 'mint_and_dump'
    || verdict === 'rate_anomaly'
    || (discountPct !== null && discountPct >= 10)
  ) {
    return { template: 'red', color: 'red' };
  }
  return { template: 'orange', color: 'orange' };
}

export function buildOnchainDiscountAlertCard(params: {
  target: OnchainDiscountTarget;
  snapshot: OnchainDiscountSnapshotRow;
  kind: 'triggered' | 'upgraded' | 'reminded' | 'recovered';
  previousVerdict?: AttributionVerdict | null;
  nowMs: number;
}): { title: string; text: string; card: FeishuCard } {
  const { target, snapshot, kind, previousVerdict, nowMs } = params;
  const chainName = CHAIN_CONFIGS[target.chainId].short;
  const verdictLabel = VERDICT_LABELS[snapshot.verdict];
  const { template, color } = alertTemplateFor(kind, snapshot.verdict, snapshot.discountPct);

  const prefix = kind === 'recovered'
    ? '【链上折价已恢复】'
    : kind === 'upgraded'
      ? `【链上折价风险升级·${verdictLabel}】`
      : kind === 'reminded'
        ? `【链上折价持续·${verdictLabel}】`
        : `【链上折价告警·${verdictLabel}】`;

  const title = `${prefix} ${target.tokenSymbol} (${chainName}) vs ${target.anchorSymbol}`;
  const subtitle = `${ASSET_CATEGORY_LABELS[target.category]}${target.protocol ? ` · ${target.protocol}` : ''} · ${formatFeishuStamp(nowMs)}`;
  const upgradeNote = kind === 'upgraded' && previousVerdict
    ? `归因升级：${VERDICT_LABELS[previousVerdict]} → ${verdictLabel}`
    : null;

  const elements: unknown[] = [
    cardColumns([
      cardMetric('链上折价', fmtPct(snapshot.discountPct), {
        color: kind === 'recovered' ? 'green' : color,
        sub: `链上 ${fmtPrice(snapshot.onchainPriceUsd)} / 锚价 ${fmtPrice(snapshot.fairPriceUsd)}`,
      }),
      cardMetric('1h / 24h 供给变化', `${fmtPct(snapshot.supplyDelta1hPct, true)} / ${fmtPct(snapshot.supplyDelta24hPct, true)}`, {
        color: (snapshot.supplyDelta1hPct ?? 0) >= 1 ? 'red' : 'default',
        sub: `1h Mint: ${fmtUsd(snapshot.mintUsd1h)}`,
      }),
      cardMetric('DEX 深度 / 1h 卖压', fmtUsd(snapshot.totalLiquidityUsd), {
        sub: snapshot.sellPressureH1 !== null
          ? `1h 卖单 ${(snapshot.sellPressureH1 * 100).toFixed(0)}% · 放量 ${snapshot.volumeSpikeRatio ?? '—'}x`
          : `1h 成交 ${fmtUsd(snapshot.volumeH1Usd)}`,
      }),
    ]),
    cardDivider(),
    cardText(`归因结论：${snapshot.summary}`, 'normal', kind === 'recovered' ? 'green' : color),
  ];

  if (upgradeNote) {
    elements.push(cardText(upgradeNote, 'normal', 'red'));
  }
  if (snapshot.evidence.reasons.length > 0) {
    elements.push(cardText(`核心证据：${snapshot.evidence.reasons.join('；')}`, 'notation', 'default'));
  }
  if (snapshot.evidence.missingEvidence.length > 0) {
    elements.push(cardText(`待核实项：${snapshot.evidence.missingEvidence.join('；')}`, 'notation', 'grey'));
  }
  elements.push(
    cardText(
      `合约：${shortAddress(target.tokenAddress, 8, 6)} · 现货锚：${snapshot.spotQuorum} · Mint 扫描：${snapshot.evidence.mintStatus}`,
      'notation',
      'grey',
    ),
  );

  const summary = `${title}｜折价 ${fmtPct(snapshot.discountPct)}｜1h供给 ${fmtPct(snapshot.supplyDelta1hPct, true)}｜${snapshot.summary}`;
  const card = buildFeishuCard({
    template,
    title,
    subtitle,
    summary,
    elements,
  });
  return { title, text: summary, card };
}

export function createOnchainDiscountAlertEngine(options: OnchainDiscountAlertEngineOptions) {
  const { store, notify, sendTest } = options;
  const clock = options.clock ?? Date.now;
  const log = options.log ?? (() => undefined);

  let config: OnchainDiscountAlertConfig = store ? store.getAlertConfig() : {
    enabled: false,
    minDiscountPct: 3.0,
    recoverDiscountPct: 1.5,
    minLiquidityUsd: 100_000,
    overmintSupplyJumpPct: 5.0,
    alertVerdicts: ['overmint', 'mint_and_dump', 'rate_anomaly', 'dump'],
    cooldownMinutes: 30,
    includeStablecoins: false,
    notifyRecovery: true,
  };

  interface Entry {
    hysteresis: AlertHysteresis;
    lastVerdict: AttributionVerdict;
    lastAlertedVerdict: AttributionVerdict | null;
  }

  const entries = new Map<string, Entry>();

  function buildHysteresis(cfg: OnchainDiscountAlertConfig, initial?: PersistedAlertState['hysteresis'] | null): AlertHysteresis {
    return createAlertHysteresis(
      {
        direction: 'above',
        triggerThreshold: cfg.minDiscountPct,
        recoverThreshold: cfg.recoverDiscountPct,
        minConsecutiveHits: 1,
        minRecoverConsecutiveHits: 2,
        cooldownMs: cfg.cooldownMinutes * 60_000,
        maxSnapshotAgeMs: ONCHAIN_DISCOUNT_SNAPSHOT_STALE_MS,
      },
      initial ?? null,
    );
  }

  // 启动时恢复已持久化的迟滞状态（保留活跃告警与冷却时间）
  if (store) {
    for (const [targetId, persisted] of store.loadAlertStates()) {
      entries.set(targetId, {
        hysteresis: buildHysteresis(config, persisted.hysteresis),
        lastVerdict: persisted.lastVerdict,
        lastAlertedVerdict: persisted.lastAlertedVerdict,
      });
    }
  }

  function getOrCreateEntry(targetId: string): Entry {
    let entry = entries.get(targetId);
    if (!entry) {
      entry = {
        hysteresis: buildHysteresis(config, null),
        lastVerdict: 'normal',
        lastAlertedVerdict: null,
      };
      entries.set(targetId, entry);
    }
    return entry;
  }

  function persistEntry(targetId: string, entry: Entry, at: number): void {
    if (!store) return;
    try {
      store.saveAlertState({
        targetId,
        hysteresis: entry.hysteresis.snapshot(),
        lastVerdict: entry.lastVerdict,
        lastAlertedVerdict: entry.lastAlertedVerdict,
        updatedAt: at,
      });
    } catch (error) {
      log(`[onchain-discount.alerts] 告警状态持久化失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function dispatchAlert(
    target: OnchainDiscountTarget,
    snapshot: OnchainDiscountSnapshotRow,
    kind: 'triggered' | 'upgraded' | 'reminded' | 'recovered',
    previousVerdict: AttributionVerdict | null,
    nowMs: number,
  ): boolean {
    const built = buildOnchainDiscountAlertCard({
      target,
      snapshot,
      kind,
      previousVerdict,
      nowMs,
    });
    const eventKey = `onchain-discount:${target.id}:${kind}:${snapshot.verdict}:${Math.floor(nowMs / 60_000)}`;
    const accepted = notify ? notify(built.text, built.card, [eventKey]) : false;
    if (store) {
      try {
        store.recordAlertHistory({
          targetId: target.id,
          tokenSymbol: target.tokenSymbol,
          anchorSymbol: target.anchorSymbol,
          chainId: target.chainId,
          kind,
          verdict: snapshot.verdict,
          discountPct: snapshot.discountPct,
          supplyDelta1hPct: snapshot.supplyDelta1hPct,
          title: built.title,
          summary: snapshot.summary,
          sentAt: nowMs,
          accepted,
        });
      } catch {
        /* best effort history logging */
      }
    }
    return accepted;
  }

  /**
   * 评估单个目标的最新快照并按迟滞、冷却与升级策略决定是否推送飞书卡片。
   */
  function evaluateSnapshot(
    target: OnchainDiscountTarget,
    snapshot: OnchainDiscountSnapshotRow,
    observedAt = clock(),
  ): { action: 'none' | 'triggered' | 'upgraded' | 'reminded' | 'recovered' | 'stale_ignored'; accepted: boolean } {
    if (!config.enabled || !target.enabled) return { action: 'none', accepted: false };
    if (target.category === 'stablecoin' && !config.includeStablecoins) return { action: 'none', accepted: false };

    const entry = getOrCreateEntry(target.id);
    const verdictAllowed = snapshot.verdict !== 'normal'
      && (config.alertVerdicts as readonly string[]).includes(snapshot.verdict);
    const supplyEmergency = (snapshot.verdict === 'overmint' || snapshot.verdict === 'rate_anomaly') && verdictAllowed;

    const hasReliableSpot = snapshot.spotQuorum !== 'unavailable' && snapshot.spotQuorum !== 'coingecko_fallback';
    const hasValidPriceData = snapshot.fairPriceUsd !== null
      && snapshot.onchainPriceUsd !== null
      && snapshot.discountPct !== null
      && hasReliableSpot;

    // L228：断源、缺价或快照过期时强制传入 sourceAvailable: false / value: null，绝不误清活跃告警或误发恢复
    if (!hasValidPriceData && !supplyEmergency) {
      const res = entry.hysteresis.evaluate({
        value: null,
        observedAt,
        snapshotTs: snapshot.ts,
        sourceAvailable: false,
        evidenceComplete: false,
        sourceId: target.id,
      });
      persistEntry(target.id, entry, observedAt);
      return { action: res.action === 'stale_ignored' ? 'stale_ignored' : 'none', accepted: false };
    }

    // 若流动性低于门槛：未活跃时不触发；已活跃时不视为已恢复（避免池子被抽干流动性跌破门槛反而误报“已恢复”）
    const meetsLiquidity = snapshot.totalLiquidityUsd >= config.minLiquidityUsd;
    if (!meetsLiquidity && !supplyEmergency) {
      if (entry.hysteresis.isActive()) {
        const res = entry.hysteresis.evaluate({
          value: snapshot.discountPct,
          observedAt,
          snapshotTs: snapshot.ts,
          sourceAvailable: true,
          evidenceComplete: false,
          sourceId: target.id,
        });
        persistEntry(target.id, entry, observedAt);
        return { action: res.action === 'stale_ignored' ? 'stale_ignored' : 'none', accepted: false };
      }
      return { action: 'none', accepted: false };
    }

    // 构造有效监测值：若发生无须等待价格砸盘的高危超发/汇率异常，直接映射到 >= triggerThreshold 以激活迟滞状态机；
    // 若当前归因未在 alertVerdicts 中且未处于活跃态，则不触发（但已活跃态仍按真实 discountPct 评估恢复）。
    let metricValue: number;
    if (supplyEmergency) {
      metricValue = Math.max(snapshot.discountPct ?? 0, config.minDiscountPct);
    } else if (!entry.hysteresis.isActive() && !verdictAllowed) {
      metricValue = Math.min(snapshot.discountPct ?? 0, config.recoverDiscountPct);
    } else {
      metricValue = snapshot.discountPct ?? 0;
    }

    // L228：恢复判定要求基础数据完整（证据缺失不得恢复）
    const evidenceCompleteForRecovery = hasValidPriceData && snapshot.evidence.supplyFresh;
    const isRecoverCandidate = entry.hysteresis.isActive()
      && !supplyEmergency
      && metricValue <= config.recoverDiscountPct;

    const evalRes = entry.hysteresis.evaluate({
      value: metricValue,
      observedAt,
      snapshotTs: snapshot.ts,
      sourceAvailable: true,
      evidenceComplete: isRecoverCandidate ? evidenceCompleteForRecovery : true,
      sourceId: target.id,
    });

    // L228：过期、未来时钟、时钟倒退、重复快照或证据不完整时早退，绝不改写 lastVerdict 或触发越界升级
    if (evalRes.action === 'stale_ignored') {
      persistEntry(target.id, entry, observedAt);
      return { action: 'stale_ignored', accepted: false };
    }

    const prevAlerted = entry.lastAlertedVerdict;
    entry.lastVerdict = snapshot.verdict;

    if (evalRes.action === 'triggered') {
      entry.lastAlertedVerdict = snapshot.verdict;
      persistEntry(target.id, entry, observedAt);
      const accepted = dispatchAlert(target, snapshot, 'triggered', null, observedAt);
      return { action: 'triggered', accepted };
    }

    if (evalRes.action === 'recovered') {
      entry.lastAlertedVerdict = null;
      persistEntry(target.id, entry, observedAt);
      if (config.notifyRecovery) {
        const accepted = dispatchAlert(target, snapshot, 'recovered', prevAlerted, observedAt);
        return { action: 'recovered', accepted };
      }
      return { action: 'recovered', accepted: false };
    }

    // 活跃态下的归因升级突破冷却（如 dump -> mint_and_dump / overmint 立即发红卡），并刷新冷却基点防紧邻重复提醒
    if (
      evalRes.active
      && verdictAllowed
      && prevAlerted !== null
      && VERDICT_SEVERITY_RANK[snapshot.verdict] > VERDICT_SEVERITY_RANK[prevAlerted]
    ) {
      entry.lastAlertedVerdict = snapshot.verdict;
      const snap = entry.hysteresis.snapshot();
      entry.hysteresis = buildHysteresis(config, {
        ...snap,
        lastNotifiedAt: observedAt,
        lastTransitionAt: observedAt,
      });
      persistEntry(target.id, entry, observedAt);
      const accepted = dispatchAlert(target, snapshot, 'upgraded', prevAlerted, observedAt);
      return { action: 'upgraded', accepted };
    }

    if (evalRes.action === 'reminded' && verdictAllowed) {
      entry.lastAlertedVerdict = snapshot.verdict;
      persistEntry(target.id, entry, observedAt);
      const accepted = dispatchAlert(target, snapshot, 'reminded', prevAlerted, observedAt);
      return { action: 'reminded', accepted };
    }

    persistEntry(target.id, entry, observedAt);
    return { action: 'none', accepted: false };
  }

  function saveConfig(raw: unknown): OnchainDiscountAlertsView {
    if (!store) {
      throw new ContractError(503, 'storage_unavailable', options.storageError ?? '链上折价监控存储不可用');
    }
    const next = parseAlertConfigBody(raw);
    const now = clock();
    store.saveAlertConfig(next, now);
    config = next;
    // 用新阈值重建迟滞器，同时保留原有活跃态快照
    for (const [targetId, entry] of entries) {
      entry.hysteresis = buildHysteresis(next, entry.hysteresis.snapshot());
    }
    return view();
  }

  async function sendTestAlert(): Promise<{ ok: true; robot: string; sentAt: number }> {
    const robot = options.robotName ?? null;
    if (!robot || !sendTest) {
      throw new ContractError(400, 'robot_unavailable', '未配置可用的飞书行情或主告警机器人');
    }
    const now = clock();
    const title = '【链上折价监控 · 连接测试】';
    const text = `${title} Top 100 链上折价与「砸盘 vs 超发」归因监控测试通知（触发折价 >= ${config.minDiscountPct}%，超发 >= +${config.overmintSupplyJumpPct}%）`;
    const card = buildFeishuCard({
      template: 'blue',
      title,
      subtitle: formatFeishuStamp(now),
      summary: text,
      elements: [
        cardText('飞书告警通道连接正常。当监测到 Top 100 包装币/LST/链上原生币折价或供给异常增发时，将按归因级别推送卡片。', 'normal', 'default'),
        cardText(`当前配置：折价触发 >= ${config.minDiscountPct}% · 恢复 <= ${config.recoverDiscountPct}% · 最低流动性 ${fmtUsd(config.minLiquidityUsd)} · 冷却 ${config.cooldownMinutes} 分钟`, 'notation', 'grey'),
      ],
    });
    await sendTest(text, card);
    if (store) {
      try {
        store.recordAlertHistory({
          targetId: 'system:test',
          tokenSymbol: 'TEST',
          anchorSymbol: 'USD',
          chainId: 1,
          kind: 'test',
          verdict: 'normal',
          discountPct: null,
          supplyDelta1hPct: null,
          title,
          summary: '测试告警已发送',
          sentAt: now,
          accepted: true,
        });
      } catch { /* ignore */ }
    }
    return { ok: true, robot, sentAt: now };
  }

  function view(): OnchainDiscountAlertsView {
    let activeCount = 0;
    for (const entry of entries.values()) {
      if (entry.hysteresis.isActive()) activeCount++;
    }
    return {
      storageAvailable: store !== null,
      storageError: options.storageError ?? null,
      robotName: options.robotName ?? null,
      outboxAvailable: options.outboxAvailable ?? Boolean(notify),
      config: { ...config },
      activeCount,
      history: store ? store.listAlertHistory(50) : [],
    };
  }

  function getConfig(): OnchainDiscountAlertConfig {
    return { ...config };
  }

  function removeTarget(targetId: string): void {
    entries.delete(targetId);
  }

  return {
    getConfig,
    evaluateSnapshot,
    saveConfig,
    sendTestAlert,
    removeTarget,
    view,
  };
}

export type OnchainDiscountAlertEngine = ReturnType<typeof createOnchainDiscountAlertEngine>;

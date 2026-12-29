// 币种阶段与见顶见底研判（tokenRegime）飞书监控告警引擎（docs/token-regime.md）。
// 零 node:* 依赖：前后端共享配置边界、校验与标签；仅经 monitorRobot 推送 Card JSON 2.0，所有地址与哈希均经 shortHex 截断。
import { ContractError, exactKeys } from '../contracts.ts';
import {
  buildFeishuCard,
  cardColumns,
  cardDivider,
  cardMetric,
  cardText,
  formatFeishuStamp,
  truncateUtf8,
  type FeishuCard,
  type FeishuCardTemplate,
} from '../service/feishu-card.ts';
import { sanitizeTokenRegimeError, shortHex } from './contracts.ts';
import type { AlphaControlRecord } from './alpha-control-rules.ts';
import {
  compareSameVenueOi,
  REGIME_PHASE_META,
  TOKEN_REGIME_PHASES,
  type OnchainTransferRecord,
  type RegimeEvidence,
  type TokenRegimePhase,
} from './types.ts';

export type TokenRegimeAlertKind =
  | 'regime_switch'
  | 'cex_inflow_large'
  | 'oi_sharp_drop'
  | 'funding_collapse'
  | 'alpha_control_candidate'
  | 'alpha_control_old_washout';

export type TokenRegimeAlertSeverity = 'critical' | 'warning' | 'opportunity' | 'info';
export type TokenRegimeAlertDelivered = 'sent' | 'no_robot' | 'failed';

export interface TokenRegimeAlertConfig {
  enabled: boolean;
  /** 确认阶段切换时推送飞书。 */
  regimeSwitchEnabled: boolean;
  /** 关注哪些目标阶段的切换（默认重点关注高位派发、轧空温床、控盘主升与脉冲反抽）。 */
  watchRegimes: TokenRegimePhase[];
  /** 单笔向 CEX 充币 ≥ 阈值（USD）告警，null 关闭。 */
  cexInflowSingleMinUsd: number | null;
  /** 1 小时滚动净充所 ≥ 阈值（USD）告警，null 关闭。 */
  cexInflow1hNetMinUsd: number | null;
  /** 同集合 1h 按币 OI 跌幅 ≥ 阈值（% 正数，如 15 表示 <= -15%），null 关闭。 */
  oiDrop1hPct: number | null;
  /** 同集合 4h 按币 OI 跌幅 ≥ 阈值（% 正数，如 22 表示 <= -22%），null 关闭。 */
  oiDrop4hPct: number | null;
  /** 资金费率高位坍塌告警开关。 */
  fundingCollapseEnabled: boolean;
  /** 资金费率高位基线（前 4h 均值 >= X % / 8h，默认 0.04）。 */
  fundingCollapseHigh8hPct: number;
  /** 资金费率单次坍塌落差（>= Y % / 8h，默认 0.05）。 */
  fundingCollapseDrop8hPct: number;
  /** 同币同类状态告警冷却时间（分钟）。 */
  cooldownMinutes: number;
  /** Binance Alpha 45–90 天新币首次命中高控盘候选时推送飞书（默认关闭，24h 同币冷却）。 */
  alphaControlCandidateEnabled: boolean;
  /** Binance Alpha >180 天老币二次窒息洗盘补充池命中候选时推送飞书（默认关闭，24h 同币冷却）。 */
  alphaControlOldWashoutEnabled: boolean;
}

export interface TokenRegimeAlertConfigRecord {
  revision: number;
  config: TokenRegimeAlertConfig;
  updatedAt: number;
}

export interface TokenRegimeAlertRuleState {
  ruleKey: string;
  lastTriggeredAt: number | null;
  meta: string | null;
  updatedAt: number;
}

export interface TokenRegimeAlertHistoryRow {
  id: number;
  at: number;
  tokenId: string;
  symbol: string;
  kind: TokenRegimeAlertKind;
  severity: TokenRegimeAlertSeverity;
  message: string;
  delivered: TokenRegimeAlertDelivered;
}

export interface TokenRegimeAlertsView {
  storageAvailable: boolean;
  storageError: string | null;
  robotAvailable: boolean;
  robotName: string | null;
  revision: number;
  updatedAt: number;
  config: TokenRegimeAlertConfig;
  history: TokenRegimeAlertHistoryRow[];
}

export interface TokenRegimeAlertPersistence {
  samplingEnabled(): boolean;
  isAvailable(): boolean;
  storageError(): string | null;
  getAlertConfig(): TokenRegimeAlertConfigRecord;
  saveAlertConfig(config: TokenRegimeAlertConfig, expectedRevision: number, now: number): TokenRegimeAlertConfigRecord;
  getAlertStates(): Map<string, TokenRegimeAlertRuleState>;
  upsertAlertState(state: TokenRegimeAlertRuleState): void;
  appendAlertHistory(entry: Omit<TokenRegimeAlertHistoryRow, 'id'>, keepLimit: number): TokenRegimeAlertHistoryRow | null;
  listAlertHistory(limit: number): TokenRegimeAlertHistoryRow[];
  countAlertsSince(sinceMs: number): number;
  pendingRegimeSwitches(tokenId: string): PendingRegimeSwitch[];
  commitRegimeSwitchAlert(eventKey: string, entry?: TokenRegimeAlertHistoryRow, state?: TokenRegimeAlertRuleState): boolean;
}

export const TOKEN_REGIME_ALERT_HISTORY_MAX = 200;
export const TOKEN_REGIME_ALERT_TEST_COOLDOWN_MS = 60_000;
export const ALPHA_CONTROL_CANDIDATE_COOLDOWN_MS = 24 * 60 * 60_000;
const META_REPORTED_TX_KEYS = 'meta:reported_inflow_txs';
const LONG_HEX_IN_TEXT_RE = /0x[0-9a-fA-F]{40,}/g;

export const WATCHABLE_ALERT_REGIMES: readonly TokenRegimePhase[] = [
  'distribution_warning',
  'high_washout',
  'controlled_markup',
  'accumulation_squeeze',
  'dead_cat_bounce',
  'downtrend_bottoming',
];

export const TOKEN_REGIME_ALERT_BOUNDS = {
  cexInflowSingleMinUsd: { min: 1_000, max: 100_000_000, digits: 0, label: '单笔大额充所门槛 (USD)' },
  cexInflow1hNetMinUsd: { min: 5_000, max: 500_000_000, digits: 0, label: '1 小时滚动净充所门槛 (USD)' },
  oiDrop1hPct: { min: 3, max: 90, digits: 1, label: '1h 按币 OI 骤降阈值 (%)' },
  oiDrop4hPct: { min: 5, max: 95, digits: 1, label: '4h 按币 OI 骤降阈值 (%)' },
  fundingCollapseHigh8hPct: { min: 0.01, max: 2, digits: 3, label: '费率高位基线 (%/8h)' },
  fundingCollapseDrop8hPct: { min: 0.01, max: 2, digits: 3, label: '费率坍塌幅度 (%/8h)' },
  cooldownMinutes: { min: 1, max: 1_440, digits: 0, label: '冷却时间 (分钟)' },
} as const;

export const DEFAULT_TOKEN_REGIME_ALERT_CONFIG: TokenRegimeAlertConfig = {
  enabled: false,
  regimeSwitchEnabled: true,
  watchRegimes: ['distribution_warning', 'accumulation_squeeze', 'controlled_markup', 'dead_cat_bounce'],
  cexInflowSingleMinUsd: 50_000,
  cexInflow1hNetMinUsd: 150_000,
  oiDrop1hPct: 15,
  oiDrop4hPct: 22,
  fundingCollapseEnabled: true,
  fundingCollapseHigh8hPct: 0.04,
  fundingCollapseDrop8hPct: 0.05,
  cooldownMinutes: 30,
  alphaControlCandidateEnabled: false,
  alphaControlOldWashoutEnabled: false,
};

const REQUIRED_KEYS = [
  'enabled',
  'regimeSwitchEnabled',
  'watchRegimes',
  'cexInflowSingleMinUsd',
  'cexInflow1hNetMinUsd',
  'oiDrop1hPct',
  'oiDrop4hPct',
  'fundingCollapseEnabled',
  'fundingCollapseHigh8hPct',
  'fundingCollapseDrop8hPct',
  'cooldownMinutes',
] as const;

const OPTIONAL_KEYS = [
  'alphaControlCandidateEnabled',
  'alphaControlOldWashoutEnabled',
] as const;

const ALLOWED_KEYS = new Set<string>([...REQUIRED_KEYS, ...OPTIONAL_KEYS]);

function roundDigits(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function nullableBounded(
  value: unknown,
  spec: { min: number; max: number; digits: number; label: string },
  integer = false,
): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为 ${spec.min} 到 ${spec.max} 的${integer ? '整数' : '数字'}或 null`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为整数`);
  }
  return integer ? value : roundDigits(value, spec.digits);
}

function requiredBounded(
  value: unknown,
  spec: { min: number; max: number; digits: number; label: string },
  integer = false,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为 ${spec.min} 到 ${spec.max} 的${integer ? '整数' : '数字'}`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为整数`);
  }
  return integer ? value : roundDigits(value, spec.digits);
}

export function parseTokenRegimeAlertConfig(
  raw: unknown,
  options?: { allowUnknown?: boolean; onUnknownKeys?: (keys: string[]) => void },
): TokenRegimeAlertConfig {
  let candidate: unknown = raw;
  if (options?.allowUnknown && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const cleaned: Record<string, unknown> = {};
    const unknown: string[] = [];
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (ALLOWED_KEYS.has(k)) cleaned[k] = v;
      else unknown.push(k);
    }
    if (unknown.length > 0) options.onUnknownKeys?.(unknown);
    candidate = cleaned;
  }
  const input = exactKeys(candidate, [...REQUIRED_KEYS], [...OPTIONAL_KEYS]);
  if (typeof input.enabled !== 'boolean') throw new ContractError(400, 'invalid_value', 'enabled 须为布尔值');
  if (typeof input.regimeSwitchEnabled !== 'boolean') throw new ContractError(400, 'invalid_value', 'regimeSwitchEnabled 须为布尔值');
  if (typeof input.fundingCollapseEnabled !== 'boolean') throw new ContractError(400, 'invalid_value', 'fundingCollapseEnabled 须为布尔值');
  if (input.alphaControlCandidateEnabled !== undefined && typeof input.alphaControlCandidateEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'alphaControlCandidateEnabled 须为布尔值');
  }
  if (input.alphaControlOldWashoutEnabled !== undefined && typeof input.alphaControlOldWashoutEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'alphaControlOldWashoutEnabled 须为布尔值');
  }

  if (!Array.isArray(input.watchRegimes)) {
    throw new ContractError(400, 'invalid_value', 'watchRegimes 须为阶段数组');
  }
  const watchRegimes: TokenRegimePhase[] = [];
  const seen = new Set<string>();
  for (const item of input.watchRegimes) {
    if (typeof item !== 'string' || !(TOKEN_REGIME_PHASES as readonly string[]).includes(item) || item === 'insufficient_data') {
      throw new ContractError(400, 'invalid_value', 'watchRegimes 包含无效的阶段标识');
    }
    if (!seen.has(item)) {
      seen.add(item);
      watchRegimes.push(item as TokenRegimePhase);
    }
  }

  const cexInflowSingleMinUsd = nullableBounded(input.cexInflowSingleMinUsd, TOKEN_REGIME_ALERT_BOUNDS.cexInflowSingleMinUsd, true);
  const cexInflow1hNetMinUsd = nullableBounded(input.cexInflow1hNetMinUsd, TOKEN_REGIME_ALERT_BOUNDS.cexInflow1hNetMinUsd, true);
  if (cexInflowSingleMinUsd !== null && cexInflow1hNetMinUsd !== null && cexInflow1hNetMinUsd < cexInflowSingleMinUsd) {
    throw new ContractError(400, 'invalid_value', '1 小时滚动净充所门槛不能小于单笔充所门槛');
  }
  const oiDrop1hPct = nullableBounded(input.oiDrop1hPct, TOKEN_REGIME_ALERT_BOUNDS.oiDrop1hPct);
  const oiDrop4hPct = nullableBounded(input.oiDrop4hPct, TOKEN_REGIME_ALERT_BOUNDS.oiDrop4hPct);
  const fundingCollapseHigh8hPct = requiredBounded(input.fundingCollapseHigh8hPct, TOKEN_REGIME_ALERT_BOUNDS.fundingCollapseHigh8hPct);
  const fundingCollapseDrop8hPct = requiredBounded(input.fundingCollapseDrop8hPct, TOKEN_REGIME_ALERT_BOUNDS.fundingCollapseDrop8hPct);
  const cooldownMinutes = requiredBounded(input.cooldownMinutes, TOKEN_REGIME_ALERT_BOUNDS.cooldownMinutes, true);

  return {
    enabled: input.enabled,
    regimeSwitchEnabled: input.regimeSwitchEnabled,
    watchRegimes,
    cexInflowSingleMinUsd,
    cexInflow1hNetMinUsd,
    oiDrop1hPct,
    oiDrop4hPct,
    fundingCollapseEnabled: input.fundingCollapseEnabled,
    fundingCollapseHigh8hPct,
    fundingCollapseDrop8hPct,
    cooldownMinutes,
    alphaControlCandidateEnabled: (input.alphaControlCandidateEnabled as boolean | undefined) ?? false,
    alphaControlOldWashoutEnabled: (input.alphaControlOldWashoutEnabled as boolean | undefined) ?? false,
  };
}

export function countActiveTokenRegimeAlertRules(config: TokenRegimeAlertConfig): number {
  let count = 0;
  if (config.regimeSwitchEnabled && config.watchRegimes.length > 0) count++;
  if (config.cexInflowSingleMinUsd !== null || config.cexInflow1hNetMinUsd !== null) count++;
  if (config.oiDrop1hPct !== null || config.oiDrop4hPct !== null) count++;
  if (config.fundingCollapseEnabled) count++;
  if (config.alphaControlCandidateEnabled) count++;
  if (config.alphaControlOldWashoutEnabled) count++;
  return count;
}

export interface TokenRegimeAlertEvalInput {
  tokenId: string;
  symbol: string;
  now: number;
  price: number | null;
  /** 确认阶段切换信息（仅在防抖确认或 0 延迟高危切入时提供）。 */
  regimeSwitch: {
    from: TokenRegimePhase;
    to: TokenRegimePhase;
    prevDurationMs: number | null;
    evidences: readonly RegimeEvidence[];
  } | null;
  /** 近期（如 1h 内）链上流水，已通过 classifyTransferFlow 分类。 */
  recentTransfers: readonly OnchainTransferRecord[];
  flowAsOf?: number | null;
  cexInflow1hNetUsd: number | null;
  /** 同集合按币 OI 快照（供 1h / 4h 骤降校验）。 */
  oiNowByVenue: Readonly<Record<string, number | null | undefined>>;
  oi1hAgoByVenue: Readonly<Record<string, number | null | undefined>>;
  oi4hAgoByVenue: Readonly<Record<string, number | null | undefined>>;
  /** 各所资金费率（8h 折算小数），用于费率坍塌校验。 */
  venueFunding: ReadonlyArray<{
    exchange: string;
    current8h: number | null;
    prev4hAvg8h: number | null;
  }>;
}

export type PendingRegimeSwitch = NonNullable<TokenRegimeAlertEvalInput['regimeSwitch']> & {
  eventKey: string;
  switchedAt: number;
  price: number | null;
};

export interface TokenRegimeAlertEngineOptions {
  store: TokenRegimeAlertPersistence;
  robotName?: string | null;
  outboxAvailable?: boolean;
  notify?: (text: string, card?: FeishuCard, eventKeys?: readonly string[]) => boolean;
  sendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface TokenRegimeAlertEngine {
  view(): TokenRegimeAlertsView;
  summary(): {
    enabled: boolean;
    robotAvailable: boolean;
    robotName: string | null;
    activeRuleCount: number;
    recent24hCount: number;
  };
  saveConfig(body: unknown): TokenRegimeAlertsView;
  sendTestCard(): Promise<{ ok: true; robot: string; sentAt: number }>;
  evaluateToken(input: TokenRegimeAlertEvalInput): TokenRegimeAlertHistoryRow[];
  evaluateAlphaCandidate(record: AlphaControlRecord, at?: number): TokenRegimeAlertHistoryRow | null;
  evaluateAlphaOldWashout(record: AlphaControlRecord, at?: number): TokenRegimeAlertHistoryRow | null;
}

function fmtUsd(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '首次确立';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins} 分钟`;
  const hours = mins / 60;
  if (hours < 48) return `${hours.toFixed(1)} 小时`;
  return `${(hours / 24).toFixed(1)} 天`;
}

function templateForRegimeSwitch(to: TokenRegimePhase): { template: FeishuCardTemplate; severity: TokenRegimeAlertSeverity } {
  if (to === 'distribution_warning') return { template: 'red', severity: 'critical' };
  if (to === 'accumulation_squeeze' || to === 'controlled_markup') return { template: 'turquoise', severity: 'opportunity' };
  return { template: 'orange', severity: 'warning' };
}

export function createTokenRegimeAlertEngine(options: TokenRegimeAlertEngineOptions): TokenRegimeAlertEngine {
  const { store, notify, sendTest, log } = options;
  const now = options.now ?? (() => Date.now());
  const robotName = options.robotName ?? null;
  // 队列故障须保留配置身份，继续按入队失败处理待交付事件。
  const robotConfigured = Boolean(robotName && notify);
  const robotAvailable = robotConfigured && options.outboxAvailable !== false;

  let lastTestAt = 0;

  function loadReportedTxKeys(states: Map<string, TokenRegimeAlertRuleState>, at: number): Map<string, number> {
    const rec = states.get(META_REPORTED_TX_KEYS);
    const recent = new Map<string, number>();
    if (!rec?.meta) return recent;
    try {
      const parsed = JSON.parse(rec.meta);
      // 覆盖整个 1h 窗口和区块时间容差。兼容旧版仅存键的数组。
      if (Array.isArray(parsed)) for (const entry of parsed) {
        const [key, ts] = Array.isArray(entry) ? entry : [entry, rec.updatedAt];
        if (typeof key === 'string' && typeof ts === 'number' && ts >= at - 65 * 60_000) recent.set(key, ts);
      }
    } catch { /* 忽略旧版损坏的去重记录 */ }
    return recent;
  }

  function saveReportedTxKeys(keys: Map<string, number>, at: number): void {
    store.upsertAlertState({
      ruleKey: META_REPORTED_TX_KEYS,
      lastTriggeredAt: at,
      meta: JSON.stringify([...keys]),
      updatedAt: at,
    });
  }

  function deliver(
    tokenId: string,
    symbol: string,
    kind: TokenRegimeAlertKind,
    severity: TokenRegimeAlertSeverity,
    title: string,
    plainText: string,
    card: FeishuCard,
    at: number,
    switchKey?: string,
  ): TokenRegimeAlertHistoryRow {
    let delivered: TokenRegimeAlertDelivered = 'no_robot';
    if (robotConfigured && notify) {
      try {
        const queued = notify(plainText, card, switchKey ? [switchKey] : undefined);
        delivered = queued ? 'sent' : 'failed';
      } catch (error) {
        delivered = 'failed';
        log?.(`token-regime: 告警入队失败（${symbol}/${kind}）：${sanitizeTokenRegimeError(error)}`);
      }
    }
    const msg = plainText.startsWith(title) ? plainText : `${title} — ${plainText}`;
    const entry = { at, tokenId, symbol, kind, severity, message: truncateUtf8(msg, 600), delivered };
    // 有持久事件键的阶段切换由 commitRegimeSwitchAlert 同时确认历史、冷却及待交付标记。
    const stored = switchKey ? null : store.appendAlertHistory(entry, TOKEN_REGIME_ALERT_HISTORY_MAX);
    return stored ?? { id: 0, ...entry };
  }

  function checkCooldown(states: Map<string, TokenRegimeAlertRuleState>, ruleKey: string, cooldownMs: number, at: number): boolean {
    const state = states.get(ruleKey);
    if (!state || state.lastTriggeredAt === null) return true;
    return at - state.lastTriggeredAt >= cooldownMs;
  }

  function markTriggered(states: Map<string, TokenRegimeAlertRuleState>, ruleKey: string, at: number, meta: string | null = null): void {
    const next: TokenRegimeAlertRuleState = { ruleKey, lastTriggeredAt: at, meta, updatedAt: at };
    states.set(ruleKey, next);
    store.upsertAlertState(next);
  }

  return {
    view(): TokenRegimeAlertsView {
      const rec = store.getAlertConfig();
      return {
        storageAvailable: store.isAvailable(),
        storageError: store.storageError(),
        robotAvailable,
        robotName,
        revision: rec.revision,
        updatedAt: rec.updatedAt,
        config: rec.config,
        history: store.listAlertHistory(100),
      };
    },
    summary() {
      const rec = store.getAlertConfig();
      const at = now();
      return {
        enabled: rec.config.enabled,
        robotAvailable,
        robotName,
        activeRuleCount: countActiveTokenRegimeAlertRules(rec.config),
        recent24hCount: store.countAlertsSince(at - 86_400_000),
      };
    },
    saveConfig(body: unknown): TokenRegimeAlertsView {
      const parsedBody = exactKeys(body, ['expectedRevision', 'config']);
      if (
        typeof parsedBody.expectedRevision !== 'number'
        || !Number.isInteger(parsedBody.expectedRevision)
        || parsedBody.expectedRevision < 0
      ) {
        throw new ContractError(400, 'invalid_value', 'expectedRevision 须为非负整数');
      }
      const config = parseTokenRegimeAlertConfig(parsedBody.config);
      store.saveAlertConfig(config, parsedBody.expectedRevision, now());
      return this.view();
    },
    async sendTestCard(): Promise<{ ok: true; robot: string; sentAt: number }> {
      if (options.outboxAvailable === false) {
        throw new ContractError(503, 'outbox_unavailable', '行情告警队列不可用，无法发送测试卡片');
      }
      if (!robotName || !sendTest) {
        throw new ContractError(400, 'no_robot', '未配置飞书监控机器人（secrets.json 缺 feishuMonitor 或 feishu）');
      }
      const at = now();
      const elapsed = at - lastTestAt;
      if (lastTestAt > 0 && elapsed < TOKEN_REGIME_ALERT_TEST_COOLDOWN_MS) {
        const waitSec = Math.ceil((TOKEN_REGIME_ALERT_TEST_COOLDOWN_MS - elapsed) / 1000);
        throw new ContractError(429, 'cooldown', `测试卡片冷却中，请 ${waitSec} 秒后再试`);
      }
      const rec = store.getAlertConfig();
      const title = '币种阶段研判 · 飞书连接测试';
      const sampling = store.samplingEnabled() ? '已开启' : '已暂停';
      const text = `币种阶段研判连接测试，告警配置${rec.config.enabled ? '已开启' : '未开启'}，后台采样${sampling}（${formatFeishuStamp(at)}）。`;
      const card = buildFeishuCard({
        template: 'blue',
        title,
        subtitle: `${robotName} · ${formatFeishuStamp(at)}`,
        summary: text,
        elements: [
          cardColumns([
            cardMetric('告警配置', rec.config.enabled ? '已开启' : '未开启'),
            cardMetric('后台采样', sampling),
            cardMetric('激活规则', `${countActiveTokenRegimeAlertRules(rec.config)} / 6 类`),
          ]),
          cardDivider(),
          cardText('本卡片仅用于验证飞书监控机器人连通性，不含任何账户凭据或完整链上地址。', 'notation', 'grey'),
        ],
      });
      await sendTest(text, card);
      lastTestAt = at;
      return { ok: true, robot: robotName, sentAt: at };
    },
    evaluateToken(input: TokenRegimeAlertEvalInput): TokenRegimeAlertHistoryRow[] {
      const rec = store.getAlertConfig();
      const config = rec.config;
      if (!config.enabled) return [];

      const at = input.now;
      const cooldownMs = config.cooldownMinutes * 60_000;
      const states = store.getAlertStates();
      const emitted: TokenRegimeAlertHistoryRow[] = [];

      // 1. 按切换顺序交接。生产 feed 从库中重放，直接评估仍可提供单次切换。
      if (config.regimeSwitchEnabled && (robotConfigured || input.regimeSwitch)) {
        // 切换时有机器人、恢复时暂时不可用的事件仍需补交，不能按新产生的 no_robot 事件消费。
        const events = input.regimeSwitch
          ? [{ ...input.regimeSwitch, switchedAt: at, price: input.price, eventKey: undefined }]
          : store.pendingRegimeSwitches(input.tokenId);
        for (const event of events) {
          const ruleKey = `regime_switch:${input.tokenId}:${event.to}`;
          if (!config.watchRegimes.includes(event.to) || !checkCooldown(states, ruleKey, cooldownMs, event.switchedAt)) {
            if (event.eventKey && !store.commitRegimeSwitchAlert(event.eventKey)) break;
            continue;
          }
          const fromMeta = REGIME_PHASE_META[event.from];
          const toMeta = REGIME_PHASE_META[event.to];
          const { template, severity } = templateForRegimeSwitch(event.to);
          const title = `[${input.symbol}] 阶段切换：${fromMeta.shortLabel} → ${toMeta.label}`;
          const topEvidences = event.evidences.slice(0, 3).map(e => `• ${e.summary}`);
          const plain = `${fromMeta.label} → ${toMeta.label}（前阶段驻留 ${fmtDuration(event.prevDurationMs)}）。${topEvidences.join(' ')}`;
          const card = buildFeishuCard({
            template,
            title,
            subtitle: `${formatFeishuStamp(event.switchedAt)} · 币种阶段研判`,
            summary: plain,
            elements: [
              cardColumns([
                cardMetric('阶段变化', `${fromMeta.shortLabel} → ${toMeta.label}`, {
                  color: template === 'red' ? 'red' : template === 'turquoise' ? 'blue' : 'orange',
                }),
                cardMetric('前阶段驻留', fmtDuration(event.prevDurationMs), {
                  sub: event.price !== null ? `切换价 $${event.price.toPrecision(5)}` : undefined,
                }),
              ]),
              cardDivider(),
              ...topEvidences.map(line => cardText(line, 'normal', 'default')),
            ],
          });
          const row = deliver(input.tokenId, input.symbol, 'regime_switch', severity, title, plain, card, at, event.eventKey);
          const next = row.delivered === 'failed' ? undefined
            : { ruleKey, lastTriggeredAt: event.switchedAt, updatedAt: at, meta: event.to };
          if (event.eventKey) {
            if (!store.commitRegimeSwitchAlert(event.eventKey, row, next)) break;
            if (next) states.set(ruleKey, next);
          } else if (next && (robotConfigured || !store.pendingRegimeSwitches(input.tokenId).length)) {
            markTriggered(states, ruleKey, event.switchedAt, event.to);
          }
          emitted.push(row);
          if (!next) break;
        }
      }

      // 2. 大额充所告警（仅 cex_inflow，已剔除 internal_cex_rebalance，按 chainId:txHash:logIndex 幂等去重）
      if (config.cexInflowSingleMinUsd !== null || config.cexInflow1hNetMinUsd !== null) {
        const reportedTxs = loadReportedTxKeys(states, at);
        let reportedChanged = false;

        if (config.cexInflowSingleMinUsd !== null) {
          for (const tx of input.recentTransfers) {
            if (tx.flowType !== 'cex_inflow') continue;
            if (tx.usdValue === null || tx.usdValue < config.cexInflowSingleMinUsd) continue;
            const dedupKey = `${tx.chainId}:${tx.txHash.toLowerCase()}:${tx.logIndex}`;
            if (reportedTxs.has(dedupKey)) continue;

            const rolePrefix =
              tx.fromTagType === 'market_maker'
                ? '【做市商充所】'
                : tx.fromTagType === 'treasury'
                  ? '【金库转所】'
                  : '';
            const title = `${rolePrefix}[${input.symbol}] 大额充所 ${fmtUsd(tx.usdValue)}`;
            const targetEx = tx.exchangeName ?? tx.toLabel ?? 'CEX 热钱包';
            const fromDesc = tx.fromLabel ?? shortHex(tx.fromAddress);
            const plain = `${fromDesc} 向 ${targetEx} (${shortHex(tx.toAddress)}) 转入 ${Math.round(tx.amountTokens).toLocaleString('en-US')} ${input.symbol}（约 ${fmtUsd(tx.usdValue)}，tx ${shortHex(tx.txHash)}）。`;
            const card = buildFeishuCard({
              template: 'red',
              title,
              subtitle: `${formatFeishuStamp(tx.timestamp)} · 链 ID ${tx.chainId} · 区块时间`,
              summary: plain,
              elements: [
                cardColumns([
                  cardMetric('单笔充所金额', fmtUsd(tx.usdValue), { color: 'red' }),
                  cardMetric('目标交易所', targetEx, { sub: `发送方：${fromDesc}` }),
                ]),
                cardDivider(),
                cardText(`数量：${Math.round(tx.amountTokens).toLocaleString('en-US')} ${input.symbol} · 哈希：${shortHex(tx.txHash)}`, 'notation', 'grey'),
              ],
            });
            const row = deliver(input.tokenId, input.symbol, 'cex_inflow_large', 'critical', title, plain, card, at);
            emitted.push(row);
            if (row.delivered !== 'failed') {
              reportedTxs.set(dedupKey, at);
              reportedChanged = true;
            }
          }
          if (reportedChanged) saveReportedTxKeys(reportedTxs, at);
        }

        if (
          config.cexInflow1hNetMinUsd !== null
          && input.cexInflow1hNetUsd !== null
          && input.cexInflow1hNetUsd >= config.cexInflow1hNetMinUsd
        ) {
          const ruleKey = `cex_inflow_1h:${input.tokenId}`;
          if (checkCooldown(states, ruleKey, cooldownMs, at)) {
            const title = `[${input.symbol}] 近 1 小时滚动净充所 ${fmtUsd(input.cexInflow1hNetUsd)}`;
            const plain = `已剔除 CEX 内部归集，近 1h 净充所 ${fmtUsd(input.cexInflow1hNetUsd)} 超过阈值 ${fmtUsd(config.cexInflow1hNetMinUsd)}。`;
            const card = buildFeishuCard({
              template: 'red',
              title,
              subtitle: `截至 ${formatFeishuStamp(input.flowAsOf ?? at)} · 链上 1h 滚动净充所`,
              summary: plain,
              elements: [
                cardColumns([
                  cardMetric('1h 净充所', fmtUsd(input.cexInflow1hNetUsd), { color: 'red' }),
                  cardMetric('设定门槛', fmtUsd(config.cexInflow1hNetMinUsd)),
                ]),
                cardDivider(),
                cardText('仅统计非 CEX 地址流向交易所热/冷钱包的净额，CEX 内部归集已自动剔除。', 'notation', 'grey'),
              ],
            });
            const row = deliver(input.tokenId, input.symbol, 'cex_inflow_large', 'critical', title, plain, card, at);
            emitted.push(row);
            if (row.delivered !== 'failed') {
              markTriggered(states, ruleKey, at, String(Math.round(input.cexInflow1hNetUsd)));
            }
          }
        }
      }

      // 3. 按币 OI 骤降告警（强制同集合比较 + 至少 1 家主流所单独确认下跌 >= 10%）
      const oiChecks: Array<{ window: '1h' | '4h'; thresholdPct: number | null; prev: Readonly<Record<string, number | null | undefined>> }> = [
        { window: '1h', thresholdPct: config.oiDrop1hPct, prev: input.oi1hAgoByVenue },
        { window: '4h', thresholdPct: config.oiDrop4hPct, prev: input.oi4hAgoByVenue },
      ];
      for (const chk of oiChecks) {
        if (chk.thresholdPct === null) continue;
        const cmp = compareSameVenueOi(chk.prev, input.oiNowByVenue);
        if (cmp.sharedVenues.length === 0 || cmp.changePct === null) continue;
        if (cmp.changePct > -chk.thresholdPct) continue;
        const venueConfirmed = Object.values(cmp.perVenueChangePct).some(delta => delta <= -10);
        if (!venueConfirmed) continue;

        const ruleKey = `oi_drop_${chk.window}:${input.tokenId}`;
        if (checkCooldown(states, ruleKey, cooldownMs, at)) {
          const breakdown = cmp.sharedVenues
            .map(v => `${v} ${(cmp.perVenueChangePct[v] ?? 0).toFixed(1)}%`)
            .join('，');
          const title = `[${input.symbol}] ${chk.window} 按币 OI 骤降 ${cmp.changePct.toFixed(1)}%`;
          const plain = `同集合（${cmp.sharedVenues.join('+')}）按币 OI ${chk.window} 变化 ${cmp.changePct.toFixed(1)}%（阈值 -${chk.thresholdPct}%），分所：${breakdown}。`;
          const card = buildFeishuCard({
            template: 'red',
            title,
            subtitle: `${formatFeishuStamp(at)} · 同集合按币 OI 监测`,
            summary: plain,
            elements: [
              cardColumns([
                cardMetric(`${chk.window} OI 跌幅`, `${cmp.changePct.toFixed(1)}%`, { color: 'red' }),
                cardMetric('同集合覆盖所', cmp.sharedVenues.join(' + '), { sub: `触发阈值 -${chk.thresholdPct}%` }),
              ]),
              cardDivider(),
              cardText(`分所明细：${breakdown}`, 'normal', 'default'),
            ],
          });
          const row = deliver(input.tokenId, input.symbol, 'oi_sharp_drop', 'critical', title, plain, card, at);
          emitted.push(row);
          if (row.delivered !== 'failed') {
            markTriggered(states, ruleKey, at, cmp.changePct.toFixed(2));
          }
        }
      }

      // 4. 资金费率坍塌告警（至少 2 所或该币唯一主所确认从高位骤降至 <= +0.005%/8h）
      if (config.fundingCollapseEnabled && input.venueFunding.length > 0) {
        const highThreshold = config.fundingCollapseHigh8hPct / 100;
        const dropThreshold = config.fundingCollapseDrop8hPct / 100;
        const validVenues = input.venueFunding.filter(
          v => v.current8h !== null && v.prev4hAvg8h !== null && Number.isFinite(v.current8h) && Number.isFinite(v.prev4hAvg8h),
        );
        const collapsed = validVenues.filter(
          v =>
            v.prev4hAvg8h! >= highThreshold
            && v.prev4hAvg8h! - v.current8h! >= dropThreshold
            && v.current8h! <= 0.00005,
        );
        const minConfirm = validVenues.length >= 2 ? 2 : 1;
        if (validVenues.length > 0 && collapsed.length >= minConfirm) {
          const ruleKey = `funding_collapse:${input.tokenId}`;
          if (checkCooldown(states, ruleKey, cooldownMs, at)) {
            const detail = collapsed
              .map(v => `${v.exchange} ${(v.prev4hAvg8h! * 100).toFixed(3)}%→${(v.current8h! * 100).toFixed(3)}%`)
              .join('，');
            const title = `[${input.symbol}] 高位资金费率坍塌（${collapsed.length} 所确认）`;
            const plain = `8h 折算资金费率从高位骤降：${detail}。`;
            const card = buildFeishuCard({
              template: 'orange',
              title,
              subtitle: `${formatFeishuStamp(at)} · 多所费率坍塌监测`,
              summary: plain,
              elements: [
                cardColumns([
                  cardMetric('确认交易所', `${collapsed.length} / ${validVenues.length} 所`, { color: 'orange' }),
                  cardMetric('设定基线/落差', `≥+${config.fundingCollapseHigh8hPct}% / ≥${config.fundingCollapseDrop8hPct}%`),
                ]),
                cardDivider(),
                cardText(`明细：${detail}`, 'normal', 'default'),
              ],
            });
            const row = deliver(input.tokenId, input.symbol, 'funding_collapse', 'warning', title, plain, card, at);
            emitted.push(row);
            if (row.delivered !== 'failed') {
              markTriggered(states, ruleKey, at, detail);
            }
          }
        }
      }

      return emitted;
    },
    evaluateAlphaCandidate(record: AlphaControlRecord, at = now()): TokenRegimeAlertHistoryRow | null {
      if (!store.samplingEnabled()) return null;
      const { config } = store.getAlertConfig();
      if (!config.enabled || !config.alphaControlCandidateEnabled) return null;
      if (record.verdict !== 'candidate' || !record.inDefaultWindow) return null;

      const states = store.getAlertStates();
      const ruleKey = `alpha_control_candidate:${record.alphaKey}`;
      if (!checkCooldown(states, ruleKey, ALPHA_CONTROL_CANDIDATE_COOLDOWN_MS, at)) return null;

      const tierLabel = record.tier === 'btw_micro'
        ? '超轻极控 (<$3M)'
        : record.tier === 'strong_swing'
          ? '强控波段 ($3M–$15M)'
          : '高控盘候选';
      const windowLabel = record.windowStage === 'window_b'
        ? 'Window B · BN 永续'
        : record.windowStage === 'window_a_perp'
          ? 'Window A · 外所永续'
          : '仅 Alpha';
      const ageText = record.ageDays !== null && Number.isFinite(record.ageDays)
        ? `${record.ageDays.toFixed(1)} 天`
        : '45–90 天';
      const isNonEvmReview = record.nonEvmManualReview === true || record.penetrationStatus === 'non_evm_light';
      const ctrlLabel = isNonEvmReview ? 'Top50 集中度 (未拆合约/EOA)' : '有效控盘区间';
      const ctrlText = isNonEvmReview
        ? (record.buckets.top50LivePct !== null ? `${record.buckets.top50LivePct.toFixed(1)}%` : '—')
        : (record.effectiveControlMinPct !== null
          ? `${record.effectiveControlMinPct.toFixed(1)}%${record.effectiveControlMaxPct !== null ? `–${record.effectiveControlMaxPct.toFixed(1)}%` : ''}`
          : '—');
      const floatLabel = isNonEvmReview ? '保守估算游离上限' : '真实外部游离';
      const floatText = isNonEvmReview
        ? (record.buckets.estimatedExternalFloatMaxUsd != null ? `≤ ${fmtUsd(record.buckets.estimatedExternalFloatMaxUsd)}` : '—')
        : (record.trueFloatMaxUsd !== null
          ? (record.trueFloatMinUsd !== null
            ? `${fmtUsd(record.trueFloatMinUsd)}–${fmtUsd(record.trueFloatMaxUsd)}`
            : fmtUsd(record.trueFloatMaxUsd))
          : '—');
      const contractText = record.contractAddress
        ? shortHex(record.contractAddress)
        : (record.contractShort ? shortHex(record.contractShort) : '无合约');
      const maskHex = (text: string): string => text.replace(LONG_HEX_IN_TEXT_RE, m => shortHex(m));
      const topEvidences = record.evidences.slice(0, 3).map(e => `• ${maskHex(e.summary)}`);
      const evidenceLines = topEvidences.length > 0 ? topEvidences : ['• 已通过 45–90 天高控盘硬门槛'];
      const reviewTag = isNonEvmReview ? '【非EVM需人工复核】' : '';
      const footnote = isNonEvmReview
        ? '非 EVM 需人工复核：未执行 EVM RPC 合约/EOA 精确拆分，且暂缺 Sui 内置韩所冷仓种子；请人工复核锁仓合约、DEX LP、隐藏韩所冷仓与 90d VC 解锁悬崖。'
        : '本卡片仅含公开研判摘要与短地址，请人工核对合约与未来 90d VC 解锁悬崖后再决定是否加入观察池。';

      // 标题与正文前缀严格匹配 feishu-alerts.ts 中 tokenRegimeCategory 的 token-regime-progress 路由，零改 feishu-alerts.ts。
      const title = `【币种阶段研判·高控盘候选入池】[${record.symbol}] ${tierLabel}${reviewTag}`;
      const plain = `${title}：上线 ${ageText}，${ctrlLabel} ${ctrlText}，${floatLabel} ${floatText}，${windowLabel}，链 ${record.chainNorm.toUpperCase()} (${contractText})。${evidenceLines.join(' ')}`;
      const card = buildFeishuCard({
        template: 'turquoise',
        title,
        subtitle: `${formatFeishuStamp(at)} · Binance Alpha 45–90 天高控盘追踪${isNonEvmReview ? ' · 非 EVM 轻穿透（需人工复核）' : ''}`,
        summary: plain,
        elements: [
          cardColumns([
            cardMetric(ctrlLabel, ctrlText, {
              color: isNonEvmReview ? 'orange' : 'blue',
              sub: `上线 ${ageText} · ${windowLabel}`,
            }),
            cardMetric(floatLabel, floatText, {
              sub: `${record.chainNorm.toUpperCase()} · ${contractText}`,
            }),
          ]),
          cardDivider(),
          ...evidenceLines.map(line => cardText(line, 'normal', 'default')),
          cardText(footnote, 'notation', 'grey'),
        ],
      });

      const historyTokenId = record.watchedTokenId
        ?? (record.alphaId ? `alpha:${record.alphaId}` : `alpha:${record.chainNorm}:${record.symbol.toLowerCase()}`);
      const row = deliver(historyTokenId, record.symbol, 'alpha_control_candidate', 'opportunity', title, plain, card, at);
      if (row.delivered !== 'failed') {
        markTriggered(states, ruleKey, at, record.tier ?? 'candidate');
      }
      return row;
    },
    evaluateAlphaOldWashout(record: AlphaControlRecord, at = now()): TokenRegimeAlertHistoryRow | null {
      if (!store.samplingEnabled()) return null;
      const { config } = store.getAlertConfig();
      if (!config.enabled || !config.alphaControlOldWashoutEnabled) return null;
      if (record.verdict !== 'candidate') return null;
      const isOld = record.trackPool === 'old_washout'
        || (record.trackPool === undefined && record.ageDays !== null && Number.isFinite(record.ageDays) && record.ageDays > 180);
      if (!isOld) return null;

      const states = store.getAlertStates();
      const ruleKey = `alpha_control_old_washout:${record.alphaKey}`;
      if (!checkCooldown(states, ruleKey, ALPHA_CONTROL_CANDIDATE_COOLDOWN_MS, at)) return null;

      const tierLabel = record.tier === 'btw_micro'
        ? '超轻极控 (<$3M)'
        : record.tier === 'strong_swing'
          ? '强控波段 ($3M–$15M)'
          : '老币洗盘候选';
      const windowLabel = record.windowStage === 'window_b'
        ? 'Window B · BN 永续'
        : record.windowStage === 'window_a_perp'
          ? 'Window A · 外所永续'
          : '仅 Alpha';
      const ageText = record.ageDays !== null && Number.isFinite(record.ageDays)
        ? `${record.ageDays.toFixed(0)} 天`
        : '>180 天';
      const isNonEvmReview = record.nonEvmManualReview === true || record.penetrationStatus === 'non_evm_light';
      const ctrlLabel = isNonEvmReview ? 'Top50 集中度 (未拆合约/EOA)' : '有效控盘区间';
      const ctrlText = isNonEvmReview
        ? (record.buckets.top50LivePct !== null ? `${record.buckets.top50LivePct.toFixed(1)}%` : '—')
        : (record.effectiveControlMinPct !== null
          ? `${record.effectiveControlMinPct.toFixed(1)}%${record.effectiveControlMaxPct !== null ? `–${record.effectiveControlMaxPct.toFixed(1)}%` : ''}`
          : '—');
      const floatLabel = isNonEvmReview ? '保守估算游离上限' : '真实外部游离';
      const floatText = isNonEvmReview
        ? (record.buckets.estimatedExternalFloatMaxUsd != null ? `≤ ${fmtUsd(record.buckets.estimatedExternalFloatMaxUsd)}` : '—')
        : (record.trueFloatMaxUsd !== null
          ? (record.trueFloatMinUsd !== null
            ? `${fmtUsd(record.trueFloatMinUsd)}–${fmtUsd(record.trueFloatMaxUsd)}`
            : fmtUsd(record.trueFloatMaxUsd))
          : '—');
      const contractText = record.contractAddress
        ? shortHex(record.contractAddress)
        : (record.contractShort ? shortHex(record.contractShort) : '无合约');
      const cycleText = record.cycle
        ? `回撤 ${record.cycle.athDrawdownPct !== null ? `${record.cycle.athDrawdownPct.toFixed(1)}%` : '—'} · 7d缩量 ${record.cycle.volRatio7dToPeakPct !== null ? `${record.cycle.volRatio7dToPeakPct.toFixed(1)}%` : '—'} · 覆盖 ${record.cycle.days}d`
        : '日线覆盖待补充';
      const maskHex = (text: string): string => text.replace(LONG_HEX_IN_TEXT_RE, m => shortHex(m));
      const topEvidences = record.evidences.slice(0, 3).map(e => `• ${maskHex(e.summary)}`);
      const evidenceLines = topEvidences.length > 0 ? topEvidences : [`• ${cycleText}`];
      const reviewTag = isNonEvmReview ? '【非EVM需人工复核】' : '';
      const footnote = isNonEvmReview
        ? '非 EVM 需人工复核：老币二次洗盘且未执行 EVM RPC 合约/EOA 精确拆分，请核查早期完整历史高点、锁仓合约权限、DEX LP 与隐藏韩所冷仓。'
        : '老币补充池仅含公开研判摘要与短地址，请人工复核早期历史周期、解锁悬崖后再决定是否加入观察池。';

      const title = `【币种阶段研判·老币二次洗盘入池】[${record.symbol}] ${tierLabel}${reviewTag}`;
      const plain = `${title}：上线 ${ageText}，${ctrlLabel} ${ctrlText}，${floatLabel} ${floatText}，${windowLabel}，${cycleText}，链 ${record.chainNorm.toUpperCase()} (${contractText})。${evidenceLines.join(' ')}`;
      const card = buildFeishuCard({
        template: 'turquoise',
        title,
        subtitle: `${formatFeishuStamp(at)} · Binance Alpha >180 天老币二次窒息洗盘${isNonEvmReview ? ' · 非 EVM 轻穿透（需人工复核）' : ''}`,
        summary: plain,
        elements: [
          cardColumns([
            cardMetric(ctrlLabel, ctrlText, {
              color: isNonEvmReview ? 'orange' : 'blue',
              sub: `上线 ${ageText} · ${windowLabel}`,
            }),
            cardMetric(floatLabel, floatText, {
              sub: `${record.chainNorm.toUpperCase()} · ${contractText}`,
            }),
          ]),
          cardDivider(),
          cardText(`周期：${cycleText}`, 'normal', 'default'),
          ...evidenceLines.map(line => cardText(line, 'normal', 'default')),
          cardText(footnote, 'notation', 'grey'),
        ],
      });

      const historyTokenId = record.watchedTokenId
        ?? (record.alphaId ? `alpha:${record.alphaId}` : `alpha:${record.chainNorm}:${record.symbol.toLowerCase()}`);
      const row = deliver(historyTokenId, record.symbol, 'alpha_control_old_washout', 'opportunity', title, plain, card, at);
      if (row.delivered !== 'failed') {
        markTriggered(states, ruleKey, at, record.tier ?? 'old_washout');
      }
      return row;
    },
  };
}

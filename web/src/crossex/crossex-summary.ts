import { koreaFields } from '../../../src/crossex/korea.ts';
import type { HedgeOrderType, Job, MakerLeg, OrderType, PairConfig, Plan, Preview, ShortVenue, State,
} from '../../../src/crossex/types.ts';
import { isFokMode, isMakerMode, MAKER_MODES, makerQueueWaitMs, usesMarketHedge, usesQueuePricing,
} from '../../../src/crossex/types.ts';
import { baseCoinOf, canAutoResume, canRepriceContinuously, canRestoreClose, closeRestoreGrant, formatLegShort,
  formatPairLabel, hasContinuousReprice, isLegacyExecution, koreaPair, quoteCoinOf, resolveMakerLeg, resolvePair,
  resolveRoleSpecs, supportsMinSpread, usesAnyMarketHedge, usesGenericMarketHedge, VENUE_NAME as VENUE,
} from '../../../src/crossex/pair.ts';
import { quantityLabel, sizeLabel } from './crossex-format.ts';
import { taskQuantity } from './crossex-display.ts';

export function modeLabel(
  mode: Plan['mode'],
  short?: ShortVenue,
  hedgeOrderType?: OrderType,
  makerLeg?: MakerLeg,
  pair?: PairConfig,
  planHedgeType?: HedgeOrderType,
) {
  if (isMakerMode(mode)) {
    const market = hedgeOrderType === 'MARKET'
      || (hedgeOrderType === undefined && usesAnyMarketHedge({ mode, short: short ?? 'BINANCE', pair, makerLeg, hedgeOrderType: planHedgeType }));
    return MAKER_MODES[mode].label + (market ? ' + 市价' : ' + IOC');
  }
  return isFokMode(mode) ? '双 FOK' : '未知模式';
}

type RecoveryMode = 'generic' | 'restore' | 'prior' | 'none';

// 旧任务的自动核对授权不包含通用残腿处理。展示已有任务时只认本次确认窗口的授权。
export function jobRecovery(job: Job, now: number, recovering: boolean, binding?: string): RecoveryMode {
  if ((!recovering && job.status !== 'running') || job.stopRequested || !job.autoResume ||
      job.autoResume.until !== job.validUntil || !(now < job.validUntil) || !canAutoResume(job.plan)) return 'none';
  if (binding && closeRestoreGrant(job, binding)) return 'restore';
  return !isLegacyExecution(job.plan) && job.autoResume.generic === true ? 'generic' : 'prior';
}

export function genericResidualRule(plan: Plan) {
  return '按原号核清本批实际成交，' + (plan.action === 'open'
    ? '优先补差。连续至少 3 次补差失败且持续至少 3 秒后，只减本批多出的份额。'
    : '平仓补差只减仓。') + '证据不全转人工核对。';
}

function recoverySummary(plan: Plan, mode: RecoveryMode) {
  if (mode === 'none' || !canAutoResume(plan)) return [];
  const residual = !isLegacyExecution(plan) ? mode === 'generic' ? genericResidualRule(plan) : '出现单腿时停下转人工。'
    : plan.action === 'open' ? '出现单腿先按滑点上限补齐，连续 3 次补不上再只减仓平掉。'
    : mode === 'restore' && canRestoreClose(plan)
      ? '先只减 Binance 空仓。若合约规则明确拒单且零成交，将尝试在 Gate 按差额重新开多，受滑点上限约束。回补占用保证金，可能产生手续费，不计入已平股数。'
      : '出现单腿时只减仓平掉。';
  return ['中断或重启后按原号核清，自动继续。' + residual];
}

export function spreadTerms(plan: Pick<Plan, 'pair' | 'short' | 'mode' | 'makerLeg' | 'hedgeOrderType' | 'dividendMandate'>) {
  if (!supportsMinSpread(resolvePair(plan))) return null;
  if (isMakerMode(plan.mode) && !isLegacyExecution(plan)) {
    return {
      label: '挂单准入价差',
      admissionOnly: true,
      hint: usesGenericMarketHedge(plan)
        ? '价差和滑点只限制挂单。成交后直接市价对冲（无保护限价），实际成交价差可能低于门槛。'
        : '价差只限制挂单。成交后按最新盘口和滑点上限重算 IOC 限价，实际成交价差可能低于门槛。',
    };
  }
  return { label: '最低价差', admissionOnly: false, hint: '' };
}

export function makerRepriceHint(plan?: Plan | null, job?: Job) {
  if (!plan || (job && job.status !== 'running' && !job.autoResume && canRepriceContinuously(plan))) return '';
  const continuous = job ? hasContinuousReprice(job) : canRepriceContinuously(plan);
  return continuous ? '，确认撤单且零成交后，在 24 小时授权内持续追价' : '，核实零成交后最多追价 8 次';
}

export function exitSummary(plan: Plan, exitUntil?: number) {
  const rules = plan.exit;
  if (!rules) return [];
  const terms = [
    rules.closeSpreadBps !== undefined && '首批可成交平仓价差 ≥ ' + rules.closeSpreadBps + ' bp',
    rules.netProfitUsd !== undefined && '整组估算净收益 ≥ ' + rules.netProfitUsd + ' USD',
    rules.negativePeriods && '双腿已结算净资金费连续 ' + rules.negativePeriods + ' 期为负',
  ].filter(Boolean);
  return [
    '条件退出 · 任一满足即触发，余批不再等条件。' + terms.join('，或'),
    ...(rules.netProfitUsd !== undefined ? ['按本轮整组持仓的可成交深度估算，计入已收付资金费和实际手续费，平仓按每腿 ' + plan.feeBps + ' bp 估费。实际成交收益可能不同。'] : []),
    '条件退出任务运行、暂停、停止或待核时，均不能开启 ADL 自动只减。正常完成后须重新核实剩余持仓和开启资格。',
    '授权 ' + rules.days + ' 天' + (exitUntil ? '，截至 ' + new Date(exitUntil).toLocaleString() : '') +
      '。触发后最多执行 24 小时且不超过授权期限。暂停或重启后须重新预览。已成交部分仍尝试只减对冲，残腿转人工。',
  ];
}

type SummaryOptions = { portfolio?: State['portfolio']; recovery?: RecoveryMode; job?: Job; exitUntil?: number; adding?: boolean };

// 预览分项展示，确认、改参和任务记录仍使用完整文本。共用同一份执行条件和恢复授权。
export function planSections(plan: Plan, exitTriggered: boolean,
  { portfolio, recovery = canRestoreClose(plan) ? 'restore' : portfolio ? 'generic' : 'prior', job, exitUntil, adding }: SummaryOptions) {
  const opening = plan.action === 'open';
  const maker = isMakerMode(plan.mode) && MAKER_MODES[plan.mode].label;
  const resume = recoverySummary(plan, recovery);
  if (!isLegacyExecution(plan)) {
    const p = resolvePair(plan);
    const spread = spreadTerms(plan);
    const makerLeg = resolveMakerLeg(plan);
    const { makerSpec, hedgeSpec } = resolveRoleSpecs(p, makerLeg);
    const baseA = baseCoinOf(p.legA.symbol) ?? p.legA.symbol;
    const marketHedge = usesGenericMarketHedge(plan);
    const tracking = !!maker && !plan.dividendMandate && (koreaPair(p) || !!portfolio);
    const reprice = tracking ? makerRepriceHint(plan, job) : '';
    const chase = tracking ? `（私有 WS 监测成交，撤余核清后对冲${reprice}）` : '（单笔最长 45 秒）';
    return {
      title: (adding ? '' : opening ? '开仓 · ' : '只减平仓 · ') + formatPairLabel(p),
      orders: maker
        ? `${formatLegShort(makerSpec)} ${maker} 挂单，${formatLegShort(hedgeSpec)} ${marketHedge ? '按实际成交立即市价对冲（无保护限价）' : '按实际成交限价 IOC 对冲'}${chase}`
        : '双腿限价 FOK',
      size: `主腿 ${plan.qty} ${quantityLabel(baseA)}${makerLeg === 'B' ? `（锚定 ${formatLegShort(p.legA)}）` : ''}，每批最多 ${plan.slice} ${sizeLabel(baseA)}，间隔 ${plan.intervalSec} 秒`,
      terms: `${spread ? `${spread.label} ${plan.spreadBps} bp` : '最低价差不适用'}，${marketHedge ? '挂单前对冲' : ''}滑点上限 ${plan.slippageBps} bp`,
      conditions: [
        ...(koreaPair(p) ? ['开仓偏离容限 2%，未对冲时限从挂单起算，超时撤余核单。', ...(exitTriggered ? ['退出条件已触发，恢复后继续只减，不再等待门槛。'] : []), ...Object.entries(plan.korea ?? {}).filter(([key]) => !exitTriggered || key.startsWith('maxNaked')).map(([k, v]) => koreaFields[k as keyof typeof koreaFields] + ' ' + v)] : []),
        ...exitSummary(plan, exitUntil ?? job?.conditionalExit?.until),
      ],
      hint: spread?.hint, resume, reprice, tracking,
      resumeBrief: resume.length > 0 && recovery === 'generic' && opening
        ? '中断核清后自动继续，优先补差，必要时只减本批多余量' : undefined,
    };
  }
  const marketHedge = usesMarketHedge(plan);
  return {
    title: opening ? (adding ? '' : '开仓 · ') + '买入 Gate，卖出 ' + VENUE[plan.short]
      : (canRestoreClose(plan) && recovery !== 'prior' ? '分批平仓' : '只减平仓') + ' · 卖出 Gate，买入 ' + VENUE[plan.short],
    orders: maker
      ? 'Gate ' + maker + ' 挂单，' + VENUE[plan.short] + (marketHedge ? ' 按实际成交增量立即用市价单对冲（无保护限价）' : ' 按实际成交增量用限价 IOC 对冲')
      : '双腿限价 FOK',
    size: '每腿 ' + plan.qty + ' 股 KORU，每批最多 ' + plan.slice + ' 股，间隔 ' + plan.intervalSec + ' 秒',
    terms: '最低价差 ' + plan.spreadBps + ' bp，' + (marketHedge
      ? '挂单前对冲滑点上限 ' + plan.slippageBps + ' bp（市价单不设限价）'
      : (maker ? '对冲' : '单腿') + '滑点上限 ' + plan.slippageBps + ' bp'),
    conditions: usesQueuePricing(plan) ? [
      `优先在${opening ? '买一上方' : '卖一下方'}一档排队，未成交时 ${makerQueueWaitMs(plan) / 1000} 秒后重估追价。Binance 原生最优价可提前触发保护撤单。`,
    ] : [],
    resume, reprice: '', tracking: false,
  };
}

export function summary(plan: Plan, exitTriggered = false, options: SummaryOptions = {}) {
  const { title, orders, size, terms, conditions, hint, resume } = planSections(plan, exitTriggered, options);
  return [title, orders, size, terms, ...conditions, hint, ...resume].filter(Boolean).join('\n');
}

export function previewLegs({ plan, pricing }: Preview): [string, string] {
  const maker = isMakerMode(plan.mode) && MAKER_MODES[plan.mode].label;
  const quantity = (qty?: string) => qty == null ? '—' : taskQuantity(qty);
  if (isLegacyExecution(plan)) {
    const first = '预览首批 ' + quantity(pricing.next) + ' 股，Gate ' + (maker ? maker + ' 挂单价 ' : '限价 ') + (pricing.gateLimit ?? '—');
    return maker && usesMarketHedge(plan)
      ? [first + ' USDT', VENUE[plan.short] + ' 市价立即对冲（当前吃单末档 ' + (pricing.shortEstimate ?? '—') + ' USDT，无保护限价）']
      : [first, VENUE[plan.short] + (maker ? ' IOC 保护价 ' : ' 限价 ') + (pricing.shortLimit ?? '—') + ' USDT'];
  }
  const p = resolvePair(plan);
  const qa = quoteCoinOf(p.legA.symbol) ?? 'USD';
  const qb = quoteCoinOf(p.legB.symbol) ?? 'USD';
  if (!maker) return [
    `预览首批主腿 ${quantity(pricing.next)} ${sizeLabel(baseCoinOf(p.legA.symbol) ?? p.legA.symbol)}，${formatLegShort(p.legA)} 限价 ${pricing.gateLimit ?? '—'} ${qa}`,
    `${formatLegShort(p.legB)} 限价 ${pricing.shortLimit ?? '—'} ${qb}`,
  ];
  const makerLeg = resolveMakerLeg(plan);
  const { makerSpec, hedgeSpec } = resolveRoleSpecs(p, makerLeg);
  const onA = makerLeg === 'A';
  const qty = quantity(onA ? pricing.next : pricing.nextB);
  const unit = sizeLabel(baseCoinOf(makerSpec.symbol) ?? makerSpec.symbol);
  const price = (onA ? pricing.gateLimit : pricing.shortLimit) ?? '—';
  const first = `首批 ${formatLegShort(makerSpec)} ${qty} ${unit}（${maker} 挂单价 ${price} ${onA ? qa : qb}）`;
  const quote = onA ? qb : qa;
  if (usesGenericMarketHedge(plan)) {
    return [first, `${formatLegShort(hedgeSpec)} 市价立即对冲（当前吃单末档 ${pricing.shortEstimate ?? '—'} ${quote}，无保护限价）`];
  }
  const hedgePx = (onA ? pricing.shortLimit : pricing.gateLimit) ?? '—';
  const limitLabel = spreadTerms(plan)?.admissionOnly ? 'IOC 试算限价' : 'IOC 保护价';
  return [first, `${formatLegShort(hedgeSpec)} ${limitLabel} ${hedgePx} ${quote}`];
}

export function previewLimits(preview: Preview) {
  return previewLegs(preview).join('，') + '。';
}

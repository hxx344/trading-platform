import { D } from '../../../src/crossex/pair-pricing.ts';
import { baseCoinOf, formatLegShort, isLegacyExecution, isLegacyKoruPair, koreaPair, resolveMakerLeg,
  resolvePair, usesAnyMarketHedge } from '../../../src/crossex/pair.ts';
import { isMakerMode, MAKER_DUST_MS, MAKER_TTL_MS, type Preview, type State } from '../../../src/crossex/types.ts';
import { taskQuantity } from './crossex-display.ts';
import { num, quantityLabel, shareUnit, sizeLabel } from './crossex-format.ts';
import { planSections, previewLegs } from './crossex-summary.ts';

export function CrossExPreview({ preview, adding, existingQty, portfolio }: {
  preview: Preview; adding: boolean; existingQty: string | null; portfolio?: State['portfolio'];
}) {
  const { plan, pricing, account } = preview;
  const pair = resolvePair(plan);
  const legacy = isLegacyExecution(plan);
  const maker = isMakerMode(plan.mode);
  const market = usesAnyMarketHedge(plan);
  const opening = plan.action === 'open';
  const base = baseCoinOf(pair.legA.symbol) ?? pair.legA.symbol;
  const separateShares = shareUnit(base) && base !== baseCoinOf(pair.legB.symbol);
  const unit = separateShares ? quantityLabel(base) : sizeLabel(base);
  const currency = legacy ? 'USDT' : 'USD';
  const { title, terms, hint, conditions, resume, resumeBrief, tracking, reprice } =
    planSections(plan, false, { portfolio, exitUntil: preview.exitUntil, adding });
  const [first, second] = previewLegs(preview);
  const makerOnB = maker && resolveMakerLeg(plan) === 'B';
  const korea = koreaPair(pair);
  const batch = taskQuantity(plan.slice) + ' ' + unit;
  return <>
    <div className="cx-preview-plan">
      <strong>{legacy ? 'KORU · ' : adding && makerOnB ? '主腿 ' : ''}{title}</strong>
      {opening && existingQty
        ? <div>{isLegacyKoruPair(pair) ? '每腿' : '主腿'}持仓 {taskQuantity(existingQty)} + <b>{taskQuantity(plan.qty)}</b> = <b>{taskQuantity(new D(existingQty).plus(plan.qty).toFixed())} {unit}</b></div>
        : <div>{legacy ? '每腿' : makerOnB && !separateShares ? '主腿 ' + formatLegShort(pair.legA) : '主腿'} <b>{taskQuantity(plan.qty)} {unit}</b></div>}
      <div>{separateShares && '主腿'}每批最多 {batch}，间隔 {plan.intervalSec} 秒</div>
      <div>{terms}</div>
      <div>{!maker && '双腿限价 FOK · '}{first}<br />{second}</div>
    </div>
    <dl className="cx-preview-margin">
      <div><dt>可用保证金</dt><dd>{num(account.available, 2)} {currency}</dd></div>
      <div><dt>挂单初始保证金</dt><dd>{num(pricing.orderIM, 2)} {currency}</dd></div>
      {opening && <div><dt>所需保证金（含缓冲）</dt><dd><b>{num(pricing.requiredMargin, 2)} {currency}</b></dd></div>}
    </dl>
    {conditions.length > 0 && <div className="cx-pre">{conditions.join('\n')}</div>}
    {maker && <div className="cx-preview-plan">
      <div><b className="cx-warn">{separateShares && '按主腿计，'}单批最多 {batch} 未对冲。</b>
        {market ? '市价可能大幅偏离预估。深度不足、对冲未足额或零头不足起订可能留下残腿。'
          : 'IOC 未足额成交或零头不足起订可能留下残腿。'}
        {hint && (market ? '价差与滑点仅限挂单，成交价差可能低于门槛。' : hint)}
      </div>
      <small>{plan.mode === 'rpi' ? '需 RPI 做市权限' : '无需 RPI 权限'}，拒单不换模式。
        {korea ? '部分成交撤余，确认终态后按净成交对冲' : legacy
          ? `挂单最长 ${MAKER_TTL_MS / 1000} 秒，零头最多累计 ${MAKER_DUST_MS / 1000} 秒。重挂按最新盘口定价。`
          : `单笔挂单最长 ${MAKER_TTL_MS / 1000} 秒，超时或停止时撤余核单。`}
        {tracking && !korea && '撤余核清后按成交量对冲'}{reprice}{(tracking || korea) && '。'}
      </small>
    </div>}
    {resumeBrief
      ? <details className="cx-advanced"><summary>{resumeBrief}</summary><small>{resume.join('')}</small></details>
      : resume.length > 0 && <div>{resume.join('')}</div>}
  </>;
}

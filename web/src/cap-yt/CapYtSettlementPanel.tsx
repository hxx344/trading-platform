import type { CapYtSnapshotView } from '../../../src/cap-yt/model.ts';
import { currentSale } from './cap-yt-sale.ts';
import { fmtCapQty, fmtDateTime, fmtIsoShort, fmtPct, fmtPriceUsd, fmtSignedUsd, fmtUsd } from './cap-yt-form.ts';

export function CapYtSettlementPanel({ data, ready, now, salePct, delayNote }: {
  data: CapYtSnapshotView; ready: boolean; now: number; salePct: string; delayNote: string | null;
}) {
  const { campaign, hedge, wallets, storage } = data;
  const s = ready ? data.settlement : null;
  const sale = ready ? currentSale(data, now, salePct) : null;
  const estimate = typeof sale === 'string' ? null : sale;
  const overrides = wallets.filter(w => w.claimedYieldOverrideUsd != null).length;
  const pending = Math.max(0, ...wallets.map(w => w.interestPendingBlocks ?? 0));
  const finalizedAt = wallets.find(w => w.interestFinalizedAt != null)?.interestFinalizedAt;
  const waiting = wallets.filter(w => w.claimedYieldUsd == null);
  const hasPrevious = waiting.length > 0 && waiting.every(w => w.lastClaimedYieldUsd != null && w.lastInterestAt != null);
  const previous = hasPrevious ? wallets.reduce((sum, w) => sum + (w.claimedYieldUsd ?? w.lastClaimedYieldUsd ?? 0), 0) : null;
  const previousAt = hasPrevious ? Math.min(...waiting.map(w => w.lastInterestAt!)) : null;
  const verified = wallets.length > 0 && wallets.every(w => w.interestSource === 'pendle');
  const hasMatch = (data.saleBasis?.matchedValue ?? s?.matchedCap ?? 0) > 0;
  const notes: string[] = [];
  if (s) {
    if (s.missingCosts) notes.push(`${s.missingCosts} 个钱包缺少原始投入`);
    if (s.missingClaims) {
      const interestIssue = wallets.find(w => w.interestIssue)?.interestIssue;
      if (pending) notes.push(`底息回溯还剩 ${fmtCapQty(pending, 0)} 块`);
      if (interestIssue || !pending) notes.push((interestIssue ?? '底息历史尚未核清') + '，可按钱包补录');
    }
    if (s.cashIssue) notes.push(s.cashIssue);
    if (s.cash && hedge.positions.some(h => h.source === 'manual' || !h.id.startsWith('asset:binance:') || h.symbol !== 'CAPUSDT')) {
      notes.push('其他合约和手动空单仅计锁价，历史收支仅含 Binance CAPUSDT');
    }
    if (!(data.saleBasis?.confirmed ?? s.confirmedCap)) notes.push('暂无官方已分配 CAP');
    if (s.matchedCap === null) notes.push(hedge.positions.some(h => h.markDependentQty)
      ? '空单含随标记价变化的折算数量，暂停锁价核算' : '等待空单持仓更新');
    else if (!hasMatch && s.matchedCap === 0 && s.confirmedCap) notes.push('当前没有空单可配对');
    else if (s.matchedValueUsd === null) notes.push('部分空单缺少开仓价');
  }
  const hold = s?.hold;
  const surplus = hold?.recoverySurplusUsd ?? null;
  if (hasPrevious) notes.push(`底息待更新，沿用上次核实金额展示（${fmtDateTime(previousAt)}），暂不计入本次盈亏`);
  if (s && !hold) notes.push('等待有效的奖励池和全网份额');
  if (hold && hold.futureYieldUsd === null) notes.push('等待 Pendle 底层 APY 更新后估算后续底息与到期成本');
  if (hold?.excessShortCap) notes.push(`到期预计仍有 ${fmtCapQty(hold.excessShortCap, 4)} CAP 超额空单`);
  return <section className="panel capyt-panel" aria-label="当前锁定盈亏与 CAP 成本">
    <div className="section-head">
      <div className="capyt-head-title-row">
        <h2>现在卖出 YT</h2>
        <span className="capyt-badge info">估算</span>
        {estimate && delayNote ? <span className="capyt-meta capyt-warn-text">{delayNote}</span> : null}
      </div>
      <button type="button" className="button secondary xs" onClick={() => {
        const table = document.getElementById('capyt-wallets');
        table?.scrollIntoView({ block: 'center' });
        table?.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus();
      }}>填写投入与底息</button>
    </div>
    {!s && hasPrevious && <p className="capyt-note capyt-warn-text">底息上次核实 {fmtUsd(previous)} · {fmtDateTime(previousAt)} · 待更新</p>}
    {!s ? <p className="capyt-note">{storage.degraded ? '等待本地记录恢复' : '等待钱包、链上余额和官方奖励快照核对完成'}</p> : <>
      <dl className="capyt-kv-grid capyt-settlement capyt-now num" aria-label="现在卖出 YT 测算">
        <div><dt>CAP 净成本价</dt><dd>{fmtUsd(estimate?.cost ?? null, 6)}</dd></div>
        <div><dt>预计锁定利润</dt><dd><strong className={estimate?.locked == null ? '' : estimate.locked >= 0 ? 'capyt-pos' : 'capyt-neg'}>
          {fmtSignedUsd(estimate?.locked ?? null)}
        </strong></dd></div>
        <div><dt>卖出 YT 预计净回款</dt><dd>{fmtUsd(estimate?.proceeds ?? null)}</dd></div>
        <div><dt>卖出后剩余净投入</dt><dd>{fmtUsd(estimate?.remaining ?? null)}</dd></div>
      </dl>
      {estimate ? <p className="capyt-note">
        按 {fmtPriceUsd(estimate.price, 7)} 卖出全部 YT，扣除手续费与滑点 {fmtPct(estimate.loss * 100)}。
        预计锁定利润 = 配对金额 − 剩余净投入，不计未配对 CAP 市值、未来资金费和交割费用。
      </p> : <p className="capyt-note err">{typeof sale === 'string' ? sale : null}</p>}
      <p className="capyt-note">
        按 {fmtIsoShort(campaign.asOf)} 官方已分配 {fmtCapQty(s.confirmedCap, 2)} CAP 核算。
        {s.excessShortCap ? <span className="capyt-warn-text">现在卖出将有 {fmtCapQty(s.excessShortCap, 4)} CAP 超额空单。</span> : null}
        {s.lockedPnlUsd !== null && <span>当前{hasMatch ? '已配对部分净盈亏' : '已清仓净收支'} <strong>{fmtSignedUsd(s.lockedPnlUsd)}</strong>。</span>}
      </p>
      <h3 className="capyt-hold-title">持有 YT 至到期 · 按当前全网规模估算</h3>
      <dl className="capyt-kv-grid capyt-settlement num" aria-label="持有 YT 至到期">
        <div><dt>预计到期 CAP 总量</dt><dd>{fmtCapQty(hold?.totalCap ?? null, 2)}</dd></div>
        <div><dt>官方已分配 CAP</dt><dd>{fmtCapQty(s.confirmedCap, 2)}</dd></div>
        <div><dt>快照后至到期预计新增 CAP</dt><dd>{fmtCapQty(hold?.addedCap ?? null, 2)}</dd></div>
        <div><dt>预计到期净盈亏 · CAP 现价</dt><dd><strong className={hold?.netPnlUsd == null ? '' : hold.netPnlUsd >= 0 ? 'capyt-pos' : 'capyt-neg'}>{fmtSignedUsd(hold?.netPnlUsd ?? null)}</strong></dd></div>
        <div><dt>预计 CAP 净成本价</dt><dd>{fmtUsd(hold?.costPerCapUsd ?? null, 6)}</dd></div>
        <div><dt>预计配对部分净盈亏</dt><dd>{fmtSignedUsd(hold?.matchedPnlUsd ?? null)}</dd></div>
        <div><dt>{surplus === null ? '全额回本差额' : surplus < 0 ? '仅靠配对还差' : '仅靠配对结余'}</dt><dd>{fmtUsd(surplus === null ? null : Math.abs(surplus))}</dd></div>
        <div><dt>未配对 CAP 预计剩余成本价</dt><dd>{fmtUsd(hold?.remainingCostPerCapUsd ?? null, 6)}</dd></div>
        <div><dt>累计已领 YT 底息{hasPrevious ? ' · 待更新' : overrides ? ` · ${overrides} 户补录` : verified ? ' · Pendle 回执' : ' · 链上'}</dt><dd>{fmtUsd(s.claimedYieldUsd ?? previous)}</dd></div>
        <div><dt>预计后续 YT 底息</dt><dd>{fmtUsd(hold?.futureYieldUsd ?? null)}</dd></div>
        <div><dt>预计到期净投入</dt><dd>{fmtUsd(hold?.netCostUsd ?? null)}</dd></div>
        <div><dt>预计配对 CAP / 配对金额</dt><dd>{fmtCapQty(hold?.matchedCap ?? null, 2)} / {fmtUsd(hold?.matchedValueUsd ?? null)}</dd></div>
        {s.cash !== undefined && <>
          <div><dt>已结算资金费</dt><dd>{fmtSignedUsd(s.cash?.fundingUsd ?? null)}</dd></div>
          <div><dt>成交手续费</dt><dd>{fmtSignedUsd(s.cash?.feesUsd ?? null)}</dd></div>
          <div><dt>已实现平仓盈亏</dt><dd>{fmtSignedUsd(s.cash?.realizedUsd ?? null)}</dd></div>
          <div><dt>空单历史净收支</dt><dd>{fmtSignedUsd(s.cash?.netUsd ?? null)}</dd></div>
        </>}
      </dl>
      {s.cash && <p className="capyt-note">
        Binance CAPUSDT 空单 · {fmtDateTime(s.cash.from)} 至 {fmtDateTime(s.cash.at)} · {s.cash.trades} 笔成交、{s.cash.fundingEvents} 笔资金费，含已清仓轮次。收款为正，支出为负。
        {s.cash.bnbEstimated ? 'BNB 手续费按成交分钟开盘价估算。' : ''}
      </p>}
      {notes.length ? <p className="capyt-note"><span className="capyt-badge warn">{notes.join(' · ')}</span></p> : null}
      <p className="capyt-footnote">
        {finalizedAt != null ? `底息链上已确认至 ${fmtDateTime(finalizedAt)}，之后领取的部分待确认。` : ''}
        按当前奖励池和全网规模持有至到期，预计新增含官方快照后的外推。净投入扣除已领和预计后续底息、空单历史净收支。
        {data.wallets.some(w => w.pendingEligibility) && '未来份额假设当前链上持仓均取得资格。'}
        {hold?.matchedValueUsd != null && hold.matchedValueUsd > 0 && <>按现有空单均价 {fmtPriceUsd(hedge.weightedEntryPriceUsd, 6)} 配对，配对盈亏按数量分摊扣息后的投入并计入全部历史净收支。</>}
        到期净盈亏按 CAP 现价估值未配对部分及超额空单，不计未来费用和基差。预计奖励尚未锁定。
      </p>
    </>}
  </section>;
}

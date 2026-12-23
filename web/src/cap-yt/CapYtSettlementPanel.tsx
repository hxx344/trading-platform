import type { CapYtSnapshotView } from '../../../src/cap-yt/model.ts';
import { fmtCapQty, fmtDateTime, fmtIsoShort, fmtPriceUsd, fmtSignedUsd, fmtUsd } from './cap-yt-form.ts';

export function CapYtSettlementPanel({ data, ready }: { data: CapYtSnapshotView; ready: boolean }) {
  const { campaign, hedge, wallets, storage } = data;
  const s = ready ? data.settlement : null;
  const overrides = wallets.filter(w => w.claimedYieldOverrideUsd != null).length;
  const pending = Math.max(0, ...wallets.map(w => w.interestPendingBlocks ?? 0));
  const finalizedAt = wallets.find(w => w.interestFinalizedAt != null)?.interestFinalizedAt;
  const notes: string[] = [];
  if (s) {
    if (s.missingCosts) notes.push(`${s.missingCosts} 个钱包缺少原始投入`);
    if (s.missingClaims) notes.push(pending ? `底息回溯还剩 ${fmtCapQty(pending, 0)} 块` : '底息历史或汇率未核清，可按钱包补录');
    if (!s.confirmedCap) notes.push('暂无官方已分配 CAP');
    if (s.matchedCap === null) notes.push(hedge.positions.some(h => h.markDependentQty)
      ? '空单含随标记价变化的折算数量，暂停锁价核算' : '等待空单持仓更新');
    else if (s.matchedCap === 0 && s.confirmedCap) notes.push('当前没有空单可配对');
    else if (s.matchedValueUsd === null) notes.push('部分空单缺少开仓价');
    if (s.excessShortCap) notes.push(`超额空单 ${fmtCapQty(s.excessShortCap, 4)} CAP 未计入锁定，仍有价格风险`);
  }
  const surplus = s?.recoverySurplusUsd ?? null;
  return <section className="panel capyt-panel" aria-label="当前锁定盈亏与 CAP 成本">
    <div className="section-head">
      <h2>当前锁定盈亏与 CAP 成本</h2>
      <button type="button" className="button secondary xs" onClick={() => {
        const table = document.getElementById('capyt-wallets');
        table?.scrollIntoView({ block: 'center' });
        table?.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus();
      }}>填写投入与底息</button>
    </div>
    {!s ? <p className="capyt-note">{storage.degraded ? '等待本地记录恢复' : '等待钱包、链上余额和官方奖励快照核对完成'}</p> : <>
      <dl className="capyt-kv-grid capyt-settlement num">
        <div>
          <dt>已配对锁定盈亏</dt>
          <dd><strong className={s.lockedPnlUsd === null ? '' : s.lockedPnlUsd >= 0 ? 'capyt-pos' : 'capyt-neg'}>{fmtSignedUsd(s.lockedPnlUsd)}</strong></dd>
        </div>
        <div><dt>已分配 CAP 成本价</dt><dd>{fmtUsd(s.costPerCapUsd, 6)}</dd></div>
        <div><dt>{surplus === null ? '全额回本差额' : surplus < 0 ? '距收回全部投入还差' : '覆盖全部投入后结余'}</dt><dd>{fmtUsd(surplus === null ? null : Math.abs(surplus))}</dd></div>
        <div><dt>未配对 CAP 剩余成本价</dt><dd>{fmtUsd(s.remainingCostPerCapUsd, 6)}</dd></div>
        <div><dt>累计已领 YT 底息{overrides ? ` · ${overrides} 户补录` : ' · 链上'}</dt><dd>{fmtUsd(s.claimedYieldUsd)}</dd></div>
        <div><dt>扣除已领息后净投入</dt><dd>{fmtUsd(s.netCostUsd)}</dd></div>
        <div><dt>已配对 / 官方已分配 CAP</dt><dd>{fmtCapQty(s.matchedCap, 2)} / {fmtCapQty(s.confirmedCap, 2)}</dd></div>
        <div><dt>配对金额 / 空单均价</dt><dd>{fmtUsd(s.matchedValueUsd)} / {fmtPriceUsd(s.matchedValueUsd != null && s.matchedCap ? hedge.weightedEntryPriceUsd : null, 6)}</dd></div>
      </dl>
      {notes.length ? <p className="capyt-note"><span className="capyt-badge warn">{notes.join(' · ')}</span></p> : null}
      <p className="capyt-footnote">
        {finalizedAt != null ? `底息链上已确认至 ${fmtDateTime(finalizedAt)}，之后领取的部分待确认。` : ''}
        按 {fmtIsoShort(campaign.asOf)} 官方分配量平摊净投入。锁定盈亏 = 配对量 ×（空单均价 − 成本价），假设持有至兑付。
        不含小时内外推、剩余 YT 市值、未领息、资金费、交易费和历史平仓盈亏。
      </p>
    </>}
  </section>;
}

import { useListFilters } from '../shared/use-list-filters.ts';
import { Download, Layers, ListOrdered } from 'lucide-react';
import {
  analyticsExportFilename, analyticsExportUrl, formatSignedPct, formatSignedUsd, formatUsd,
  type AnalyticsOverviewReport, type StrategyAttributionRow,
} from './analytics-model.ts';

const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const when = (n?: number | null) => n != null && Number.isFinite(n) ? time.format(n) : '—';
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const tone = (n: number | null | undefined) => n == null || !Number.isFinite(n) || n === 0 ? '' : n > 0 ? 'an-up' : 'an-down';

type EffSortKey = 'score' | 'netUsd' | 'trades' | 'principalUsd' | 'returnPct' | 'simpleAnnualPct' | 'realizedDrawdownUsd' | 'grossPnlUsd' | 'turnoverUsd' | 'afterFeesUsd';

function RankTable({ rows, principal }: { rows: StrategyAttributionRow[]; principal: boolean }) {
  const [sort, changeSort] = useListFilters(principal ? 'analytics.principal' : 'analytics.turnover', {
    key: principal
      ? ['score', 'netUsd', 'trades', 'principalUsd', 'returnPct', 'simpleAnnualPct', 'realizedDrawdownUsd'] as const
      : ['score', 'grossPnlUsd', 'turnoverUsd', 'afterFeesUsd'] as const,
    dir: ['desc', 'asc'],
  });
  const base = rows.flatMap(row => {
    const score = principal ? row.efficiency?.dailyPer10k :
      row.grossPnlUsd != null && row.turnoverUsd && row.turnoverUsd > 0 ? 10_000 * row.grossPnlUsd / row.turnoverUsd : null;
    return score != null && Number.isFinite(score) ? [{ row, score }] : [];
  });
  if (!base.length) return <p className="an-book-empty">{principal
    ? '本期没有本金、持有时长和费用都齐全的实盘平仓记录。'
    : '本期没有同时核清成交额和已平毛额的策略。'}</p>;
  const valOf = (item: { row: StrategyAttributionRow; score: number }, key: EffSortKey): number => {
    const e = item.row.efficiency;
    switch (key) {
      case 'score': return item.score;
      case 'netUsd': return e?.netUsd ?? -Infinity;
      case 'trades': return e?.trades ?? -Infinity;
      case 'principalUsd': return e?.principalUsd ?? -Infinity;
      case 'returnPct': return e?.returnPct ?? -Infinity;
      case 'simpleAnnualPct': return e?.simpleAnnualPct ?? -Infinity;
      case 'realizedDrawdownUsd': return e?.realizedDrawdownUsd ?? -Infinity;
      case 'grossPnlUsd': return item.row.grossPnlUsd ?? -Infinity;
      case 'turnoverUsd': return item.row.turnoverUsd ?? -Infinity;
      case 'afterFeesUsd': return item.row.afterFeesUsd ?? -Infinity;
    }
  };
  const ranked = [...base].sort((a, b) => {
    const diff = valOf(b, sort.key) - valOf(a, sort.key);
    return sort.dir === 'desc' ? diff : -diff;
  });
  const toggle = (key: EffSortKey) => changeSort({ key, dir: sort.key === key && sort.dir === 'desc' ? 'asc' : 'desc' });
  const ariaOf = (key: EffSortKey): 'ascending' | 'descending' | 'none' => sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
  const headBtn = (key: EffSortKey, label: string) => (
    <th className="num" aria-sort={ariaOf(key)}>
      <button type="button" className={`an-sort-btn${sort.key === key ? ' active' : ''}`} onClick={() => toggle(key)}>
        {label}<span>{sort.key === key ? (sort.dir === 'desc' ? '↓' : '↑') : '↕'}</span>
      </button>
    </th>
  );
  return <div className="table-wrap">
    <table className="data an-book-table" data-efficiency-table="">
      <thead><tr>
        <th>顺位</th><th>策略</th>{headBtn('score', principal ? '每万美元日收益' : '每万美元成交毛额')}
        {principal ? <>
          {headBtn('netUsd', '已平净额')}{headBtn('trades', '回合')}{headBtn('principalUsd', '累计投入')}
          <th className="num">本金日</th><th className="num">平均占用</th><th className="num">峰值占用</th>
          {headBtn('returnPct', '投入回报')}{headBtn('simpleAnnualPct', '简单年化')}{headBtn('realizedDrawdownUsd', '已实现最大回撤')}
        </> : <>
          {headBtn('grossPnlUsd', '已平毛额')}{headBtn('turnoverUsd', '成交额')}<th className="num">交易费</th>
          {headBtn('afterFeesUsd', '扣交易费后')}<th className="num">已结资金费</th>
        </>}
      </tr></thead>
      <tbody>{ranked.map(({ row: r, score }, i) => {
        const e = r.efficiency;
        return <tr key={r.module}>
          <td>{i + 1}</td><th scope="row"><a href={r.href}>{r.label}</a></th>
          <td className={`num ${tone(score)}`}>{formatSignedUsd(score)}</td>
          {principal && e ? <>
            <td className={`num ${tone(e.netUsd)}`}>{formatSignedUsd(e.netUsd)}</td><td className="num">{e.trades}</td>
            <td className="num">{formatUsd(e.principalUsd)}</td><td className="num">{number.format(e.capitalDays)}</td>
            <td className="num">{formatUsd(e.averageUsd)}</td><td className="num">{formatUsd(e.peakUsd)}</td>
            <td className={`num ${tone(e.returnPct)}`}>{formatSignedPct(e.returnPct)}</td><td className={`num ${tone(e.simpleAnnualPct)}`}>{formatSignedPct(e.simpleAnnualPct)}</td>
            <td className="num">{formatUsd(e.realizedDrawdownUsd)}</td>
          </> : <>
            <td className={`num ${tone(r.grossPnlUsd)}`}>{formatSignedUsd(r.grossPnlUsd)}</td><td className="num">{formatUsd(r.turnoverUsd)}</td>
            <td className="num">{formatUsd(r.feesUsd)}</td><td className={`num ${tone(r.afterFeesUsd)}`}>{formatSignedUsd(r.afterFeesUsd)}</td>
            <td className={`num ${tone(r.fundingUsd)}`}>{formatSignedUsd(r.fundingUsd)}</td>
          </>}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

export function CapitalAndAccounts({ report }: { report: AnalyticsOverviewReport }) {
  const [{ principal }, changeDisplay] = useListFilters('analytics.capital', { principal: true });
  const { portfolio, attribution, range } = report;
  const rows = attribution.modules.filter(r => r.enabled && !r.paperOnly);
  const holdings = attribution.sharedHoldings ?? [];
  const statements = attribution.oilSettlements ?? [];
  const legs = attribution.modules.flatMap(r => (r.balances ?? []).map(b => ({ r, b })));
  const source = rows.filter(r => r.balances?.length || r.sampledAt || r.turnoverUsd != null);
  const pending = holdings.filter(h => h.uncertain).length;
  const unranked = rows.filter(r => r.tradeCount && (principal ? !r.efficiency : !r.turnoverUsd || r.grossPnlUsd == null));

  return <>
    <section className="panel an-book" data-analytics-efficiency="">
      <header className="panel-heading">
        <h2><ListOrdered size={16} aria-hidden="true" />资金效率</h2>
        <div className="an-range-group" role="group" aria-label="资金效率排名口径">
          {[true, false].map(v => <button type="button" key={String(v)} className={'an-range-btn' + (principal === v ? ' active' : '')}
            aria-pressed={principal === v} onClick={() => changeDisplay({ principal: v })}>{v ? '已平本金' : '名义成交额'}</button>)}
        </div>
      </header>
      <div className="an-book-period">
        <span>北京时间　{report.windowStartMs == null ? '最早留存' : when(report.windowStartMs)} 至 {when(report.windowEndMs)}</span>
        <span>资产日快照　{portfolio.startDate && portfolio.endDate ? portfolio.startDate + ' 至 ' + portfolio.endDate : '暂无'}</span>
      </div>
      <RankTable key={principal ? 'principal' : 'turnover'} rows={rows} principal={principal} />
      <div className="an-book-copy">{principal
        ? '按窗口内已平实盘的净额 ÷ 全持有期本金日 × 10,000 排序。平均占用按首开至末平计算，同时持有的本金相加。简单年化按 365 天折算，短期样本波动较大。'
        : '已平毛额 ÷ 窗口内开平成交额 × 10,000。分母包含尚未平仓的交易，不能用作本金回报。扣交易费后仍未计入资金费和股息。'}
        {principal && <p>目前可核对 Apyx CoW 的入场 USDC 和循环贷的自有资金。对冲手续费按执行库费率估算，投入不含对冲保证金。已实现回撤只计平仓时点。</p>}
        {unranked.length > 0 && <p>缺少{principal ? '本金、时长或完整结算' : '可核成交额或毛额'}，未排名的策略有 {unranked.map(r => r.label).join('、')}。</p>}
      </div>
    </section>
    {(legs.length > 0 || holdings.length > 0 || statements.length > 0 || source.length > 0) && <section className="panel an-book" data-analytics-holdings="">
      <header className="panel-heading">
        <h2><Layers size={15} aria-hidden="true" />成交与持仓核对</h2>
        <div className="an-panel-actions">
          {(['csv', 'json'] as const).map(fmt => <a className="an-export-btn" key={fmt}
            href={analyticsExportUrl('positions', range, fmt)} download={analyticsExportFilename('positions', range, fmt)}
            data-export-link={'positions-' + fmt}><Download size={13} aria-hidden="true" />明细 {fmt.toUpperCase()}</a>)}
        </div>
      </header>
      {!!source.length && <div className="table-wrap"><table className="data an-book-table">
        <thead><tr><th>策略</th><th className="num">成交额</th><th className="num">已平毛额</th>
          <th className="num">扣交易费后</th><th className="num">当前浮盈亏</th>
          <th className="num">当前初始保证金</th><th>持仓采样（北京）</th></tr></thead>
        <tbody>{source.map(r => <tr key={r.module}><th scope="row"><a href={r.href}>{r.label}</a></th>
          <td className="num">{formatUsd(r.turnoverUsd)}</td><td className={`num ${tone(r.grossPnlUsd)}`}>{formatSignedUsd(r.grossPnlUsd)}</td>
          <td className={`num ${tone(r.afterFeesUsd)}`}>{formatSignedUsd(r.afterFeesUsd)}</td><td className={`num ${tone(r.unrealizedUsd)}`}>{formatSignedUsd(r.unrealizedUsd)}</td>
          <td className="num">{formatUsd(r.marginUsd)}</td><td>{when(r.sampledAt)}</td></tr>)}</tbody>
      </table></div>}
      {!!holdings.length && <>
        <h3>原油与金油共仓 {pending > 0 && <span className="an-pill partial">{pending} 项待核</span>}</h3>
        <div className="table-wrap"><table className="data an-book-table" data-shared-holdings="">
          <thead><tr><th>账户别名</th><th>合约</th><th>方向</th><th className="num">原油</th><th className="num">金油</th>
            <th className="num">场所实仓</th><th className="num">未归属</th><th>状态</th><th>采样（北京）</th></tr></thead>
          <tbody>{holdings.map((h, i) => <tr key={i}><td>{h.account}</td><td>{h.contract}</td><td>{h.side === 'long' ? '多' : '空'}</td>
            <td className="num">{h.oil}</td><td className="num">{h.goldoil}</td><td className="num">{h.actual ?? '—'}</td>
            <td className="num">{h.external ?? '—'}</td><td><span className={'an-pill ' + (h.uncertain || h.external !== '0' ? 'partial' : 'complete')}>
              {h.uncertain ? '待核' : h.external !== '0' ? '有差额' : '相符'}</span></td><td>{when(h.sampledAt)}</td></tr>)}</tbody>
        </table></div>
        <p className="an-book-copy">未归属量为同账户、合约与方向的实仓减两项策略账面量。采样超过 120 秒、实仓偏少或缺少成交证据时留空。共仓账户的流水合计见 <a href="#/oil">原油页</a>。</p>
      </>}
      {!!statements.length && <details className="an-book-legs" data-oil-statements="">
        <summary>原油账户流水（USDT，未分配给策略）</summary>
        <p className="an-book-copy">按账户和合约核对。待分配净额等于已实现加资金费减手续费，包含手工交易等可能的外部流水。缺少策略标识时整笔留在账户，不与上方的策略毛额相加。</p>
        <div className="table-wrap"><table className="data an-book-table"><thead><tr>
          <th>账户别名</th><th>合约</th><th className="num">已实现</th><th className="num">资金费</th>
          <th className="num">手续费</th><th className="num">待分配净额</th><th>账单区间（北京）</th><th>说明</th>
        </tr></thead><tbody>{statements.map((s, i) => <tr key={i}>
          <td>{s.account}</td><td>{s.contract}</td><td className="num">{s.realized ?? '—'}</td>
          <td className="num">{s.funding ?? '—'}</td><td className="num">{s.feeCost ?? '—'}</td>
          <td className="num">{s.unassigned ?? '—'}</td><td>{when(s.start)} 至 {when(s.through)}</td><td>{s.note}</td>
        </tr>)}</tbody></table></div>
      </details>}
      {!!legs.length && <details className="an-book-legs" data-leg-details="">
        <summary>逐腿持仓与移动平均成本（{legs.length} 项）</summary>
        <div className="table-wrap"><table className="data an-book-table"><thead><tr>
          <th>策略</th><th>账户别名</th><th>合约</th><th>方向</th><th className="num">账面余量</th><th className="num">平均成本</th>
          <th className="num">成交额</th><th className="num">已平毛额</th><th>成交证据</th><th>最近任务前缀 / 腿序</th>
        </tr></thead><tbody>{legs.map(({ r, b }, i) => <tr key={i}><td>{r.label}</td><td>{b.account}</td><td>{b.contract}</td>
          <td>{b.side === 'long' ? '多' : '空'}</td><td className="num">{b.held}</td><td className="num">{b.cost ?? '—'}</td>
          <td className="num">{formatUsd(b.turnoverUsd)}</td><td className={`num ${tone(b.grossUsd)}`}>{formatSignedUsd(b.grossUsd)}</td>
          <td>{b.uncertain ? '待核' : '已核'}</td><td>{b.references?.join('、') || '—'}</td></tr>)}</tbody></table></div>
        <p className="an-book-copy">数量沿用原合约单位，金额以美元计。账户别名只在本次报表和对应账本内有效。缺失值以「—」表示。</p>
      </details>}
    </section>}
  </>;
}

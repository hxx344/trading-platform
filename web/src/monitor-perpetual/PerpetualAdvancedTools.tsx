import { X } from 'lucide-react';
import type { CapitalAssumptions } from '../../../src/vendor/capital-metrics.mjs';
import type { PerpetualFilters } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualPairMode, PerpetualPriceMode } from '../../../src/vendor/perpetual-types.ts';
import { normalizeScannerPrincipal } from './perpetual-scanner.ts';
import { pairName, stamp } from './PerpetualShared.tsx';

export interface PerpetualAdvancedFiltersProps {
  filters: PerpetualFilters;
  varScreenerAvailable: boolean;
  includeVariational: boolean;
  capitalAssumptions: CapitalAssumptions;
  principal: number;
  favoritesSize: number;
  favoritePairsSize: number;
  onClearDefaultSpreadBoundIfNeeded: () => void;
  onUpdateFilters: (update: Partial<PerpetualFilters>) => void;
  onChangeCapitalAssumption: (update: Partial<CapitalAssumptions>) => void;
  onChangePrincipal: (value: number) => void;
  onResetFilters: () => void;
  onSelectNativePreset: () => void;
}

export function PerpetualAdvancedFilters({
  filters,
  varScreenerAvailable,
  includeVariational,
  capitalAssumptions,
  principal,
  favoritesSize,
  favoritePairsSize,
  onClearDefaultSpreadBoundIfNeeded,
  onUpdateFilters,
  onChangeCapitalAssumption,
  onChangePrincipal,
  onResetFilters,
  onSelectNativePreset,
}: PerpetualAdvancedFiltersProps) {
  return <>
    <details className="scanner-advanced-filters"><summary>更多筛选与排序设置</summary>
      <div className="perp-filter-fields">
        <label>价差排序<select aria-label="价差排序" value={filters.sortBy ?? 'gross'} onChange={event => {
          const nextSort = event.target.value as PerpetualFilters['sortBy'];
          if (nextSort === 'funding' && varScreenerAvailable && includeVariational) onClearDefaultSpreadBoundIfNeeded();
          onUpdateFilters({ sortBy: nextSort });
        }}><option value="gross">{filters.priceMode === 'mark' ? '标记价差' : '毛价差'}从高到低</option><option value="net" disabled={filters.priceMode === 'mark'}>净价差从高到低</option><option value="funding">资金费差从高到低 / 8h</option></select></label>
        <label>报价口径<select value={filters.priceMode} onChange={event => onUpdateFilters({ priceMode: event.target.value as PerpetualPriceMode })}><option value="book">买卖盘口</option><option value="mark">标记价格 · 仅供参考</option></select></label>
        <label>平台组合<select value={filters.pairMode} onChange={event => onUpdateFilters({ pairMode: event.target.value as PerpetualPairMode })}><option value="all">全部组合</option><option value="cex-dex">CEX ↔ DEX</option><option value="cex-cex">CEX ↔ CEX</option><option value="dex-dex">DEX ↔ DEX</option></select></label>
        <label>计价币范围<select value={filters.crossCurrency ? 'cross' : 'same'} onChange={event => onUpdateFilters({ crossCurrency: event.target.value === 'cross' })}><option value="same">仅相同计价币</option><option value="cross">跨计价币 · 按现货汇率校正</option></select></label>
      </div>
      <div className="perp-filter-fields">
        <label>ROC 杠杆 / 倍<input aria-label="ROC 杠杆" type="number" min={1} max={20} step="0.1" value={capitalAssumptions.longLeverage} onChange={event => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) onChangeCapitalAssumption({ longLeverage: value, shortLeverage: value }); }}/></label>
        <label>ROC 保证金缓冲 / %<input aria-label="ROC 保证金缓冲" type="number" min={0} max={100} step="1" value={capitalAssumptions.marginBufferPercent} onChange={event => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) onChangeCapitalAssumption({ marginBufferPercent: value }); }}/></label>
        <label>收益估算本金 / USDT<input aria-label="收益估算本金" type="number" min={1} max={10000000} step="any" value={principal} onChange={event => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) onChangePrincipal(normalizeScannerPrincipal(value)); }}/></label>
        <label>ROC 持有 / 小时<input aria-label="ROC 持有小时" type="number" min={1} max={168} step="1" value={capitalAssumptions.holdingHours} onChange={event => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) onChangeCapitalAssumption({ holdingHours: value }); }}/></label>
      </div>
      <p className="scanner-data-note">ROC 假设仅用于估算所需资本与资本回报，不改变交易所实际保证金；默认按两腿 3x、20% 缓冲、24 小时连续外推；资金费按同数量双腿的各自名义金额加权，假设退出价差归零。与按实际结算时点计数的 24h 估算口径不同。</p>
      {favoritesSize ? <div className="perp-saved-legacy"><span>旧版币种自选（包含全部组合）</span>{filters.favorites.map(base => <button type="button" key={base} onClick={() => onUpdateFilters({ favorites: filters.favorites.filter(item => item !== base) })}>{base}<X size={12}/><span className="perp-sr-only">移除币种自选</span></button>)}</div> : null}
      {favoritePairsSize ? <details className="perp-blocked"><summary>管理 {favoritePairsSize} 个自选组合</summary><ul>{filters.favoritePairs!.map(key => <li key={key}><span>{pairName(key)}</span><button type="button" onClick={() => onUpdateFilters({ favoritePairs: filters.favoritePairs!.filter(item => item !== key) })}>取消收藏</button></li>)}</ul></details> : null}
      {(filters.blockedPairs?.length ?? 0) > 0 ? <details className="perp-blocked"><summary>已屏蔽 {filters.blockedPairs!.length} 个组合</summary><ul>{filters.blockedPairs!.map(key => <li key={key}><span>{pairName(key)}</span><button type="button" onClick={() => onUpdateFilters({ blockedPairs: filters.blockedPairs!.filter(item => item !== key) })}>恢复</button></li>)}</ul></details> : null}
      <div className="perp-filter-footer"><span>范围、筛选与组合自选保存在当前浏览器</span><button type="button" onClick={onResetFilters}>重置全部筛选</button></div>
    </details>
    <div className="scanner-venue-presets">
      <button type="button" className="perp-tool-button" title="仅筛选 Binance、Bybit、OKX 同计价币组合，对应原生跨所套利范围" onClick={onSelectNativePreset}>原生三所</button>
    </div>
  </>;
}

export function PerpetualMethodology({ staleAfterMs, generatedAt }: { staleAfterMs: number | undefined; generatedAt: number | undefined }) {
  return <details className="perp-method">
    <summary>计算口径与数据时间</summary>
    <p><b>报价</b>　最近快照 {stamp(generatedAt)}，时间均为北京时间。取两腿较早的报价时间，时间差最多 5 秒。价格超过 {(staleAfterMs ?? 30_000) / 1000} 秒未更新即退出排名。盘口缺失时不用成交价替代。</p>
    <details>
      <summary>价差与盘口核验</summary>
      <p><b>价差</b>　毛价差 =（空腿价 ÷ 多腿价 − 1）× 100%。盘口用空腿买一、多腿卖一，标记价用两所标记价。同币跨所的有效组合分别排名。净价差扣双腿往返吃单费和滑点预算，未计资金费和退出价差。缺费率时净价差留空，净排序置后。机会提醒只看净价差。</p>
      <p><b>盘口核验</b>　可按点差、标记价偏离、一档金额、只减仓或下架状态、近 3 分钟连续正价差时长筛选。非股票同代码合约的报价和标记价同时显著背离或出现极端倍差时暂停排名。</p>
      <p>按单腿金额（默认 20,000 USDT）用同一份 50 档盘口模拟双腿整笔吃单和立即平仓，核验容量和滑点。整笔核验不参与分批回本计算。仅公开 REST 深度支持自动核验，其他场所可手动查询。跨所实际成交可能不同。</p>
    </details>
    <details>
      <summary>资金费差与 24 小时估算</summary>
      <p><b>资金费差</b>　两腿各按费率 × 8 ÷ 结算周期小时数折算，再用空腿减多腿。正收负付，按当前费率估算。费率或周期缺失、超过 5 分钟未更新时显示「—」。普通排名按 8 小时费差降序，价差、费差和年化筛选均支持负值。</p>
      <p><b>分批回本</b>　开平各一次 Maker 和 Taker，比较多挂空吃、空挂多吃，按往返成本较低的一组展示。假设一档可补量，吃单腿计一次完整买卖点差，不预计挂单点差收益。跨币另计换汇点差。回本小时 = 往返成本 ÷ 正 8h 费差 × 8。24h 净 = 8h 费差 × 3 − 往返成本，按此列净值排序。未计排队时间、成交期间的价格变化及额外冲击。</p>
      <p><b>持有期与优先核对的 24 小时估算</b>　按单腿名义金额和各腿结算时点计算。假设费率、入场价差不变，扣往返吃单费和滑点，不计价差收益。下次结算时间缺失或过期时仅保留折算费差。收益未锁定。</p>
    </details>
    <details>
      <summary>历史结算与稳健筛选</summary>
      <p><b>历史净费</b>　过去 1、3、7、30 天按两腿共同截止时间统计，含截止点、不含起点。净累计 = 空腿累计 − 多腿累计。以单腿等名义本金计算，不复利、未扣交易成本，不代表账户收益。</p>
      <p>缺窗口前结算、窗口内无记录或按历史周期发现缺口时显示「—」，不参与该窗口的筛选和数值排序。约每 5 分钟更新，过期或失败时标明上次结果。</p>
      <p><b>30 天稳健</b>　默认按稳健度排序。优先看 30 天正收益日占比、最长连负和累计回撤，再看 7 天正收益日占比和 30 天日均净费。剔除不足 30 天、结算有缺口、Kraken 缺末笔、过期或失败的组合及 Variational。</p>
      <p>默认要求 30 天和 7 天正收益日占比分别 ≥ 80%、≥ 70%，30 天最长连负 ≤ 2 天、累计回撤 ≤ 0.15%，且 30 天、7 天和当前 8 小时净费差均为正。可调整或关闭。</p>
      <p><b>Variational</b>　开启后用 30–60 秒公开统计和自采 15 分钟数据比较资金费，支持 24 小时、3 天、7 天稳定度和点差回本。缺实时盘口、小时 K 线和历史结算，不参与价格套利排名、盘口评分或 ROC 估算。</p>
    </details>
    <details>
      <summary>资本回报率与筛选分</summary>
      <p><b>资本回报率</b>　两腿名义金额分别除以假设杠杆，加总后乘以（1 + 保证金缓冲），再按多腿名义金额折算所需资本。ROC =（净价差 + 持有期资金费）÷ 所需资本。估算不代表实际保证金。</p>
      <p>假设两腿同量、退出价差归零，按各腿名义金额加权并连续外推当前费率。缺资金费时只算价差。年化只外推资金费，不年化一次性价差。假设可在「监控工具与设置」中调整。</p>
      <p><b>筛选分</b>　24 小时收窄证据占 40%，资金费收入方向占 20%，市值、市值 / FDV、官方多空拥挤度和 1 小时价差持续性各占 10%。缺失不补零，资料不足不评分。分数不代表成交容量或盈利概率，价差持续也不保证收窄。</p>
      <p>收窄统计至少需 12 小时采样和 6 个完整小时窗口。1 小时历史偏离至少需 30 个有效样本、覆盖率 ≥ 50%。1 bp = 0.01 个百分点。每 5 分钟查公开合约目录，未标记的合约也可能已发公告。</p>
    </details>
    <p><b>刷新</b>　首次打开和手动刷新立即更新，平时每 20 秒更新。旧报价将过期时提前采用已收到的新报价。展开详情或切换监控时暂停本页接收，后台继续采集，过期值仅供核对。收起、翻页或调整筛选后恢复。推送中断时每 20 秒获取快照并尝试重连。</p>
  </details>;
}

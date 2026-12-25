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
  return <details className="perp-method"><summary>计算口径与数据时间</summary><p>毛价差 =（做空平台价格 ÷ 做多平台价格 − 1）× 100%。买卖盘口取买入卖一、卖出买一；标记价格取两平台标记价。做多与做空必须来自不同在线平台，两腿价格时间相差不超过 5 秒；同一币种的所有有效平台与合约组合分别参与排名，按所选毛价差或净价差从高到低排列。净价差扣除双腿 taker 往返费与滑点预算，尚未计持有期资金费和退出价差；缺失费率的组合在净排序中置后，净价差显示缺失状态。</p><p>真实性与深度核验：可按单腿点差上限、盘口相对标记价偏离、一档名义金额下限、只减仓/下架排除与近 3 分钟秒级连续正方向时长过滤闪现与薄盘组合；跨所同代码但两所报价与标记价同时显著背离或出现极端倍差的非股票组合将触发异价熔断并暂停排名。后台自动深度核验使用独立低速限流通道，按目标单腿名义金额（默认 20,000 USDT）基于同一次 50 档公开深度快照同步模拟开仓与立即平仓的往返滑点、手续费、资金费回本时长与 24h 净估算；仅支持公开 REST 深度的场所自动核验，其余场所可点击行内按钮按需查询。</p><p>资金费差 = 做空腿费率 × 8 ÷ 该腿周期小时数 − 做多腿费率 × 8 ÷ 该腿周期小时数。正值表示按当前费率估算的净收入，负值为净支出；不是已结算收益。资金费或实际周期缺失、超过 5 分钟未更新时显示「—」。在「资金费套利」模式下开启「含 Variational」后，Variational 永续合约通过 `/api/var-screener`（30–60 秒公开统计）与 `/api/var-screener/funding-stats`（自采 15 分钟桶）并入跨所资金费比选，支持 24h / 3d / 7d 资费稳定度筛选、表头排序、点差回本与 15 分钟历史曲线；Variational 不提供实时买卖盘口 WS、小时 K 线与历史已结算接口，因此不参与价格套利排名、盘口质量评分与 ROC 估算。</p><p>资金费套利默认开启「30天稳健」并按综合稳健度从高到低排列（优先完整 30 天高正收益日占比、低连续负收益天数、低累计资金费回撤，再结合 7 天正收益日占比与 30 天日均净费），严格排除未满 30 天新合约、结算缺口、Kraken 末笔缺失、已过期/失败及 Variational；默认严格门槛（30 天正收益日 ≥ 80%、7 天 ≥ 70%、30 天最长连负 ≤ 2 天、30 天累计回撤 ≤ 0.15% 且 30 天/7 天/当前 8h 净费差均为正）可在筛选面板微调或一键关闭。普通资金费排序按 8 小时折算费差从高到低排列；开仓价差、资金费差和年化分别使用筛选面板中可见的范围，支持负值。24h 估算以单腿名义金额为基准，按两腿各自下次结算时间及周期计数，假设费率与入场价差不变，扣除往返 taker 手续费和滑点预算；不包含价差收益，也不代表已锁定利润。下次结算时间缺失或已过时，保留折算费差供比较，实际结算估算显示「—」。现有机会提醒仅按净价差触发。</p><p>所需资本按两腿各自名义 ÷ 假设杠杆后相加，再乘以（1 + 保证金缓冲）估算，分母为做多腿名义；ROC =（净价差 + 持有期资金费）÷ 所需资本，资金费按同数量双腿各自名义金额加权，连续外推当前费率，假设退出价差归零。它与按实际结算时点计数的 24h 估算口径不同；缺少资金费时明确标为仅价差情景。年化资金费 ROC 只外推当前两腿费率，不年化一次性价差收敛；综合年化 ROC 未作为表格指标，避免把一次性价差收敛当成可重复收益。假设可在“监控工具与设置 → 更多筛选与排序设置”调整，估算结果不等于交易所实际保证金。</p><p>过去 1 / 3 / 7 / 30 天只累计两腿共同截止时间前对应窗口内的真实结算记录，窗口为（截止 − 时长，截止]。净累计 = 空腿费率累计 − 多腿费率累计，分母为单腿等名义本金，不复利、不含交易成本，也不是账户实际收益。窗口前缺少真实结算、窗口内无记录或按历史周期发现结算缺口时显示「—」，该窗口暂不参与筛选和数值排序；双腿合约与当前行方向一致。历史资料约每 5 分钟更新，过期或刷新失败时保留上次累计并标注状态。</p><p>价格超过 {(staleAfterMs ?? 30_000) / 1000} 秒未更新会退出排名，成交价不会代替缺失盘口。报价时间取两腿较早的价格时间，所有时钟均为北京时间。毛价差未计手续费、滑点、深度和资金费；跨平台对冲仍存在成交差异。</p><p>筛选分权重：市值、市值 / FDV、官方多空拥挤度各 10%，近 1 小时价差持续性 10%，近 24 小时报价收窄证据 40%，资金费收入方向 20%。价差持续存在不代表会收窄；冷启动收窄统计至少积累 12 小时，且需 6 个完整 1h 窗口。只使用真实采样，缺失项不补零；资料不足时暂不评分，分数不代表盈利概率。质量、手续费和资金费差均对应当前行的做多与做空合约组合；净排序依据为扣费后的估算价差，质量分不代表成交容量。1h 历史偏离仅在至少 30 个有效样本、覆盖不低于 50% 时展示，1 bp = 0.01 个百分点。</p><p>每 5 分钟核对交易所公开合约目录；未标记不代表尚未公告，公开接口信息可能不完整。</p><p>最近快照 {stamp(generatedAt)}。展开详情时保留当前列表、页码、平台组合及报价，并暂停本页行情接收；来源时间继续计时，过期值仅供核对。收起、翻页或修改筛选后恢复，后台采集与低频质量资料查询继续运行。页面每 20 秒应用最新行情，首次打开和手动刷新立即显示；已显示的报价即将过期而更新已到达时提前应用，不会因等待刷新而退出排名；后台保留连接，返回显示最新已接收数据。切换监控后暂停本页接收，服务器采集继续运行；推送中断时自动切换为每 20 秒快照，并尝试恢复推送。</p></details>;
}

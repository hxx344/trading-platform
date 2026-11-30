import Decimal from './decimal.mjs';
import type { LiveView } from './live-types.ts';
import { amountClass, exact } from './live-display.ts';
import { decimalField, percentage, sumNative } from './position-view.ts';
import { positionAsset } from './position-actions.ts';
import DecimalValue from './DecimalValue.tsx';
import { time } from './display.ts';
import { FillBar } from './FillBar.tsx';

const share = (part: string | null, whole: string | null) => {
  if (exact(part) === '—' || exact(whole) === '—' || new Decimal(whole!).lte(0)) return null;
  return new Decimal(part!).div(whole!).toFixed();
};
// Page hints only (below 50%, 50–80%, above 80%); the venue's own liquidation rule is not read from here.
const rateLevel = (rate: string | null) => exact(rate) === '—' ? null : new Decimal(rate!).gte('0.8') ? { tone: 'danger', text: '很高' } : new Decimal(rate!).gte('0.5') ? { tone: 'watch', text: '偏高' } : { tone: 'safe', text: '较低' };
const meterWidth = (rate: string | null) => exact(rate) === '—' ? null : Decimal.min(1, Decimal.max(0, new Decimal(rate!))).mul(100).toFixed(2) + '%';

export default function AccountOverview({ live, stale }: { live: LiveView; stale: boolean }) {
  const account = live.account;
  const equity = decimalField(account, 'margin_balance'), available = decimalField(account, 'available_margin');
  const maintenanceRate = decimalField(account, 'maintenance_margin_rate'), initialRate = decimalField(account, 'initial_margin_rate');
  const pnl = sumNative(live.positions, p => p.unrealizedPnl, p => p.pnlCurrency);
  const coins = new Set(live.positions.map(p => positionAsset(p) || p.symbol)).size;
  const availableShare = share(available, equity), width = meterWidth(maintenanceRate), level = rateLevel(maintenanceRate);
  const availableWidth = meterWidth(availableShare), initialWidth = meterWidth(initialRate);
  const old = stale ? <span className="old" title="账户数据未及时更新，显示上次已知值">旧</span> : null;
  const rate = (value: string | null) => <span className="numeric-value" title={value == null ? undefined : `${exact(value)}（原始比例）`}>{percentage(value)}</span>;
  return <section className="panel account-overview" aria-label="账户总览">
    <div className="kpi"><span className="kpi-label">保证金权益 <small>USDT</small></span><strong><DecimalValue value={equity} kind="amount"/>{old}</strong><small>账户来源 {time(live.asOf)}</small></div>
    <div className="kpi"><span className="kpi-label">可用保证金</span><strong className="accent"><DecimalValue value={available} kind="amount"/>{old}</strong><small>{availableShare ? <>占权益 {percentage(availableShare)}</> : 'USDT · 账户保证金口径'}</small>{availableWidth && <div className="meter share" aria-hidden="true"><FillBar percent={availableWidth}/></div>}</div>
    <div className="kpi"><span className="kpi-label">未实现盈亏</span><strong>{pnl.length ? pnl.map(item => <span key={item.currency} className={amountClass(item.value)}><DecimalValue value={item.value} kind="amount" signed/>{pnl.length > 1 && <small> {item.currency}</small>}</span>) : <span className="muted">—</span>}{old}</strong><small>{coins} 个币种 · {live.positions.length} 条持仓腿{pnl.length === 1 ? ` · ${pnl[0].currency}` : ''}</small></div>
    <div className="kpi"><span className="kpi-label">初始保证金</span><strong><DecimalValue value={decimalField(account, 'initial_margin')} kind="amount"/>{old}</strong><small>初始保证金率 {rate(initialRate)}</small>{initialWidth && <div className="meter used" aria-hidden="true"><FillBar percent={initialWidth}/></div>}</div>
    <div className="kpi"><span className="kpi-label">维持保证金</span><strong><DecimalValue value={decimalField(account, 'maintenance_margin')} kind="amount"/>{old}</strong><small>USDT · 账户保证金口径</small></div>
    <div className="kpi"><span className="kpi-label">维持保证金率</span><strong>{rate(maintenanceRate)}{old}</strong>{width && level ? <><small className={'rate-level ' + level.tone} title="页面按 50% 与 80% 分档提示，不是交易所的强平条件">{level.text} · 交易所返回比例</small><div className={'meter ' + level.tone} role="img" aria-label={`维持保证金率 ${percentage(maintenanceRate)}，${level.text}`}><FillBar percent={width}/></div></> : <small>交易所返回比例</small>}</div>
  </section>;
}

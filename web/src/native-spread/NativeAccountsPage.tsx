import { ArrowLeftRight, RefreshCw } from 'lucide-react';
import { lazy, Suspense, useCallback, useContext, useEffect, useState } from 'react';
import { NativeTabContext } from './native-tab-draft.ts';
import { VENUES, VENUE_NAMES, type CexVenue, type Venue } from '../../../src/contracts.ts';
import { api } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { VENUE_SETTLE } from './native-spread-form.ts';
import { NATIVE_VAR_SESSION_ENDPOINTS, parseSessionView, SESSION_STATUS_LABELS, type SessionView } from '../monitor/monitor-variational.ts';
import { NATIVE_HL_ACCOUNT_ENDPOINT, hlAccountSummary, hlExpiryNote, parseHlAccountView, type HlAccountView } from './native-hyperliquid.ts';
import {
  CEX_ACCOUNT_MODE_LABELS, NATIVE_ACCOUNT_VENUES, parseCexAccountsView, parseVenueAccountView, VENUE_ACCOUNT_SPECS, venueAccountSummary,
  type CexAccountsView, type CexManagedAccount, type NativeAccountVenue, type VenueAccountView,
} from './native-venue-account.ts';
import '../dual-leg/trading.css';
import './native-spread.css';

const VenueAccountForm = lazy(() => import('./NativeVenueAccount.tsx').then(m => ({ default: m.VenueAccountForm })));
const HyperliquidAccountForm = lazy(() => import('./NativeHyperliquidAccount.tsx').then(m => ({ default: m.HyperliquidAccountForm })));
const VariationalSessionForm = lazy(() => import('../monitor/MonitorVariationalSession.tsx').then(m => ({ default: m.VariationalSessionForm })));

const PARSE_VENUE_ACCOUNT: Record<NativeAccountVenue, (raw: unknown) => VenueAccountView> = {
  okx: parseVenueAccountView('okx'),
  aster: parseVenueAccountView('aster'),
  bitget: parseVenueAccountView('bitget'),
  gate: parseVenueAccountView('gate'),
  lighter: parseVenueAccountView('lighter'),
  'rh-lighter': parseVenueAccountView('rh-lighter'),
  'hl-xyz': parseVenueAccountView('hl-xyz'),
};

const EXTERNAL_ACCOUNT_VENUES: readonly Exclude<NativeAccountVenue, 'okx'>[] = ['aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz'];
const MANAGED_CEX_VENUES: readonly Exclude<CexVenue, 'okx'>[] = ['binance', 'bybit'];

interface DeskSummary { venues: Venue[]; transport: 'simulated' | 'live'; error: string | null }

function managedCexSummary(item: CexManagedAccount | null, failed: boolean): string {
  if (!item) return failed ? '托管状态读取失败' : '读取托管状态中…';
  if (!item.managedByOil) return '未配置 · 请在「设置 → 从工作台导入」导入原油执行账户';
  const mode = item.accountMode ? (CEX_ACCOUNT_MODE_LABELS[item.accountMode] ?? item.accountMode) : null;
  const parts = [
    item.oilDisabled ? '已导入（原油模块已关闭）' : item.active ? '已启用（工作台导入托管）' : '已导入（未激活）',
    item.accountIdMasked ? `账户 ${item.accountIdMasked}` : null,
    mode ? `模式 ${mode}` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

export default function NativeAccountsPage({ focusVenue, onExpired }: { focusVenue: Venue | null; onExpired: () => void }) {
  const [showVarSession, setShowVarSession] = useState(focusVenue === 'variational');
  const [showHlAccount, setShowHlAccount] = useState(focusVenue === 'hyperliquid');
  const [showVenueAccount, setShowVenueAccount] = useState<Record<NativeAccountVenue, boolean>>(() => ({
    okx: focusVenue === 'okx',
    aster: focusVenue === 'aster',
    bitget: focusVenue === 'bitget',
    gate: focusVenue === 'gate',
    lighter: focusVenue === 'lighter',
    'rh-lighter': focusVenue === 'rh-lighter',
    'hl-xyz': focusVenue === 'hl-xyz',
  }));
  const [refreshing, setRefreshing] = useState(false);
  const dialog = useDialogGuard();

  const toggleVenueAccount = useCallback((venue: NativeAccountVenue, open: boolean) => {
    setShowVenueAccount(prev => ({ ...prev, [venue]: open }));
  }, []);

  useEffect(() => {
    if (!focusVenue) return;
    if (focusVenue === 'variational') setShowVarSession(true);
    else if (focusVenue === 'hyperliquid') setShowHlAccount(true);
    else if ((NATIVE_ACCOUNT_VENUES as readonly string[]).includes(focusVenue)) {
      setShowVenueAccount(prev => ({ ...prev, [focusVenue as NativeAccountVenue]: true }));
    }
    const target = document.getElementById(`account-card-${focusVenue}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focusVenue]);

  const desk = useLiveResource<DeskSummary>('/api/native-spread/state', { intervalMs: 10_000, onExpired });
  const cexAccountsRes = useLiveResource<CexAccountsView>('/api/native-spread/cex-accounts', { intervalMs: 10_000, parse: parseCexAccountsView, onExpired });
  const varSessionRes = useLiveResource<SessionView>(NATIVE_VAR_SESSION_ENDPOINTS.session, { intervalMs: 10_000, parse: parseSessionView, onExpired });
  const hlAccountRes = useLiveResource<HlAccountView>(NATIVE_HL_ACCOUNT_ENDPOINT, { intervalMs: 10_000, parse: parseHlAccountView, onExpired });
  const venueAccountRes: Record<NativeAccountVenue, ReturnType<typeof useLiveResource<VenueAccountView>>> = {
    okx: useLiveResource<VenueAccountView>(VENUE_ACCOUNT_SPECS.okx.endpoint, { intervalMs: 10_000, parse: PARSE_VENUE_ACCOUNT.okx, onExpired }),
    aster: useLiveResource<VenueAccountView>(VENUE_ACCOUNT_SPECS.aster.endpoint, { intervalMs: 10_000, parse: PARSE_VENUE_ACCOUNT.aster, onExpired }),
    bitget: useLiveResource<VenueAccountView>(VENUE_ACCOUNT_SPECS.bitget.endpoint, { intervalMs: 10_000, parse: PARSE_VENUE_ACCOUNT.bitget, onExpired }),
    gate: useLiveResource<VenueAccountView>(VENUE_ACCOUNT_SPECS.gate.endpoint, { intervalMs: 10_000, parse: PARSE_VENUE_ACCOUNT.gate, onExpired }),
    lighter: useLiveResource<VenueAccountView>(VENUE_ACCOUNT_SPECS.lighter.endpoint, { intervalMs: 10_000, parse: PARSE_VENUE_ACCOUNT.lighter, onExpired }),
    'rh-lighter': useLiveResource<VenueAccountView>(VENUE_ACCOUNT_SPECS['rh-lighter'].endpoint, { intervalMs: 10_000, parse: PARSE_VENUE_ACCOUNT['rh-lighter'], onExpired }),
    'hl-xyz': useLiveResource<VenueAccountView>(VENUE_ACCOUNT_SPECS['hl-xyz'].endpoint, { intervalMs: 10_000, parse: PARSE_VENUE_ACCOUNT['hl-xyz'], onExpired }),
  };

  const refreshDesk = desk.refresh;
  const refreshCex = cexAccountsRes.refresh;
  const refreshVar = varSessionRes.refresh;
  const refreshHl = hlAccountRes.refresh;
  const refreshOkx = venueAccountRes.okx.refresh;
  const refreshAster = venueAccountRes.aster.refresh;
  const refreshBitget = venueAccountRes.bitget.refresh;
  const refreshGate = venueAccountRes.gate.refresh;
  const refreshLighter = venueAccountRes.lighter.refresh;
  const refreshRhLighter = venueAccountRes['rh-lighter'].refresh;
  const refreshHlXyz = venueAccountRes['hl-xyz'].refresh;

  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.allSettled([
        refreshDesk(), refreshCex(), refreshVar(), refreshHl(),
        refreshOkx(), refreshAster(), refreshBitget(), refreshGate(),
        refreshLighter(), refreshRhLighter(), refreshHlXyz(),
      ]);
    } finally {
      if (dialog.isAlive()) setRefreshing(false);
    }
  }, [dialog, refreshDesk, refreshCex, refreshVar, refreshHl, refreshOkx, refreshAster, refreshBitget, refreshGate, refreshLighter, refreshRhLighter, refreshHlXyz]);

  const nativeTab = useContext(NativeTabContext);
  const onAccountChanged = useCallback(() => {
    if (nativeTab) nativeTab.draft = null;
    void refreshAll();
    void api('/api/native-spread/refresh', { body: {}, timeoutMs: 25_000 })
      .then(() => { if (dialog.isAlive()) void refreshDesk(); })
      .catch(() => {});
  }, [dialog, refreshAll, refreshDesk, nativeTab]);

  const boundVenues = desk.data?.venues ?? [];
  const varInfo = varSessionRes.data;
  const hlInfo = hlAccountRes.data ?? null;
  const hlExpiry = hlInfo ? hlExpiryNote(hlInfo, Date.now()) : null;
  const okxInfo = venueAccountRes.okx.data ?? null;
  const okxOpen = showVenueAccount.okx;
  const okxWarn = okxInfo?.error || okxInfo?.warnings[0] || null;

  return <div className="trading-page oil-page">
    <header className="trading-panel-heading">
      <div>
        <h1>交易账户</h1>
        <p>集中管理原生跨所套利全部 {VENUES.length} 个交易场所账户。页面录入的密钥均以 0600 私有文件保存在服务器数据目录，仅执行进程读取，保存后无需重启即可生效。</p>
      </div>
      <div className="ns-head-actions">
        <button type="button" className="button secondary" disabled={refreshing} onClick={() => void refreshAll()}>
          <RefreshCw size={15} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
          {refreshing ? '正在刷新…' : '刷新全部状态'}
        </button>
        <a className="button primary" href="#/native-spread">
          <ArrowLeftRight size={15} aria-hidden="true" />
          前往原生跨所套利
        </a>
      </div>
    </header>

    <section className="trading-panel ns-accounts-overview" aria-label="已绑定交易账户概览">
      <div className="ns-var-bar">
        <div className="ns-var-summary">
          <strong>当前可用于原生跨所：{boundVenues.length} / {VENUES.length} 个场所</strong>
          <span className="muted">
            {boundVenues.length >= 2
              ? `已就绪：${boundVenues.map(venue => VENUE_NAMES[venue]).join('、')}`
              : boundVenues.length === 1
                ? `已绑定 ${VENUE_NAMES[boundVenues[0]!]}，再绑定至少 1 家即可跨所下单`
                : '尚未绑定可用执行账户，请先配置至少 2 家交易场所'}
          </span>
        </div>
        <div className="ns-accounts-badges" aria-label="已绑定场所标签">
          {VENUES.map(venue => {
            const active = boundVenues.includes(venue);
            return <span key={venue} className={`native-tag${active ? ' accent' : ''}`}>
              {VENUE_NAMES[venue]}
            </span>;
          })}
        </div>
      </div>
    </section>

    <div className="ns-accounts-group">
      <div className="ns-accounts-group-head">
        <h2>CEX 执行账户</h2>
        <p className="muted">OKX 支持在本页直接配置（若已由工作台导入原油配置托管则自动保持只读防冲突）；Binance 与 Bybit 复用原油执行账户，请在设置页从工作台导入。</p>
      </div>

      <section id="account-card-okx" className="trading-panel ns-var-panel" aria-label="OKX 下单账户">
        <div className="ns-var-bar">
          <div className="ns-var-summary">
            <strong>OKX 下单账户（{VENUE_SETTLE.okx}）</strong>
            <span className="muted">{venueAccountSummary('okx', okxInfo, !!venueAccountRes.okx.error)}</span>
            {okxWarn ? <span className="ns-var-warning" role="status">{okxWarn}</span> : null}
          </div>
          <button type="button" className="button secondary" aria-expanded={okxOpen} onClick={() => toggleVenueAccount('okx', !okxOpen)}>
            {okxOpen ? '收起 OKX 账户' : okxInfo?.managed ? '查看托管详情' : okxInfo?.configured ? '管理 OKX 账户' : '配置 OKX 账户'}
          </button>
        </div>
        {okxOpen ? <LazyBoundary what="OKX 账户配置" className="execution-message warning"><Suspense fallback={<p className="trading-footnote" role="status">正在加载 OKX 账户配置…</p>}><VenueAccountForm
          venue="okx"
          id="native-spread-okx-account"
          onClose={() => toggleVenueAccount('okx', false)}
          onSaved={onAccountChanged}
          onExpired={onExpired}
        /></Suspense></LazyBoundary> : null}
      </section>

      {MANAGED_CEX_VENUES.map(venue => {
        const item = cexAccountsRes.data?.[venue] ?? null;
        return <section id={`account-card-${venue}`} key={venue} className="trading-panel ns-var-panel" aria-label={`${VENUE_NAMES[venue]} 托管账户`}>
          <div className="ns-var-bar">
            <div className="ns-var-summary">
              <strong>{VENUE_NAMES[venue]} 执行账户（{VENUE_SETTLE[venue]} · 托管只读）</strong>
              <span className="muted">{managedCexSummary(item, !!cexAccountsRes.error)}</span>
            </div>
            <a className="button secondary" href="#/settings">
              {item?.managedByOil ? '在设置页管理' : '去设置导入'}
            </a>
          </div>
        </section>;
      })}
    </div>

    <div className="ns-accounts-group">
      <div className="ns-accounts-group-head">
        <h2>外部永续与链上场所</h2>
        <p className="muted">均为原生跨所独立凭据文件，支持随时录入、轮换与移除；账户有未结束任务时会拒绝变更。</p>
      </div>

      <section id="account-card-variational" className="trading-panel ns-var-panel" aria-label="Variational 交易会话">
        <div className="ns-var-bar">
          <div className="ns-var-summary">
            <strong>Variational 交易会话（USDC）</strong>
            <span className="muted">
              {varInfo
                ? `${SESSION_STATUS_LABELS[varInfo.status]}${varInfo.addressMasked ? ` · 钱包 ${varInfo.addressMasked}` : ''}`
                : varSessionRes.error ? '会话读取失败' : '读取会话状态中…'}
            </span>
          </div>
          <button type="button" className="button secondary" aria-expanded={showVarSession} onClick={() => setShowVarSession(prev => !prev)}>
            {showVarSession ? '收起 Var token 配置' : varInfo?.configured ? '管理 Var token' : '配置 Var token'}
          </button>
        </div>
        {showVarSession ? <LazyBoundary what="Variational 会话配置" className="execution-message warning"><Suspense fallback={<p className="trading-footnote" role="status">正在加载 Variational 会话配置…</p>}><VariationalSessionForm
          id="native-spread-var-session"
          now={Date.now()}
          endpoints={NATIVE_VAR_SESSION_ENDPOINTS}
          allowRemove={true}
          title="配置或移除 Variational 交易会话"
          helpText="在网页配置 vr-token 与可选 vr-ll-token（仅存本机 0600 会话文件）。配置后可按当前数量向 OLP 实时询价并参与原生跨所交易；点击移除将立即删除凭据并取消交易绑定。"
          onClose={() => setShowVarSession(false)}
          onSaved={onAccountChanged}
          onExpired={onExpired}
        /></Suspense></LazyBoundary> : null}
      </section>

      <section id="account-card-hyperliquid" className="trading-panel ns-var-panel" aria-label="Hyperliquid 下单账户">
        <div className="ns-var-bar">
          <div className="ns-var-summary">
            <strong>Hyperliquid 下单账户（USDC）</strong>
            <span className="muted">{hlAccountSummary(hlInfo, !!hlAccountRes.error)}</span>
            {hlInfo?.error || hlExpiry ? <span className="ns-var-warning" role="status">{hlInfo?.error || hlExpiry}</span> : null}
          </div>
          <button type="button" className="button secondary" aria-expanded={showHlAccount} onClick={() => setShowHlAccount(prev => !prev)}>
            {showHlAccount ? '收起 Hyperliquid 账户' : hlInfo?.configured ? '管理 Hyperliquid 账户' : '配置 Hyperliquid 账户'}
          </button>
        </div>
        {showHlAccount ? <LazyBoundary what="Hyperliquid 账户配置" className="execution-message warning"><Suspense fallback={<p className="trading-footnote" role="status">正在加载 Hyperliquid 账户配置…</p>}><HyperliquidAccountForm
          id="native-spread-hl-account"
          now={Date.now()}
          onClose={() => setShowHlAccount(false)}
          onSaved={onAccountChanged}
          onExpired={onExpired}
        /></Suspense></LazyBoundary> : null}
      </section>

      {EXTERNAL_ACCOUNT_VENUES.map(venue => {
        const spec = VENUE_ACCOUNT_SPECS[venue], res = venueAccountRes[venue], info = res.data ?? null, open = showVenueAccount[venue];
        const expiryNote = venue === 'hl-xyz' && info ? hlExpiryNote(info, Date.now()) : null;
        const summaryWarn = info?.error || info?.signerProblem || expiryNote || info?.warnings[0] || null;
        return <section id={`account-card-${venue}`} key={venue} className="trading-panel ns-var-panel" aria-label={`${spec.name} 下单账户`}>
          <div className="ns-var-bar">
            <div className="ns-var-summary">
              <strong>{spec.name} 下单账户（{VENUE_SETTLE[venue]}）</strong>
              <span className="muted">{venueAccountSummary(venue, info, !!res.error)}</span>
              {summaryWarn ? <span className="ns-var-warning" role="status">{summaryWarn}</span> : null}
            </div>
            <button type="button" className="button secondary" aria-expanded={open} onClick={() => toggleVenueAccount(venue, !open)}>
              {open ? `收起 ${spec.name} 账户` : info?.configured ? `管理 ${spec.name} 账户` : `配置 ${spec.name} 账户`}
            </button>
          </div>
          {open ? <LazyBoundary what={`${spec.name} 账户配置`} className="execution-message warning"><Suspense fallback={<p className="trading-footnote" role="status">正在加载 {spec.name} 账户配置…</p>}><VenueAccountForm
            venue={venue}
            id={`native-spread-${venue}-account`}
            onClose={() => toggleVenueAccount(venue, false)}
            onSaved={onAccountChanged}
            onExpired={onExpired}
          /></Suspense></LazyBoundary> : null}
        </section>;
      })}
    </div>
  </div>;
}

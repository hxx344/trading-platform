// The asset page's 交易所连接 view: project_aggregation modules/asset/app/dashboard.tsx (connections view, 连接 dialog)
// and aster-accounts-panel.tsx at 0014655. Changes: the dialogs became panels opened in place, like the A-2 forms; the
// writes go to this service (/api/asset/connections*, /api/asset/aster-accounts/*, docs/asset.md A-3) and share the
// page's one-write-at-a-time writer; Var's 测试访问 diagnostic is left out (docs/asset.md lists it). The EVM 钱包 card
// (/api/asset/evm-wallets/*) is this service's own and has no workbench counterpart.
import { TriangleAlert, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { insecurePage } from '../page-transport.ts';
import { newRequestId } from '../shared/request-ids.ts';
import { invalidateOverviewDisplay, useLiveResource } from '../use-live-resource.ts';
import {
  canQuickReuseBitget,
  CREDENTIAL_REUSE_PATH,
  CREDENTIAL_REUSE_REFRESH_MS,
  sameQuickReuseTarget,
  tradeKeyConfirmDialog,
  type CredentialReuseView,
} from '../settings/credential-reuse-form.ts';
import { ASSET_SYNC_STALE_MS, evmWalletSyncState, isTimestampStale, money, stamp } from './asset-format.ts';
import { CONNECTION_NAMES, CONNECTIONS_PATH, SIDE_EXCHANGES, connectionCredentials, pendingText, type ConnectionExchange, type CardExchange, type DirectCardExchange, type BitgetMode } from './asset-connection-form.ts';
import { VariationalSessionForm } from '../monitor/MonitorVariationalSession.tsx';
import { ASSET_VAR_SESSION_ENDPOINTS } from '../monitor/monitor-variational.ts';
import type { AsterAccount, Ledger } from '../../../src/asset/types.ts';
import type { EvmWalletView, EvmWalletsView } from '../../../src/asset/evm-wallets.ts';
import type { AssetLedgerView } from '../../../src/asset/views.ts';
import type { Writer } from './AssetPage.tsx';

const CONNECTIONS_DELETE_PATH = '/api/asset/connections/delete';
const ASTER_ADD_PATH = '/api/asset/aster-accounts/add';
const ASTER_EDIT_PATH = '/api/asset/aster-accounts/edit';
const ASTER_DELETE_PATH = '/api/asset/aster-accounts/delete';
const EVM_KEY_PATH = '/api/asset/evm-wallets/key';
const EVM_KEY_DELETE_PATH = '/api/asset/evm-wallets/key/delete';
const EVM_ADD_PATH = '/api/asset/evm-wallets/add';
const EVM_EDIT_PATH = '/api/asset/evm-wallets/edit';
const EVM_DELETE_PATH = '/api/asset/evm-wallets/delete';
const EVM_REFRESH_PATH = '/api/asset/evm-wallets/refresh';
const EVM_MANUAL_COOLDOWN_MS = 10_000;
const ASTER_LIMIT = 10;

/** The exchanges with one connection each; Aster has its accounts panel instead. */
const CARD_EXCHANGES = ['bybit', 'binance', 'okx', 'gate', 'bitget', 'variational', 'hyperliquid', 'rh-lighter'] as const satisfies readonly CardExchange[];

const DESCRIPTIONS: Record<CardExchange, string> = {
  bitget: '统一账户净权益与资金账户余额，或经典各子账户折合 USDT 换算美元估值；同时用于链上折价扫描的充值地址核验。',
  bybit: '统一账户净权益与资金账户余额；包含未实现盈亏，不重复累加保证金。',
  binance: '国际站钱包资产估值，读取各钱包折合 USDT 的余额并换算为美元；范围以 Binance 接口返回为准。',
  okx: '当前账户总资产的美元估值，查看交易、资金和理财账户分项；范围以 OKX 接口返回为准，不自动汇总子账户。',
  gate: '国际站账户总资产按 USDT/USD 汇率换算美元，提供各账户估值分项；范围以 Gate 接口返回为准，不自动汇总子账户，接口数据最多缓存 1 分钟。',
  variational: '与原油行情监控、DEX 价差及原生跨所共用同一 Omni 会话（支持 vr-ll-token 自动续期）；读取 USDC 净权益（含未实现盈亏）并按 USDC/USD 换算为美元，不重复累加保证金或持仓名义价值。',
  hyperliquid: '主账户总值（现货、全部永续 DEX，含 Anthropic 套利使用的 io / xyz 市场及未实现盈亏，以及金库存款与质押 HYPE）按 USDC/USD 换算美元；只读公开接口，仅需主账户地址。',
  'rh-lighter': 'Lighter on Robinhood Chain（与 Lighter 主网账户不互通）L1 地址下全部账户的账户总值（抵押 USDG 加未实现盈亏），USDG 按 1:1 计为美元；同时读取永续持仓。只读公开接口，仅需 L1 钱包地址，每个地址最多每 30 秒读取一次。',
};

const PANEL_INTRO: Record<DirectCardExchange, string> = {
  bitget: '验证密钥的只读权限、账户模式与总资产估值，成功后加密保存连接。',
  bybit: '验证只读权限与余额，成功后加密保存。', binance: '验证只读权限与余额，成功后加密保存。', okx: '验证只读权限与余额，成功后加密保存。',
  gate: '验证账户余额可读，成功后加密保存；无法自动验证密钥只读权限。',
  hyperliquid: '通过公开接口读取主账户总值，无需 API Key 或私钥；验证地址与账户总值后保存。',
  'rh-lighter': '通过公开接口读取该 L1 地址下全部账户的总值与持仓，无需 API Key 或私钥；验证地址可读后保存。',
};

const PANEL_HELP: Record<DirectCardExchange, string> = {
  bitget: '选择与 Bitget 账户一致的模式。统一账户需要账户管理读取权限（uta_mgt）；经典账户使用只读密钥。关闭交易、划转和提现等写权限。',
  bybit: 'HMAC 类型只读 API，需要账户与资产读取权限；不读取子账户及理财产品。',
  binance: '仅支持 Binance 国际站 HMAC API。开启读取权限，关闭交易、划转和提现等写入权限；首次验证成功后才保存连接与资产估值。',
  okx: '仅支持 OKX 国际站实盘 API。只开启读取权限，关闭交易与提现权限；验证账户总资产成功后保存。',
  gate: '仅支持 Gate 国际站 API v4 Key（HMAC 签名）。请仅开启钱包读取权限，关闭交易、提现等写入权限；本程序仅向 Gate 发送 GET 请求。权限或 IP 白名单变更最多需 5 分钟生效。',
  hyperliquid: '仅向 Hyperliquid 官方 info 接口发送只读查询，地址本身不是凭据；统一账户、组合保证金与普通模式均以官方账户总值为准，不重复累加各 DEX 余额。',
  'rh-lighter': '仅向 api.rh.lighter.xyz 发送只读 GET 查询，地址本身不是凭据。该接口按 IP 与地址每分钟限 60 次，并与监控、交易模块共用；遇到限流会暂停 60 秒并保留上次数据。',
};

const REGIONS = [['global', '国际站'], ['nl', '荷兰'], ['tr', '土耳其'], ['kz', '哈萨克斯坦'], ['ge', '格鲁吉亚'], ['ae', '阿联酋'], ['eu', '欧洲']] as const;
const ADDRESS_PATTERN = '\\s*0x[0-9a-fA-F]{40}\\s*';

function InsecureTransportNotice() {
  if (typeof window === 'undefined' || !insecurePage(window.location)) return null;
  return (
    <p className="notice" role="status">
      <TriangleAlert size={15} aria-hidden="true" />
      <span>当前页面通过未加密的明文 HTTP 打开（非本机回环或 Tailscale 隧道），录入的密钥在传输途中可能被截获。建议改用 HTTPS、SSH 端口转发或 Tailscale 访问后再填写。</span>
    </p>
  );
}

type Props = {
  connections: Ledger['connections'];
  accounts: AsterAccount[];
  evmWallets: EvmWalletsView | null;
  now: number;
  writer: Writer;
  opened: CardExchange | null;
  onOpen: (exchange: CardExchange | null) => void;
  onExpired: () => void;
  onVarSessionChanged: () => void;
  onReuseChanged?: () => void;
};

export function ConnectionsView({ connections, accounts, evmWallets, now, writer, opened, onOpen, onExpired, onVarSessionChanged, onReuseChanged }: Props) {
  const dialog = useDialogGuard();
  const [reuseBusy, setReuseBusy] = useState(false);
  const [reuseMissing, setReuseMissing] = useState(false);
  const reuseResource = useLiveResource<CredentialReuseView>(CREDENTIAL_REUSE_PATH, {
    intervalMs: CREDENTIAL_REUSE_REFRESH_MS,
    enabled: (!connections.bitget.configured || reuseBusy) && !reuseMissing,
    onExpired,
  });
  useEffect(() => {
    if (reuseResource.status === 'error' && reuseResource.error instanceof ApiError && reuseResource.error.status === 404) {
      setReuseMissing(true);
    }
  }, [reuseResource.status, reuseResource.error]);
  const reuseViewRef = useRef(reuseResource.data);
  reuseViewRef.current = reuseResource.data;
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;
  const writerBusyRef = useRef(writer.busy);
  writerBusyRef.current = writer.busy;
  const reuseBusyRef = useRef(false);
  const reuseControllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => { reuseControllerRef.current?.abort(); reuseControllerRef.current = null; }, []);
  const [reuseNotice, setReuseNotice] = useState<{ tone: 'ok' | 'err'; text: string; sinceSync: string | null } | null>(null);

  useEffect(() => {
    if (!reuseNotice) return;
    const bg = connections.bitget;
    if (reuseNotice.tone === 'ok') {
      if (!bg.reusedFrom && bg.configured) { setReuseNotice(null); return; }
      if (bg.reusedFrom && (bg.error || bg.lastSync !== reuseNotice.sinceSync)) { setReuseNotice(null); return; }
      const bgConsumer = reuseResource.data?.consumers.find(c => c.id === 'asset:bitget');
      if (!bg.configured && bgConsumer && (bgConsumer.selectedChoice === 'off' || !bgConsumer.active)) {
        setReuseNotice(null);
      }
    } else if (bg.configured) {
      setReuseNotice(null);
    }
  }, [reuseNotice, connections.bitget.configured, connections.bitget.reusedFrom, connections.bitget.lastSync, connections.bitget.error, reuseResource.data]);

  const enableBitgetReuse = async () => {
    if (reuseBusyRef.current || writerBusyRef.current) return;
    const currentView = reuseViewRef.current;
    const quickSnapshot = canQuickReuseBitget(currentView, connectionsRef.current.bitget.configured);
    if (!quickSnapshot || !currentView) return;
    if (opened === 'bitget') onOpen(null);
    const confirmSpec = tradeKeyConfirmDialog(currentView, { 'asset:bitget': 'native-spread:bitget' });
    reuseBusyRef.current = true;
    setReuseBusy(true);
    setReuseNotice(null);
    const controller = new AbortController();
    reuseControllerRef.current = controller;
    try {
      const ok = await dialog.confirm(
        confirmSpec?.message ?? '启用后，资产账本将在未配置独立只读连接时，借用原生跨所的 Bitget API 仅发送只读 GET 资产估值查询与链上充值地址核验（绝不下单、划转或复制密钥入资产库）。是否仍要启用此复用？',
        {
          title: confirmSpec?.title ?? '确认资产账本复用 Bitget 交易 API（仅只读）',
          confirmLabel: confirmSpec?.confirmLabel ?? '确认只读复用',
          tone: 'danger',
        },
      );
      if (!ok || !dialog.isAlive() || writerBusyRef.current) return;
      const canStillEnable = () =>
        dialog.isAlive()
        && !writerBusyRef.current
        && sameQuickReuseTarget(quickSnapshot, canQuickReuseBitget(reuseViewRef.current, connectionsRef.current.bitget.configured));
      if (!canStillEnable()) return;
      const updated = await api<CredentialReuseView>(CREDENTIAL_REUSE_PATH, {
        body: { bindings: { 'asset:bitget': 'native-spread:bitget' }, confirmTradeKeyRead: true },
        signal: controller.signal,
        canReplay: canStillEnable,
      });
      if (!dialog.isAlive()) return;
      reuseResource.commit(updated);
      invalidateOverviewDisplay(null, true);
      setReuseNotice({
        tone: 'ok',
        text: '已开启原生跨所 Bitget 只读复用，正在同步估值与充值核验状态。',
        sinceSync: connectionsRef.current.bitget.lastSync,
      });
      onReuseChanged?.();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      if (dialog.isAlive()) {
        setReuseNotice({
          tone: 'err',
          text: error instanceof Error ? error.message : String(error),
          sinceSync: connectionsRef.current.bitget.lastSync,
        });
        void reuseResource.refresh();
      }
    } finally {
      reuseControllerRef.current = null;
      reuseBusyRef.current = false;
      if (dialog.isAlive()) setReuseBusy(false);
    }
  };

  return <div className="connections-grid">
    {opened === 'variational'
      ? <SharedVarPanel now={now} onClose={() => onOpen(null)} onExpired={onExpired} onChanged={onVarSessionChanged} />
      : opened && connections[opened]
        ? <ConnectPanel key={opened} exchange={opened} configured={connections[opened].configured && !connections[opened].reusedFrom}
          accountMode={opened === 'bitget' ? connections.bitget.accountMode : undefined} writer={writer} externalBusy={reuseBusy} onClose={() => onOpen(null)} />
        : null}
    {CARD_EXCHANGES.map(name => {
      const connection = connections[name];
      if (!connection) return null;
      const reused = Boolean(connection.reusedFrom);
      const supportsReuse = name === 'gate' || name === 'hyperliquid' || name === 'bitget';
      const quickBitget = name === 'bitget' ? canQuickReuseBitget(reuseResource.data, connection.configured) : null;
      const bitgetModeTag = name === 'bitget' && connection.configured && connections.bitget.accountMode
        ? (connections.bitget.accountMode === 'uta' ? '统一账户（UTA） · ' : '经典账户 · ')
        : '';
      return <section className="panel connection-card" key={name} data-connection-card={name}>
        <div className="connection-card-title">
          <div className={'exchange-mark ' + name} aria-hidden="true">{CONNECTION_NAMES[name][0]}</div>
          <h2>{CONNECTION_NAMES[name]}</h2>
          <span className={'status ' + (connection.configured ? 'live' : 'amber')}>
            {reused ? '已互通' : connection.configured ? '已连接' : '未连接'}
          </span>
        </div>
        <p className="help">{DESCRIPTIONS[name]}</p>
        <p className="help sync-time">{bitgetModeTag}最近成功同步：{stamp(connection.lastSync)}</p>
        {reused ? (
          <p className="help">
            当前未保存独立连接，正只读复用「{connection.reusedFromLabel ?? connection.reusedFrom}」。可在 <a href="#/settings">设置 → 跨模块兼容 API 复用</a> 中调整，或在下方配置独立连接覆盖。
          </p>
        ) : quickBitget ? (
          <p className="help">
            检测到「{quickBitget.providerLabel}」已配置{quickBitget.accountModeHint || quickBitget.maskedIdentity
              ? `（${[quickBitget.accountModeHint, quickBitget.maskedIdentity].filter(Boolean).join(' · ')}）`
              : ''}，可一键只读复用，无需重复录入；也可在 <a href="#/settings">设置 → 跨模块兼容 API 复用</a> 中统一管理。
          </p>
        ) : !connection.configured && supportsReuse ? (
          <p className="help">
            若已在其他模块配置兼容账户，可前往 <a href="#/settings">设置 → 跨模块兼容 API 复用</a> 启用互通，无需重复录入。
          </p>
        ) : null}
        {name === 'bitget' && reuseNotice ? (
          <p className={reuseNotice.tone === 'err' ? 'error-text' : 'help'} role={reuseNotice.tone === 'err' ? 'alert' : 'status'} data-bitget-reuse-message="">{reuseNotice.text}</p>
        ) : null}
        {connection.error ? <p className="error-text">{connection.error}</p> : null}
        <div className="form-actions">
          {quickBitget ? (
            <button
              type="button"
              className="button primary"
              data-bitget-quick-reuse=""
              disabled={writer.busy || reuseBusy}
              onClick={() => void enableBitgetReuse()}
            >
              {reuseBusy ? '启用中…' : '一键复用原生跨所账户'}
            </button>
          ) : null}
          <button
            type="button"
            className={quickBitget ? 'button' : 'button primary'}
            disabled={writer.busy || reuseBusy}
            aria-expanded={opened === name}
            onClick={() => { writer.clear(); setReuseNotice(null); onOpen(name); }}
          >
            {name === 'variational' ? (connection.configured ? '管理共享会话' : '配置共享会话') : reused ? '配置独立连接' : (connection.configured ? '更新连接' : '连接账户')}
          </button>
        </div>
      </section>;
    })}
    <AsterAccounts accounts={accounts} now={now} writer={writer} />
    {evmWallets ? <EvmWallets view={evmWallets} now={now} writer={writer} /> : null}
  </div>;
}

function SharedVarPanel({ now, onClose, onExpired, onChanged }: { now: number; onClose: () => void; onExpired: () => void; onChanged: () => void }) {
  const panel = useRef<HTMLDivElement | null>(null);
  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }); }, []);
  return <div ref={panel} className="panel edit-panel connect-panel">
    <VariationalSessionForm
      id="asset-var-session"
      now={now}
      endpoints={ASSET_VAR_SESSION_ENDPOINTS}
      allowRemove={true}
      title="管理共享 Variational 会话"
      helpText="与原油行情监控、DEX 价差及原生跨所共用同一份本机 0600 会话。从已登录 Variational 的浏览器 Cookie 分别复制 vr-token 与（可选）vr-ll-token 的值，填了 vr-ll-token 后后台会在到期前自动续期，并同步 Variational 净权益与持仓；移除会同步影响所有共用 Var 会话的模块。"
      writeTimeoutMs={80_000}
      onClose={onClose}
      onSaved={onChanged}
      onExpired={onExpired}
    />
  </div>;
}

/** The workbench's 连接 dialog: the fields this exchange needs, sent once to be verified and saved encrypted. */
function ConnectPanel({ exchange, configured, accountMode: savedMode, writer, externalBusy = false, onClose }: { exchange: DirectCardExchange; configured: boolean; accountMode?: BitgetMode; writer: Writer; externalBusy?: boolean; onClose: () => void }) {
  const [key, setKey] = useState(''), [secret, setSecret] = useState(''), [passphrase, setPassphrase] = useState('');
  const [accountMode, setAccountMode] = useState<BitgetMode>(savedMode ?? 'uta');
  const [region, setRegion] = useState('global'), [walletAddress, setWalletAddress] = useState('');
  const panel = useRef<HTMLElement | null>(null);
  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const busy = writer.busy || externalBusy;
  const submit = () => {
    if (busy) return;
    const credentials = connectionCredentials(exchange, { key, secret, passphrase, accountMode, region, walletAddress });
    void writer.run(CONNECTIONS_PATH, credentials, onClose);
  };
  const error = writer.errorOf(CONNECTIONS_PATH, CONNECTIONS_DELETE_PATH);
  const secretInput = { autoComplete: 'new-password', spellCheck: false, autoCapitalize: 'none' } as const;
  return <section ref={panel} className="panel edit-panel connect-panel" aria-label={'连接 ' + CONNECTION_NAMES[exchange]}>
    <h2>连接 {CONNECTION_NAMES[exchange]}</h2>
    <p className="help">{PANEL_INTRO[exchange]}</p>
    {exchange !== 'hyperliquid' && exchange !== 'rh-lighter' ? <InsecureTransportNotice /> : null}
    <form className="form-grid" onSubmit={event => { event.preventDefault(); submit(); }}>
      {exchange === 'bitget' ? <label>账户模式<select value={accountMode} onChange={event => setAccountMode(event.target.value === 'classic' ? 'classic' : 'uta')}>
        <option value="uta">统一账户（UTA）</option><option value="classic">经典账户</option></select></label> : null}
      {exchange === 'hyperliquid' ? <label>主账户地址<input autoComplete="off" spellCheck={false} autoCapitalize="none" required pattern={ADDRESS_PATTERN} placeholder="0x…" value={walletAddress} onChange={event => setWalletAddress(event.target.value)} /><span className="help">填写套利执行账户的主账户地址（交易所显示的钱包地址），不要填写 API 钱包（agent）地址，无需私钥。</span></label>
        : exchange === 'rh-lighter' ? <label>L1 钱包地址<input autoComplete="off" spellCheck={false} autoCapitalize="none" required pattern={ADDRESS_PATTERN} placeholder="0x…" value={walletAddress} onChange={event => setWalletAddress(event.target.value)} /><span className="help">填写在 Lighter on Robinhood Chain 注册账户所用的以太坊 L1 钱包地址，该地址下的主账户与子账户一并汇总；无需私钥或 API Key。</span></label>
        : <>
          <label>API Key<input autoComplete="off" spellCheck={false} autoCapitalize="none" required value={key} onChange={event => setKey(event.target.value)} /></label>
          <label>API Secret<input type="password" {...secretInput} required value={secret} onChange={event => setSecret(event.target.value)} /></label>
        </>}
      {exchange === 'okx' || exchange === 'bitget' ? <label>Passphrase<input type="password" {...secretInput} required maxLength={256} value={passphrase} onChange={event => setPassphrase(event.target.value)} /><span className="help">创建 {CONNECTION_NAMES[exchange]} API 时设置的口令。</span></label> : null}
      {exchange === 'bybit' ? <label>账户地区<select aria-label="账户地区" value={region} onChange={event => setRegion(event.target.value)}>{REGIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label> : null}
      <p className="help">{PANEL_HELP[exchange]}</p>
      {error ? <p className="error-text" role="alert">{error}</p> : null}
      <div className="form-actions">
        <button type="button" className="button" disabled={busy} onClick={onClose}>取消</button>
        {configured ? <button type="button" className="button" disabled={busy} onClick={() => void writer.run(CONNECTIONS_DELETE_PATH, { exchange }, onClose)}>断开并保留估值</button> : null}
        <button type="submit" className="button primary" disabled={busy}>{writer.busy ? '验证中…' : '验证并连接'}</button>
      </div>
    </form>
  </section>;
}

type Editing = { id: string; existing: boolean };

/** aster-accounts-panel.tsx: each account has its own API Pro wallet, synced apart and summed. */
function AsterAccounts({ accounts, now, writer }: { accounts: AsterAccount[]; now: number; writer: Writer }) {
  const [editing, setEditing] = useState<Editing | null>(null), [removing, setRemoving] = useState<AsterAccount | null>(null);
  const open = (account?: AsterAccount) => { writer.clear(); setRemoving(null); setEditing({ id: account?.id ?? newRequestId(), existing: !!account }); };
  const ask = (account: AsterAccount) => { writer.clear(); setEditing(null); setRemoving(account); };
  const edited = editing ? accounts.find(account => account.id === editing.id) : undefined;
  return <section className="panel connection-card aster-accounts-panel">
    <div className="aster-heading"><div className="connection-card-title"><div className="exchange-mark aster" aria-hidden="true">A</div><h2>Aster</h2><span className="status">{accounts.length} 个账号</span></div>
      <button type="button" className="button primary" disabled={writer.busy || accounts.length >= ASTER_LIMIT} onClick={() => open()}><Plus size={16} aria-hidden="true" />新增 Aster 账号</button></div>
    <p className="help">每个账号使用自己的 API Pro 钱包地址和私钥，分别同步后汇总。最多 {ASTER_LIMIT} 个账号；每个实际账户只添加一次，更换 API 钱包请使用“更新连接”。</p>
    {editing ? <AsterForm key={editing.id} editing={editing} account={edited} writer={writer} onClose={() => setEditing(null)} /> : null}
    {removing ? <section className="edit-panel aster-remove" aria-label={'移除 ' + removing.name}>
      <h3>移除 {removing.name}</h3>
      <p className="help">删除此账号的连接和已保存私钥，其资产将不再计入当前汇总。过往日期的快照保留，今天的快照会更新。</p>
      {writer.errorOf(ASTER_DELETE_PATH) ? <p className="error-text" role="alert">{writer.errorOf(ASTER_DELETE_PATH)}</p> : null}
      <div className="form-actions"><button type="button" className="button" disabled={writer.busy} onClick={() => setRemoving(null)}>取消</button><button type="button" className="button danger" disabled={writer.busy} onClick={() => void writer.run(ASTER_DELETE_PATH, { id: removing.id, action: 'remove' }, () => setRemoving(null))}>确认移除</button></div>
    </section> : null}
    {accounts.length === 0 ? <p className="help section-note">尚未添加账号。首次连接成功后，以账户余额替换原表 Aster 估值。</p> : <div className="aster-account-list">{accounts.map(account => {
      const unknown = account.value === null;
      const stale = unknown || !!account.error || !account.configured || isTimestampStale(account.updatedAt, now, ASSET_SYNC_STALE_MS);
      return <article className="aster-account" key={account.id}>
        <div className="aster-heading"><h3>{account.name}</h3><span className={'status ' + (stale ? 'amber' : 'live')}>{!account.configured ? '已断开 · ' + (unknown ? '估值缺失' : '保留旧值') : unknown ? '估值缺失' : account.error ? '同步失败 · 保留旧值' : stale ? '数据已过期 · 保留旧值' : '已连接'}</span></div>
        <strong className="aster-account-value">{account.value === null ? '—' : '$ ' + money(account.value)} <small>USD</small></strong>
        <p className="help">{account.scope}{account.label ? ' · 钱包尾号 ' + account.label : ''}<br />最近成功同步：{stamp(account.lastSync)}</p>
        {account.error ? <p className="error-text" role="status">{account.error}</p> : null}
        <div className="form-actions"><button type="button" className="button" disabled={writer.busy} onClick={() => open(account)}><Pencil size={14} aria-hidden="true" />{account.configured ? '更新连接' : '重新连接'}</button><button type="button" className="button" disabled={writer.busy} onClick={() => ask(account)}><Trash2 size={14} aria-hidden="true" />移除账号</button></div>
      </article>;
    })}</div>}
  </section>;
}

function AsterForm({ editing, account, writer, onClose }: { editing: Editing; account: AsterAccount | undefined; writer: Writer; onClose: () => void }) {
  const [name, setName] = useState(account?.name ?? ''), [address, setAddress] = useState(''), [secret, setSecret] = useState(''), [includeSpot, setIncludeSpot] = useState(account?.includeSpot ?? false);
  const panel = useRef<HTMLElement | null>(null);
  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const path = editing.existing ? ASTER_EDIT_PATH : ASTER_ADD_PATH;
  const error = writer.errorOf(path, ASTER_DELETE_PATH);
  return <section ref={panel} className="edit-panel aster-form" aria-label={editing.existing ? '更新 Aster 账号' : '新增 Aster 账号'}>
    <h3>{editing.existing ? '更新 Aster 账号' : '新增 Aster 账号'}</h3>
    <p className="help">验证钱包与余额后加密保存。私钥仅用于服务端签名，程序仅查询余额。</p>
    <InsecureTransportNotice />
    <form className="form-grid" onSubmit={event => { event.preventDefault(); void writer.run(path, { id: editing.id, name: name.trim(), walletAddress: address.trim(), privateKey: secret.trim(), includeSpot }, onClose); }}>
      <label>账号名称<input maxLength={40} required value={name} onChange={event => setName(event.target.value)} placeholder="例如：主账号、备用账号" /></label>
      <label>API 钱包地址<input autoComplete="off" spellCheck={false} autoCapitalize="none" placeholder="0x…" required value={address} onChange={event => setAddress(event.target.value)} /></label>
      <label>API 钱包私钥<input type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none" required value={secret} onChange={event => setSecret(event.target.value)} /></label>
      <label className="checkbox-label"><input type="checkbox" checked={includeSpot} onChange={event => setIncludeSpot(event.target.checked)} />同时同步现货账户</label>
      <p className="help">填写 Aster「API Pro」生成的 API 钱包地址和私钥；不需要主钱包私钥。范围不含质押资产。</p>
      {error ? <p className="error-text" role="alert">{error}</p> : null}
      <div className="form-actions">
        <button type="button" className="button" disabled={writer.busy} onClick={onClose}>取消</button>
        {editing.existing && account?.configured ? <button type="button" className="button" disabled={writer.busy} onClick={() => void writer.run(ASTER_DELETE_PATH, { id: editing.id, action: 'disconnect' }, onClose)}>断开并保留估值</button> : null}
        <button type="submit" className="button primary" disabled={writer.busy}>{writer.busy ? '验证中…' : '验证并保存'}</button>
      </div>
    </form>
  </section>;
}

type EvmPanel = { kind: 'key' } | { kind: 'add'; id: string } | { kind: 'edit'; wallet: EvmWalletView } | { kind: 'remove'; wallet: EvmWalletView };

/** EVM 钱包（docs/asset.md《EVM 钱包地址资产扫描》）: one Zerion key, then up to ten named addresses summed into one row. */
function EvmWallets({ view, now, writer }: { view: EvmWalletsView; now: number; writer: Writer }) {
  const [panel, setPanel] = useState<EvmPanel | null>(null);
  const [refreshing, setRefreshing] = useState<'all' | string | null>(null);
  const [refreshTarget, setRefreshTarget] = useState<'all' | string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const open = (next: EvmPanel) => { writer.clear(); setRefreshTarget(null); setPanel(next); };
  const close = () => setPanel(null);
  const { key, wallets, limit, intervalMinutes, rateLimitedUntil } = view;
  const limited = !!rateLimitedUntil && Date.parse(rateLimitedUntil) > now;
  const refresh = (id?: string) => {
    if (writer.busy) return;
    const target = id ?? 'all';
    const startedAt = Date.now();
    const beforeSync = new Map(wallets.map(wallet => [wallet.id, wallet.lastSync]));
    const expectedIds = new Set(wallets.filter(wallet => {
      if (wallet.nextAttemptAt === null || !wallet.lastSync) return true;
      const synced = Date.parse(wallet.lastSync);
      return !Number.isFinite(synced) || startedAt - synced >= EVM_MANUAL_COOLDOWN_MS;
    }).map(wallet => wallet.id));
    writer.clear();
    setRefreshTarget(target);
    setRefreshing(target);
    void writer.run<AssetLedgerView>(
      EVM_REFRESH_PATH,
      id ? { id } : {},
      () => {},
      {
        saved: result => {
          const evm = result.evmWallets;
          if (!evm || evm.key.error) return null;
          if (id) {
            const targetWallet = evm.wallets.find(wallet => wallet.id === id);
            return targetWallet && !targetWallet.error ? '已完成地址更新' : null;
          }
          if (evm.wallets.some(wallet => wallet.error)) return null;
          const partial = evm.wallets.some(wallet => expectedIds.has(wallet.id) && wallet.lastSync === beforeSync.get(wallet.id));
          return partial ? '已更新部分地址，其余地址将在下一轮继续' : '已完成 EVM 钱包更新';
        },
      },
    ).finally(() => { if (mounted.current) setRefreshing(current => current === target ? null : current); });
  };
  const refreshError = writer.errorOf(EVM_REFRESH_PATH);
  const showHeaderRefreshError = Boolean(refreshError && (refreshTarget === null || refreshTarget === 'all' || !wallets.some(wallet => wallet.id === refreshTarget)));
  const keyText = key.configured ? '已保存 · 尾号 ' + (key.label ?? '—') : key.label ? '已删除（原尾号 ' + key.label + '）· 地址保留旧值，不再读取' : '未保存';
  return <section className="panel connection-card aster-accounts-panel evm-wallets-panel">
    <div className="aster-heading"><div className="connection-card-title"><div className="exchange-mark evm-wallet" aria-hidden="true">E</div><h2>EVM 钱包</h2><span className={'status ' + (key.configured && !key.error ? 'live' : 'amber')}>{wallets.length} 个地址</span></div>
      <div className="form-actions">
        <button type="button" className="button" disabled={writer.busy || limited || !key.configured || wallets.length === 0} onClick={() => refresh()}><RefreshCw size={15} className={refreshing === 'all' ? 'loading-spin' : undefined} aria-hidden="true" />{refreshing === 'all' ? '更新中…' : '立即更新'}</button>
        <button type="button" className="button" disabled={writer.busy} aria-expanded={panel?.kind === 'key'} onClick={() => open({ kind: 'key' })}>{key.configured ? '更换 Zerion Key' : '保存 Zerion Key'}</button>
        <button type="button" className="button primary" disabled={writer.busy || limited || !key.configured || wallets.length >= limit} aria-expanded={panel?.kind === 'add'} onClick={() => open({ kind: 'add', id: newRequestId() })}><Plus size={16} aria-hidden="true" />添加地址</button>
      </div></div>
    <p className="help">数据来自 Zerion：读取 Ethereum、Base、Arbitrum 与 BNB Chain 上的钱包代币和 DeFi 协议仓位，借款按负数计入，全部地址汇总为资产明细里的一行。每个地址约 {intervalMinutes} 分钟读取一次，可手动立即更新，最多 {limit} 个地址；地址会发送给 api.zerion.io，只读，不需要私钥。</p>
    <p className="help sync-time">Zerion API Key：{keyText}</p>
    {key.error ? <p className="error-text" role="status">{key.error}</p> : null}
    {limited ? <p className="help" role="status">Zerion 限流中，所有地址暂停读取至 {stamp(rateLimitedUntil)}。{wallets.length ? '已保存的地址到期后自动重试。' : ''}</p> : null}
    {showHeaderRefreshError ? <p className="error-text" role="alert">{refreshError}</p> : null}
    {panel?.kind === 'key' ? <EvmKeyForm configured={key.configured} writer={writer} onClose={close} /> : null}
    {panel?.kind === 'add' ? <EvmWalletForm key={panel.id} id={panel.id} limited={limited} writer={writer} onClose={close} /> : null}
    {panel?.kind === 'edit' ? <EvmWalletForm key={panel.wallet.id} id={panel.wallet.id} wallet={panel.wallet} writer={writer} onClose={close} /> : null}
    {panel?.kind === 'remove' ? <section className="edit-panel aster-remove" aria-label={'删除 ' + panel.wallet.name}>
      <h3>删除 {panel.wallet.name}</h3>
      <p className="help">删除该地址及其估值，汇总行不再计入它；删完最后一个地址时汇总行一并删除。过往日期的快照保留，今天的快照会更新。</p>
      {writer.errorOf(EVM_DELETE_PATH) ? <p className="error-text" role="alert">{writer.errorOf(EVM_DELETE_PATH)}</p> : null}
      <div className="form-actions"><button type="button" className="button" disabled={writer.busy} onClick={close}>取消</button><button type="button" className="button danger" disabled={writer.busy} onClick={() => void writer.run(EVM_DELETE_PATH, { id: panel.wallet.id }, close)}>确认删除</button></div>
    </section> : null}
    {wallets.length === 0 ? <p className="help section-note">{key.configured ? '尚未添加地址。' : '先保存 Zerion API Key（在 Zerion 开发者后台免费注册），再添加地址。'}</p> : <div className="aster-account-list">{wallets.map(wallet => {
      const unknown = wallet.value === null;
      const state = evmWalletSyncState(wallet, key.configured, now);
      const next = wallet.nextAttemptAt ? Date.parse(wallet.nextAttemptAt) : NaN;
      return <article className="aster-account" key={wallet.id}>
        <div className="aster-heading"><h3>{wallet.name}</h3><span className={'status ' + (state.startsWith('已同步') ? 'live' : 'amber')}>{state}</span></div>
        <strong className="aster-account-value">{unknown ? '—' : '$ ' + money(wallet.value!)} <small>USD</small></strong>
        <p className="help">地址尾号 {wallet.label || '—'}<br />最近成功读取：{stamp(wallet.lastSync)}<br />下次读取：{!key.configured ? '保存 Key 后' : Number.isFinite(next) && next > now ? stamp(wallet.nextAttemptAt) : '下一轮同步'}</p>
        {wallet.error ? <p className="error-text" role="status">{wallet.error}</p> : null}
        {key.configured && !wallet.error && wallet.summaryOnly ? <p className="help">明细受限，已按链更新净值，包含 DeFi 仓位。稍后自动重试读取代币明细。</p> : null}
        {refreshError && refreshTarget === wallet.id ? <p className="error-text" role="alert">{refreshError}</p> : null}
        <div className="form-actions"><button type="button" className="button" disabled={writer.busy || limited || !key.configured} onClick={() => refresh(wallet.id)}><RefreshCw size={14} className={refreshing === wallet.id ? 'loading-spin' : undefined} aria-hidden="true" />{refreshing === wallet.id ? '更新中…' : '更新'}</button><button type="button" className="button" disabled={writer.busy} onClick={() => open({ kind: 'edit', wallet })}><Pencil size={14} aria-hidden="true" />改名</button><button type="button" className="button" disabled={writer.busy} onClick={() => open({ kind: 'remove', wallet })}><Trash2 size={14} aria-hidden="true" />删除地址</button></div>
      </article>;
    })}</div>}
  </section>;
}

function EvmKeyForm({ configured, writer, onClose }: { configured: boolean; writer: Writer; onClose: () => void }) {
  const [apiKey, setApiKey] = useState('');
  const panel = useRef<HTMLElement | null>(null);
  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const error = writer.errorOf(EVM_KEY_PATH, EVM_KEY_DELETE_PATH);
  return <section ref={panel} className="edit-panel aster-form" aria-label={configured ? '更换 Zerion API Key' : '保存 Zerion API Key'}>
    <h3>{configured ? '更换 Zerion API Key' : '保存 Zerion API Key'}</h3>
    <p className="help">先向 Zerion 验证该 Key，通过后加密保存；保存后所有地址在下一轮同步时重新读取。</p>
    <InsecureTransportNotice />
    <form className="form-grid" onSubmit={event => { event.preventDefault(); void writer.run(EVM_KEY_PATH, { apiKey: apiKey.trim() }, onClose); }}>
      <label>Zerion API Key<input type="password" autoComplete="off" spellCheck={false} autoCapitalize="none" required minLength={8} maxLength={256} value={apiKey} onChange={event => setApiKey(event.target.value)} /></label>
      <p className="help">免费档（Developer）即可；页面与接口只显示 Key 的末 4 位。</p>
      {error ? <p className="error-text" role="alert">{error}</p> : null}
      <div className="form-actions">
        <button type="button" className="button" disabled={writer.busy} onClick={onClose}>取消</button>
        {configured ? <button type="button" className="button" disabled={writer.busy} onClick={() => void writer.run(EVM_KEY_DELETE_PATH, {}, onClose)}>删除 Key 并保留估值</button> : null}
        <button type="submit" className="button primary" disabled={writer.busy}>{writer.busy ? '验证中…' : '验证并保存'}</button>
      </div>
    </form>
  </section>;
}

function EvmWalletForm({ id, wallet, limited = false, writer, onClose }: { id: string; wallet?: EvmWalletView; limited?: boolean; writer: Writer; onClose: () => void }) {
  const [name, setName] = useState(wallet?.name ?? ''), [address, setAddress] = useState('');
  const panel = useRef<HTMLElement | null>(null);
  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const path = wallet ? EVM_EDIT_PATH : EVM_ADD_PATH;
  const error = writer.errorOf(path);
  const submit = () => void writer.run(path, wallet ? { id, name: name.trim() } : { id, name: name.trim(), walletAddress: address.trim() }, onClose);
  return <section ref={panel} className="edit-panel aster-form" aria-label={wallet ? '修改地址名称' : '添加 EVM 地址'}>
    <h3>{wallet ? '修改地址名称' : '添加 EVM 地址'}</h3>
    {wallet ? null : <p className="help">保存前向 Zerion 读取一次；Zerion 首次准备新地址的数据时可能稍等片刻，仍未就绪则先保存为待估值，约 1 分钟后自动重读。</p>}
    <form className="form-grid" onSubmit={event => { event.preventDefault(); if (!limited) submit(); }}>
      <label>地址名称<input maxLength={40} required value={name} onChange={event => setName(event.target.value)} placeholder="例如：主钱包、冷钱包" /></label>
      {wallet ? null : <label>钱包地址<input autoComplete="off" spellCheck={false} autoCapitalize="none" required pattern={ADDRESS_PATTERN} placeholder="0x…" value={address} onChange={event => setAddress(event.target.value)} /><span className="help">0x 开头的 EVM 地址，四条链共用同一地址；只读，不需要私钥。</span></label>}
      {error ? <p className="error-text" role="alert">{error}</p> : null}
      <div className="form-actions">
        <button type="button" className="button" disabled={writer.busy} onClick={onClose}>取消</button>
        <button type="submit" className="button primary" disabled={writer.busy || limited}>{writer.busy ? (wallet ? '正在保存' : '读取中…') : wallet ? '保存名称' : '读取并添加'}</button>
      </div>
    </form>
  </section>;
}

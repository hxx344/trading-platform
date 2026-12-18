// CEX 接针（Gate + Bitget -> Binance）多所账户凭据接入与管理组件（web/src/CexWickPage.tsx）.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { CexWickSetupView } from '../../../src/cex-wick/setup.ts';
import { api } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { insecurePage } from '../page-transport.ts';
import { Callout } from '../StateViews.tsx';
import type { useWrite } from '../varlighter/parts.tsx';
import {
  fmtDateTime,
  initialSetupForm,
  SOURCE_KIND_LABELS,
  validateSetupForm,
  type CexWickSetupForm,
} from './cex-wick-form.ts';

type SetupWriteHandle = ReturnType<typeof useWrite>;

const SETUP_PATH = '/api/cex-wick/setup';
const RESET_PATH = '/api/cex-wick/setup/reset';

function SetupForm({
  setup,
  submitLabel,
  onCancel,
  onDone,
}: {
  setup: CexWickSetupView;
  submitLabel: string;
  onCancel?: () => void;
  onDone: () => void;
}) {
  const [form, setForm] = useState<CexWickSetupForm>(() => initialSetupForm(setup));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const patch = <K extends keyof CexWickSetupForm>(key: K, value: CexWickSetupForm[K]) => {
    setError(null);
    setForm(prev => ({ ...prev, [key]: value }));
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const checked = validateSetupForm(form, setup);
    if (!checked.ok) {
      setError(checked.error);
      return;
    }
    setBusy(true);
    setError(null);
    void api(SETUP_PATH, { body: checked.payload })
      .then(() => {
        setForm(prev => ({
          ...prev,
          gateApiKey: '',
          gateApiSecret: '',
          bitgetApiKey: '',
          bitgetApiSecret: '',
          bitgetPassphrase: '',
          binanceApiKey: '',
          binanceApiSecret: '',
        }));
        onDone();
      })
      .catch(cause => {
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const isReplace = setup.gate.configured || setup.bitget.configured;
  const pageInsecure = typeof window !== 'undefined' && insecurePage(window.location);

  return <form className="cw-stack" data-cex-wick-setup-form onSubmit={handleSubmit}>
    {pageInsecure ? (
      <Callout tone="warning">
        <strong>当前页面使用明文 HTTP 连接</strong>：建议仅通过本机回环（127.0.0.1 / localhost）或 HTTPS 访问，避免 API 密钥与口令在网络传输中暴露。
      </Callout>
    ) : null}
    {error ? <Callout tone="error"><strong>无法保存账户凭据</strong>：{error}</Callout> : null}

    <fieldset className="cw-fieldset">
      <legend>Gate 接针账户</legend>
      <div className="cw-setup-mode">
        <label className="cw-check">
          <input
            type="checkbox"
            checked={form.gateEnabled}
            onChange={e => patch('gateEnabled', e.target.checked)}
            data-setup-gate-enabled
          />
          <span>启用 Gate USDT 永续合约接针（独立 API 密钥；保存时实时核验 UID）</span>
        </label>
        {form.gateEnabled ? <div className="cw-grid cw-grid-2">
          <label className="cw-field">
            <span>Gate 账户展示名</span>
            <input
              type="text"
              className="cw-input"
              value={form.gateAccountName}
              onChange={e => patch('gateAccountName', e.target.value)}
              placeholder="gate-wick"
              autoComplete="off"
              data-setup-gate-name
            />
          </label>
          <label className="cw-field">
            <span>Gate API Key</span>
            <input
              type="text"
              className="cw-input cw-mono"
              value={form.gateApiKey}
              onChange={e => patch('gateApiKey', e.target.value)}
              placeholder={isReplace && setup.gate.configured ? '更换或保存时须重新输入完整 Key' : 'Gate APIv4 Key'}
              autoComplete="off"
              data-setup-gate-key
            />
          </label>
          <label className="cw-field">
            <span>Gate API Secret</span>
            <input
              type="password"
              className="cw-input cw-mono"
              value={form.gateApiSecret}
              onChange={e => patch('gateApiSecret', e.target.value)}
              placeholder="仅服务端加密/0600 文件保存，不回显"
              autoComplete="new-password"
              data-setup-gate-secret
            />
          </label>
        </div> : <p className="muted">本次不接入 Gate，可稍后随时在本页补配。</p>}
      </div>
    </fieldset>

    <fieldset className="cw-fieldset">
      <legend>Bitget 接针账户</legend>
      <div className="cw-setup-mode">
        <label className="cw-check">
          <input
            type="checkbox"
            checked={form.bitgetEnabled}
            onChange={e => patch('bitgetEnabled', e.target.checked)}
            data-setup-bitget-enabled
          />
          <span>启用 Bitget USDT-FUTURES 合约接针</span>
        </label>
        {form.bitgetEnabled ? <>
          <div className="cw-radio-row">
            <label className="cw-check">
              <input
                type="radio"
                name="cexWickBitgetSource"
                value="platform"
                disabled={!setup.platformBitgetAvailable}
                checked={form.bitgetSource === 'platform'}
                onChange={() => patch('bitgetSource', 'platform')}
                data-setup-bitget-source="platform"
              />
              <span>
                复用平台 Bitget 账户（bitget-account.json
                {setup.platformBitgetAvailable ? `，UID ${setup.platformBitgetAccountId}` : '，尚未配置'}）
              </span>
            </label>
            <label className="cw-check">
              <input
                type="radio"
                name="cexWickBitgetSource"
                value="dedicated"
                checked={form.bitgetSource === 'dedicated'}
                onChange={() => patch('bitgetSource', 'dedicated')}
                data-setup-bitget-source="dedicated"
              />
              <span>独立 Bitget API 密钥（须与平台 Bitget 为不同 UID）</span>
            </label>
          </div>
          <div className="cw-grid cw-grid-2">
            <label className="cw-field">
              <span>Bitget 账户展示名</span>
              <input
                type="text"
                className="cw-input"
                value={form.bitgetAccountName}
                onChange={e => patch('bitgetAccountName', e.target.value)}
                placeholder="bitget-wick"
                autoComplete="off"
                data-setup-bitget-name
              />
            </label>
            {form.bitgetSource === 'dedicated' ? <>
              <label className="cw-field">
                <span>Bitget API Key</span>
                <input
                  type="text"
                  className="cw-input cw-mono"
                  value={form.bitgetApiKey}
                  onChange={e => patch('bitgetApiKey', e.target.value)}
                  placeholder="Bitget V2 API Key"
                  autoComplete="off"
                  data-setup-bitget-key
                />
              </label>
              <label className="cw-field">
                <span>Bitget API Secret</span>
                <input
                  type="password"
                  className="cw-input cw-mono"
                  value={form.bitgetApiSecret}
                  onChange={e => patch('bitgetApiSecret', e.target.value)}
                  placeholder="仅服务端 0600 落盘，不回显"
                  autoComplete="new-password"
                  data-setup-bitget-secret
                />
              </label>
              <label className="cw-field">
                <span>Bitget Passphrase</span>
                <input
                  type="password"
                  className="cw-input cw-mono"
                  value={form.bitgetPassphrase}
                  onChange={e => patch('bitgetPassphrase', e.target.value)}
                  placeholder="Bitget V2 API 口令"
                  autoComplete="new-password"
                  data-setup-bitget-passphrase
                />
              </label>
            </> : null}
          </div>
        </> : <p className="muted">本次不接入 Bitget，可稍后随时在本页补配。</p>}
      </div>
    </fieldset>

    <fieldset className="cw-fieldset">
      <legend>Binance 同步对冲腿账户</legend>
      <div className="cw-setup-mode">
        <div className="cw-radio-row">
          <label className="cw-check">
            <input
              type="radio"
              name="cexWickBinanceSource"
              value="oil"
              disabled={!setup.oilBinanceAvailable}
              checked={form.binanceSource === 'oil'}
              onChange={() => patch('binanceSource', 'oil')}
              data-setup-binance-source="oil"
            />
            <span>
              复用原油执行账户（oil Binance
              {setup.oilBinanceAvailable
                ? `：${setup.oilBinanceAccountId} / ${setup.oilBinanceAccountMode}`
                : '：当前服务未挂载 oil Binance'}）
            </span>
          </label>
          <label className="cw-check">
            <input
              type="radio"
              name="cexWickBinanceSource"
              value="dedicated"
              checked={form.binanceSource === 'dedicated'}
              onChange={() => patch('binanceSource', 'dedicated')}
              data-setup-binance-source="dedicated"
            />
            <span>独立 Binance 子账户（须填写 UID、账户模式与 API 密钥）</span>
          </label>
        </div>
        {form.binanceSource === 'dedicated' ? <div className="cw-grid cw-grid-2">
          <label className="cw-field">
            <span>Binance 账户 UID / Account ID</span>
            <input
              type="text"
              className="cw-input cw-mono"
              value={form.binanceAccountId}
              onChange={e => patch('binanceAccountId', e.target.value)}
              placeholder="如 bn-wick-sub1"
              autoComplete="off"
              data-setup-binance-id
            />
          </label>
          <label className="cw-field">
            <span>Binance 账户模式</span>
            <select
              className="cw-input"
              value={form.binanceAccountMode}
              onChange={e => patch('binanceAccountMode', e.target.value as 'standard' | 'portfolio-margin')}
              data-setup-binance-mode
            >
              <option value="portfolio-margin">统一账户（portfolio-margin）</option>
              <option value="standard">标准 U 本位合约（standard）</option>
            </select>
          </label>
          <label className="cw-field">
            <span>Binance API Key</span>
            <input
              type="text"
              className="cw-input cw-mono"
              value={form.binanceApiKey}
              onChange={e => patch('binanceApiKey', e.target.value)}
              autoComplete="off"
              data-setup-binance-key
            />
          </label>
          <label className="cw-field">
            <span>Binance API Secret</span>
            <input
              type="password"
              className="cw-input cw-mono"
              value={form.binanceApiSecret}
              onChange={e => patch('binanceApiSecret', e.target.value)}
              autoComplete="new-password"
              data-setup-binance-secret
            />
          </label>
        </div> : null}
      </div>
    </fieldset>

    <div className="cw-actions">
      <button type="submit" className="button primary" disabled={busy || !setup.canManage} data-setup-submit>
        {busy ? '核验并激活中…' : submitLabel}
      </button>
      {onCancel ? (
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel} data-setup-cancel>
          取消
        </button>
      ) : null}
    </div>
  </form>;
}

export function CexWickSetupPanel({
  setup,
  onChanged,
}: {
  setup: CexWickSetupView;
  onChanged: () => Promise<void> | void;
}) {
  const dialog = useDialogGuard();
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);

  const handleClearBroken = async () => {
    const ok = await dialog.confirm(
      '确认删除磁盘上失效的 cex-wick-credentials.json？删除后将自动切回免 API 观察模式，或可随时重新录入 Gate / Bitget / Binance 实盘账户；历史 cex-wick.sqlite 账本仍保留。',
      { title: '清除失效凭据文件', confirmLabel: '确认清除', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive()) return;
    setClearing(true);
    setClearError(null);
    try {
      await api(RESET_PATH, { body: { confirm: setup.confirmToken ?? 'clear' } });
      await onChanged();
    } catch (cause) {
      setClearError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setClearing(false);
    }
  };

  return <section className="panel" data-cex-wick-setup>
    <div className="section-head">
      <h2>接入 CEX 接针账户（Gate / Bitget + Binance）</h2>
      <span className="small-note">默认以模拟盘或停止状态激活，凭据只写本地 0600 文件，不回显密钥</span>
    </div>
    <div className="panel-body cw-stack">
      <p className="muted">
        CEX 接针在 Gate 与/或 Bitget 挂单捕捉短时插针偏离，并在共享 Binance 永续合约同步对冲（L205 自动排除原油、Apyx 及原生跨所重叠合约，默认对新币种隔离持仓）。
      </p>

      {setup.stage === 'starting' ? (
        <Callout tone="info">
          <strong>{setup.observeOnly ? '正在启动免 API 观察模式' : '正在核验账户并启动策略工作线程'}</strong>：
          {setup.observeOnly
            ? '正在初始化 Gate / Bitget 公开行情与模拟盘环境，请稍候…'
            : '正在连接交易所核对 Gate / Bitget 与 Binance 账户权限、L205 冲突与历史未结清状态，请稍候…'}
        </Callout>
      ) : null}

      {setup.error ? (
        <Callout tone="error">
          <strong>账户接入或启动异常</strong>：{setup.error}
          {clearError ? `（清除失败：${clearError}）` : ''}
        </Callout>
      ) : null}

      {setup.storedFileOnDisk && !setup.gate.configured && !setup.bitget.configured && !setup.managed ? (
        <div className="cw-actions">
          <button
            type="button"
            className="button secondary"
            disabled={clearing}
            onClick={() => void handleClearBroken()}
            data-setup-clear-broken
          >
            {clearing ? '清除中…' : '清除失效的凭据文件'}
          </button>
        </div>
      ) : null}

      {!setup.canManage && setup.manageBlockedReasons.length > 0 ? (
        <Callout tone="warning">
          <strong>当前暂不可修改账户</strong>：{setup.manageBlockedReasons.join('；')}
        </Callout>
      ) : null}

      {setup.managed ? (
        <p className="muted">当前服务使用 config.json 托管的 `cexWick` 配置，如需调整请更新服务器配置文件并重启。</p>
      ) : setup.stage !== 'starting' ? (
        <SetupForm
          setup={setup}
          submitLabel={setup.gate.configured || setup.bitget.configured ? '重新验证并激活' : '核验并激活 CEX 接针'}
          onDone={() => void onChanged()}
        />
      ) : null}
    </div>
  </section>;
}

export function AccountCredentialsCard({
  setup,
  write,
  onChanged,
  defaultOpen,
  onConsumedDefaultOpen,
}: {
  setup: CexWickSetupView;
  write: SetupWriteHandle;
  onChanged: () => Promise<void> | void;
  defaultOpen?: boolean;
  onConsumedDefaultOpen?: () => void;
}) {
  const dialog = useDialogGuard();
  const cardRef = useRef<HTMLElement>(null);
  const [editing, setEditing] = useState(Boolean(defaultOpen && !setup.managed && setup.canManage));

  useEffect(() => {
    if (defaultOpen) {
      if (!setup.managed && setup.canManage) setEditing(true);
      cardRef.current?.scrollIntoView?.({ block: 'start' });
      onConsumedDefaultOpen?.();
    }
  }, [defaultOpen, setup.managed, setup.canManage, onConsumedDefaultOpen]);

  const handleReset = async () => {
    const ok = await dialog.confirm(
      '确认停用并移除页面保存的 Gate / Bitget / Binance 接针账户？移除后将自动切回免 API 观察模式；操作前必须已停止策略且两所无在途挂单或未平持仓，历史 cex-wick.sqlite 仍保留。',
      { title: '移除 CEX 接针账户', confirmLabel: '确认移除', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive()) return;
    await write.run(
      'setup-reset',
      async () => {
        await api(RESET_PATH, { body: { confirm: setup.confirmToken ?? 'clear' } });
        await onChanged();
      },
      () => '已移除页面接针账户并切回免 API 观察模式',
    );
  };

  return <section className="panel" ref={cardRef} data-cex-wick-account-card>
    <div className="section-head">
      <h2>账户与凭据管理</h2>
      <div className="cw-actions">
        {!setup.managed ? (
          <>
            <button
              type="button"
              className={setup.observeOnly && !editing ? 'button primary' : 'button secondary'}
              disabled={(!editing && !setup.canManage) || write.busy !== null}
              onClick={() => setEditing(prev => !prev)}
              data-setup-toggle-replace
            >
              {editing ? '收起表单' : setup.observeOnly ? '接入实盘账户' : '更换账户'}
            </button>
            {!setup.observeOnly ? (
              <button
                type="button"
                className="button danger"
                disabled={!setup.canManage || write.busy !== null}
                onClick={() => void handleReset()}
                data-setup-reset
              >
                移除账户
              </button>
            ) : null}
          </>
        ) : (
          <span className="small-note">config.json 托管</span>
        )}
      </div>
    </div>
    <div className="panel-body cw-stack">
      <dl className="cw-facts">
        <dt>运行模式</dt>
        <dd className="cw-mono">
          {setup.observeOnly
            ? '免 API 观察模式（Gate + Bitget 公开行情 · 未接入实盘密钥）'
            : setup.liveReady
              ? '实盘就绪（已接入交易所账户凭据）'
              : '实盘凭据异常或待初始化（暂不可启动实盘）'}
        </dd>
        <dt>Gate 接针腿</dt>
        <dd className="cw-mono">
          {setup.gate.configured
            ? `${setup.gate.accountName ?? 'gate-wick'}（${SOURCE_KIND_LABELS[setup.gate.source ?? 'dedicated']} · UID ${setup.gate.accountId ?? '—'}）`
            : setup.observeOnly
              ? '公开行情观察（免 API）'
              : '未启用'}
        </dd>
        <dt>Bitget 接针腿</dt>
        <dd className="cw-mono">
          {setup.bitget.configured
            ? `${setup.bitget.accountName ?? 'bitget-wick'}（${SOURCE_KIND_LABELS[setup.bitget.source ?? 'dedicated']} · UID ${setup.bitget.accountId ?? '—'}）`
            : setup.observeOnly
              ? '公开行情观察（免 API）'
              : '未启用'}
        </dd>
        <dt>Binance 对冲腿</dt>
        <dd className="cw-mono">
          {setup.binanceSource === 'oil'
            ? '复用 oil Binance'
            : setup.binanceSource === 'dedicated'
              ? '独立 Binance'
              : setup.observeOnly
                ? '公开行情观察（免 API，模拟 75ms/2bps 对冲）'
                : '未配置'}
          {setup.binanceAccountId ? ` · UID ${setup.binanceAccountId}` : ''}
          {setup.binanceAccountMode ? ` · ${setup.binanceAccountMode}` : ''}
        </dd>
        <dt>最近激活/更新</dt>
        <dd className="cw-mono">{fmtDateTime(setup.updatedAt)}</dd>
      </dl>

      {setup.error ? (
        <Callout tone="error">
          <strong>账户凭据异常</strong>：{setup.error}
        </Callout>
      ) : null}

      {!setup.canManage && setup.manageBlockedReasons.length > 0 ? (
        <Callout tone="warning">
          <strong>当前禁止{setup.observeOnly ? '接入' : '更换或移除'}账户</strong>：{setup.manageBlockedReasons.join('；')}
        </Callout>
      ) : null}

      {editing ? (
        <SetupForm
          setup={setup}
          submitLabel={setup.observeOnly ? '核验并接入实盘账户' : '验证并替换账户'}
          onCancel={() => setEditing(false)}
          onDone={() => {
            setEditing(false);
            void onChanged();
          }}
        />
      ) : null}
    </div>
  </section>;
}

// Aster 接针页的账户配置向导与「账户与凭据管理」卡片（docs/aster-wick.md、docs/frontend.md）。
// 私钥与 API 密钥只在提交时离开输入框：提交成功后立刻清零组件状态，页面与接口返回值中均不回显。
import { useEffect, useRef, useState } from 'react';
import { KeyRound, LoaderCircle, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import type { AsterWickSetupView } from '../../src/aster-wick/setup.ts';
import { api } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { Callout } from './StateViews.tsx';
import type { useWrite } from './varlighter/parts.tsx';
import {
  ASTER_WICK_BASE,
  asterWickSetupRequest,
  emptySetupForm,
  insecurePage,
  reconfigureConfirmText,
  removeCredentialsConfirmText,
  shortAddress,
  type AsterWickSetupForm,
} from './aster-wick-form.ts';

type Write = ReturnType<typeof useWrite>;
type Changed = () => Promise<void>;

const Spin = () => <LoaderCircle size={14} className="spin" aria-hidden="true" />;

function CredentialsFormFields({
  form,
  setForm,
  oilAvailable,
  oilBinanceAccountId,
  oilBinanceAccountMode,
  submitLabel,
  busy,
  submitDisabled,
  problem,
  onSubmit,
  onCancel,
}: {
  form: AsterWickSetupForm;
  setForm: React.Dispatch<React.SetStateAction<AsterWickSetupForm>>;
  oilAvailable: boolean;
  oilBinanceAccountId: string | null;
  oilBinanceAccountMode: string | null;
  submitLabel: string;
  busy: boolean;
  submitDisabled?: boolean;
  problem: string | null;
  onSubmit: () => void;
  onCancel?: () => void;
}) {
  const setField = <K extends keyof AsterWickSetupForm>(key: K, value: AsterWickSetupForm[K]) => {
    setForm(prev => ({ ...prev, [key]: value }));
  };

  return <div className="aw-form-sections">
    <fieldset className="aw-fieldset">
      <legend>1. Aster 接针专用账户（独立隔离）</legend>
      <div className="aw-grid aw-grid-2">
        <label className="aw-field">
          <span>账户展示名</span>
          <input
            className="aw-input"
            autoComplete="off"
            spellCheck={false}
            value={form.asterAccountName}
            onChange={e => setField('asterAccountName', e.target.value)}
            placeholder="例如：wick"
          />
          <small className="muted">仅用于页面展示（字母、数字、_ 或 -，默认 wick）。</small>
        </label>
        <label className="aw-field">
          <span>Aster 账户地址（user）</span>
          <input
            className="aw-input aw-mono"
            autoComplete="off"
            spellCheck={false}
            value={form.asterUser}
            onChange={e => setField('asterUser', e.target.value)}
            placeholder="0x…"
          />
          <small className="muted">填实际下单账户自己的地址：可以是独立钱包，也可以是主钱包名下新开的子账号（填子账号地址，不填主钱包地址）。不能是其他模块已在用的账户（含 secrets.json 里保留的已下线 ASTER 配对账户），且须为单向持仓模式（One-Way）。</small>
        </label>
        <label className="aw-field">
          <span>Aster API 钱包私钥（privateKey）</span>
          <input
            type="password"
            className="aw-input aw-mono"
            autoComplete="off"
            spellCheck={false}
            value={form.asterPrivateKey}
            onChange={e => setField('asterPrivateKey', e.target.value)}
            placeholder="64 位十六进制（可带 0x）"
          />
          <small className="muted">须为给这个账户单独授权的 API 钱包私钥（不能是账户钱包自身的私钥，也不得与其他模块或保留的已下线 ASTER 配对账户共用）。</small>
        </label>
        <label className="aw-field">
          <span>Aster API 钱包地址核对（signer，可选）</span>
          <input
            className="aw-input aw-mono"
            autoComplete="off"
            spellCheck={false}
            value={form.asterSigner}
            onChange={e => setField('asterSigner', e.target.value)}
            placeholder="留空自动由私钥推导；填写则校验一致"
          />
          <small className="muted">可选填写，用于防止私钥粘贴错误。</small>
        </label>
      </div>
    </fieldset>

    <fieldset className="aw-fieldset">
      <legend>2. Binance 对冲腿账户</legend>
      <div className="aw-setup-mode">
        <div className="vl-seg" role="group" aria-label="Binance 对冲腿来源">
          <button
            type="button"
            aria-pressed={form.binanceSource === 'oil'}
            disabled={!oilAvailable}
            onClick={() => setField('binanceSource', 'oil')}
          >
            复用现有执行账户（oil）
          </button>
          <button
            type="button"
            aria-pressed={form.binanceSource === 'dedicated'}
            onClick={() => setField('binanceSource', 'dedicated')}
          >
            使用独立 Binance 账户
          </button>
        </div>
        {form.binanceSource === 'oil' ? (
          <p className="vl-note">
            <ShieldCheck size={14} aria-hidden="true" /> 将复用本服务已配置的 oil Binance 账户（{oilBinanceAccountId ?? '—'} · {oilBinanceAccountMode ?? '—'}），自动开启 L205 四道隔离（屏蔽原油/海力士/金油与外部已有持仓和挂单，原生跨所双向互斥）。
          </p>
        ) : (
          <p className="vl-note">
            使用独立的 Binance U 本位合约账户进行同步对冲（不可与 oil 的 Binance 账户共用同一 UID 或 API Key）。
          </p>
        )}
        {!oilAvailable ? (
          <p className="vl-note">当前服务未启用包含 Binance 的执行账户（oil），请填写独立 Binance 账户。</p>
        ) : null}
      </div>

      {form.binanceSource === 'dedicated' ? (
        <div className="aw-grid aw-grid-2">
          <label className="aw-field">
            <span>Binance 账户 UID（accountId）</span>
            <input
              className="aw-input aw-mono"
              autoComplete="off"
              spellCheck={false}
              value={form.binanceAccountId}
              onChange={e => setField('binanceAccountId', e.target.value)}
              placeholder="例如：123456789"
            />
          </label>
          <label className="aw-field">
            <span>Binance 账户模式</span>
            <select
              className="aw-input"
              value={form.binanceAccountMode}
              onChange={e => setField('binanceAccountMode', e.target.value as 'standard' | 'portfolio-margin')}
            >
              <option value="portfolio-margin">统一账户（portfolio-margin）</option>
              <option value="standard">标准合约账户（standard）</option>
            </select>
          </label>
          <label className="aw-field">
            <span>Binance API Key</span>
            <input
              type="password"
              className="aw-input aw-mono"
              autoComplete="off"
              spellCheck={false}
              value={form.binanceApiKey}
              onChange={e => setField('binanceApiKey', e.target.value)}
              placeholder="输入独立账户 API Key"
            />
          </label>
          <label className="aw-field">
            <span>Binance API Secret</span>
            <input
              type="password"
              className="aw-input aw-mono"
              autoComplete="off"
              spellCheck={false}
              value={form.binanceApiSecret}
              onChange={e => setField('binanceApiSecret', e.target.value)}
              placeholder="输入独立账户 API Secret"
            />
          </label>
        </div>
      ) : null}
    </fieldset>

    {problem ? <Callout tone="error">{problem}</Callout> : null}

    <div className="vl-actions">
      <button type="button" className="button primary" disabled={busy || submitDisabled} onClick={onSubmit}>
        {busy ? <Spin /> : <KeyRound size={14} aria-hidden="true" />}
        {submitLabel}
      </button>
      {onCancel ? (
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>取消</button>
      ) : null}
    </div>
    <p className="vl-note">
      凭据以 600 权限保存在服务器数据目录的 <code>aster-wick-credentials.json</code>，不写入数据库，也不回显在页面或日志中。启用后默认处于「已停止（stopped）」状态，可先切「影子观测（shadow）」零资金验证后再确认启动实盘。
    </p>
  </div>;
}

/** 尚未配置或启动异常时展示的整页配置向导。 */
export function AsterWickSetupPanel({
  setup,
  write,
  onChanged,
}: {
  setup: AsterWickSetupView;
  write: Write;
  onChanged: Changed;
}) {
  const dialog = useDialogGuard();
  const [form, setForm] = useState<AsterWickSetupForm>(() => emptySetupForm(setup.oilBinanceAvailable));
  const [problem, setProblem] = useState<string | null>(null);
  const setupRef = useRef(setup);
  setupRef.current = setup;
  const writeBusyRef = useRef(write.busy);
  writeBusyRef.current = write.busy;

  useEffect(() => {
    if (!setup.oilBinanceAvailable && form.binanceSource === 'oil') {
      setForm(prev => ({ ...prev, binanceSource: 'dedicated' }));
    }
  }, [setup.oilBinanceAvailable, form.binanceSource]);

  const submitSetup = async () => {
    const current = setupRef.current;
    if (writeBusyRef.current !== null) return;
    const req = asterWickSetupRequest(form, { existingAsterUser: current.asterUser });
    if (!req.ok) {
      setProblem(req.message);
      return;
    }
    if (current.asterUser) {
      const ok = await dialog.confirm(
        reconfigureConfirmText(current, form.asterUser.trim(), form.binanceSource),
        { title: '替换 Aster 接针账户', confirmLabel: '确认替换', tone: 'danger' },
      );
      const latest = setupRef.current;
      if (!ok || !dialog.isAlive() || writeBusyRef.current !== null || latest.managed || latest.stage === 'starting' || latest.asterUser !== current.asterUser) return;
    }
    setProblem(null);
    void write.run(
      'setup',
      () => api(`${ASTER_WICK_BASE}/setup`, { body: req.body }),
      () => {
        setForm(emptySetupForm(setupRef.current.oilBinanceAvailable));
        void onChanged();
        return 'Aster 接针账户已保存，正在初始化核对，几秒后自动进入运行总览';
      },
    );
  };

  const resetStored = async () => {
    const current = setupRef.current;
    if (writeBusyRef.current !== null || current.managed) return;
    const isClear = !current.asterUser && current.storedFileOnDisk;
    const confirmToken = current.asterUser ?? (isClear ? 'clear' : null);
    if (!confirmToken) return;
    const ok = await dialog.confirm(
      isClear ? '确认清除服务器上已失效或冲突的 aster-wick-credentials.json 文件？清除后可重新录入。' : removeCredentialsConfirmText(current),
      { title: isClear ? '清除已失效凭据' : '移除账户凭据', confirmLabel: '确认移除', tone: 'danger' },
    );
    const latest = setupRef.current;
    if (!ok || !dialog.isAlive() || writeBusyRef.current !== null || latest.managed || latest.stage === 'starting' || latest.asterUser !== current.asterUser || latest.storedFileOnDisk !== current.storedFileOnDisk) return;
    void write.run(
      'reset',
      () => api(`${ASTER_WICK_BASE}/setup/reset`, { body: { confirm: confirmToken } }),
      () => {
        void onChanged();
        return '已移除 Aster 接针凭据文件';
      },
    );
  };

  if (setup.stage === 'starting') {
    return <section className="panel" aria-label="Aster 接针初始化中">
      <div className="panel-heading">
        <h2>正在初始化 Aster 接针</h2>
        <span className="muted">专用账户 {setup.asterUser ? shortAddress(setup.asterUser) : '—'}</span>
      </div>
      <div className="panel-body">
        <p className="vl-note">
          <Spin /> 正在核对本地账本、连接用户流并清理历史孤儿挂单，完成后将自动切换至运行总览（首次配置默认停止；服务重启将在核验通过后按原状态恢复）。
        </p>
      </div>
    </section>;
  }

  return <div className="aw-stack">
    {setup.error ? (
      <Callout tone={setup.stage === 'error' ? 'error' : 'warning'}>
        <strong>{setup.stage === 'error' ? '模块未能启动' : '已有凭据未生效'}</strong>：{setup.error}
      </Callout>
    ) : null}
    {insecurePage(window.location) ? (
      <Callout tone="warning">
        当前页面不是 https：提交的私钥与 API 密钥会以明文经过网络。请在服务器本机、内网或 Tailscale 中打开本页，或先给站点配置 https 再录入。
      </Callout>
    ) : null}

    {setup.stage === 'error' ? (
      <section className="panel" aria-label="异常账户信息">
        <div className="panel-heading">
          <h2>当前已保存的账户</h2>
          <span className="muted">{setup.managed ? '由服务器 config.json 托管' : '在本页录入'}</span>
        </div>
        <div className="panel-body">
          <dl className="aw-facts">
            <dt>Aster 专用账户</dt>
            <dd className="aw-mono">{setup.asterAccountName ?? '—'} · {setup.asterUser ?? '—'}</dd>
            <dt>API 签名钱包</dt>
            <dd className="aw-mono">{setup.asterSigner ?? '—'}</dd>
            <dt>Binance 对冲腿</dt>
            <dd>{setup.binanceSource === 'oil' ? `复用 oil Binance（${setup.binanceAccountId ?? '—'} · ${setup.binanceAccountMode ?? '—'}）` : `独立 Binance（${setup.binanceAccountId ?? '—'} · ${setup.binanceAccountMode ?? '—'}）`}</dd>
          </dl>
          {!setup.managed ? (
            <div className="vl-actions">
              <button type="button" className="button danger" disabled={write.busy !== null} onClick={() => void resetStored()}>
                <Trash2 size={14} aria-hidden="true" />移除账户凭据
              </button>
            </div>
          ) : (
            <p className="vl-note">当前由服务器 <code>config.json</code> 托管，请检查服务器配置或账户锁后重启服务。</p>
          )}
        </div>
      </section>
    ) : null}

    {!setup.managed ? (
      <section className="panel" aria-label="启用 Aster 接针">
        <div className="panel-heading">
          <h2>{setup.stage === 'error' ? '重新录入专用账户' : '录入专用账户并启用 Aster 接针'}</h2>
          <span className="muted">无需修改 config.json，保存后即时生效</span>
        </div>
        <div className="panel-body">
          <CredentialsFormFields
            form={form}
            setForm={setForm}
            oilAvailable={setup.oilBinanceAvailable}
            oilBinanceAccountId={setup.oilBinanceAccountId}
            oilBinanceAccountMode={setup.oilBinanceAccountMode}
            submitLabel={setup.asterUser ? '替换账户并重新初始化' : '校验并启用 Aster 接针'}
            busy={write.busy !== null}
            problem={problem}
            onSubmit={() => void submitSetup()}
          />
          {!setup.asterUser && setup.storedFileOnDisk ? (
            <div className="vl-actions">
              <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void resetStored()}>
                <Trash2 size={14} aria-hidden="true" />清除已失效凭据文件
              </button>
            </div>
          ) : null}
        </div>
      </section>
    ) : null}
  </div>;
}

/** 参数与风控页签底部的「账户与凭据管理」卡片。 */
export function AccountCredentialsCard({
  setup,
  write,
  onChanged,
}: {
  setup: AsterWickSetupView;
  write: Write;
  onChanged: Changed;
}) {
  const dialog = useDialogGuard();
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<AsterWickSetupForm>(() => emptySetupForm(setup.oilBinanceAvailable));
  const [problem, setProblem] = useState<string | null>(null);
  const setupRef = useRef(setup);
  setupRef.current = setup;
  const writeBusyRef = useRef(write.busy);
  writeBusyRef.current = write.busy;

  const openEditor = () => {
    setForm({
      ...emptySetupForm(setup.oilBinanceAvailable),
      asterAccountName: setup.asterAccountName ?? 'wick',
      binanceSource: setup.binanceSource === 'dedicated' || !setup.oilBinanceAvailable ? 'dedicated' : 'oil',
    });
    setProblem(null);
    setEditing(true);
  };

  const submitReplace = async () => {
    const current = setupRef.current;
    if (!current.canManage || !current.asterUser || writeBusyRef.current !== null) return;
    const req = asterWickSetupRequest(form, { existingAsterUser: current.asterUser });
    if (!req.ok) {
      setProblem(req.message);
      return;
    }
    const ok = await dialog.confirm(
      reconfigureConfirmText(current, form.asterUser.trim(), form.binanceSource),
      { title: '更换 Aster 接针账户', confirmLabel: '确认更换', tone: 'danger' },
    );
    const latest = setupRef.current;
    if (!ok || !dialog.isAlive() || !latest.canManage || latest.asterUser !== current.asterUser || writeBusyRef.current !== null) return;
    setProblem(null);
    void write.run(
      'setup',
      () => api(`${ASTER_WICK_BASE}/setup`, { body: req.body }),
      () => {
        setForm(emptySetupForm(setupRef.current.oilBinanceAvailable));
        setEditing(false);
        void onChanged();
        return 'Aster 接针账户已更换，正在重新初始化';
      },
    );
  };

  const removeCreds = async () => {
    const current = setupRef.current;
    if (!current.canManage || !current.asterUser || writeBusyRef.current !== null) return;
    const ok = await dialog.confirm(removeCredentialsConfirmText(current), {
      title: '移除 Aster 接针账户凭据',
      confirmLabel: '确认移除',
      tone: 'danger',
    });
    const latest = setupRef.current;
    if (!ok || !dialog.isAlive() || !latest.canManage || latest.asterUser !== current.asterUser || writeBusyRef.current !== null) return;
    void write.run(
      'reset',
      () => api(`${ASTER_WICK_BASE}/setup/reset`, { body: { confirm: latest.asterUser } }),
      () => {
        setEditing(false);
        void onChanged();
        return '账户凭据已移除，私钥文件已从服务器删除';
      },
    );
  };

  return <section className="panel" aria-label="账户与凭据管理" data-aw-credentials-card>
    <div className="panel-heading">
      <h2>账户与凭据管理</h2>
      <span className="muted">{setup.managed ? '由服务器 config.json 托管' : '在本页录入（600 权限）'}</span>
    </div>
    <div className="panel-body aw-stack">
      <dl className="aw-facts">
        <dt>Aster 专用账户</dt>
        <dd className="aw-mono">{setup.asterAccountName ?? '—'} · {setup.asterUser ?? '—'}</dd>
        <dt>API 签名钱包</dt>
        <dd className="aw-mono">{setup.asterSigner ?? '—'}</dd>
        <dt>Binance 对冲腿</dt>
        <dd>
          {setup.binanceSource === 'oil'
            ? `复用 oil Binance（${setup.binanceAccountId ?? '—'} · ${setup.binanceAccountMode ?? '—'}，已启用 L205 隔离）`
            : `独立 Binance（${setup.binanceAccountId ?? '—'} · ${setup.binanceAccountMode ?? '—'}）`}
        </dd>
      </dl>

      {setup.managed ? (
        <p className="vl-note">当前账户由服务器 <code>config.json</code> 与 <code>secrets.json</code> 托管，不能在页面修改或移除。</p>
      ) : (
        <>
          {setup.error ? <Callout tone="warning">{setup.error}</Callout> : null}
          {!setup.canManage && setup.manageBlockedReasons.length > 0 ? (
            <p className="vl-note" data-aw-manage-blocked>暂不能更换或移除账户：{setup.manageBlockedReasons.join('；')}。</p>
          ) : null}
          <div className="vl-actions">
            <button
              type="button"
              className="button secondary"
              disabled={!setup.canManage || write.busy !== null || editing}
              onClick={openEditor}
            >
              <RefreshCw size={14} aria-hidden="true" />更换账户凭据
            </button>
            <button
              type="button"
              className="button danger"
              disabled={!setup.canManage || write.busy !== null}
              onClick={() => void removeCreds()}
            >
              <Trash2 size={14} aria-hidden="true" />移除账户凭据
            </button>
          </div>
          {editing ? (
            <div className="aw-stack">
              {insecurePage(window.location) ? (
                <Callout tone="warning">当前页面不是 https：提交的私钥与 API 密钥会以明文经过网络。</Callout>
              ) : null}
              <CredentialsFormFields
                form={form}
                setForm={setForm}
                oilAvailable={setup.oilBinanceAvailable}
                oilBinanceAccountId={setup.oilBinanceAccountId}
                oilBinanceAccountMode={setup.oilBinanceAccountMode}
                submitLabel="保存并更换账户"
                busy={write.busy !== null}
                submitDisabled={!setup.canManage}
                problem={problem}
                onSubmit={() => void submitReplace()}
                onCancel={() => {
                  setForm(emptySetupForm(setup.oilBinanceAvailable));
                  setProblem(null);
                  setEditing(false);
                }}
              />
            </div>
          ) : null}
        </>
      )}
    </div>
  </section>;
}

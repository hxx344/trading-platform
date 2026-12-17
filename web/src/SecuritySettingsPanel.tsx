import './security-audit.css';
import { memo, useRef, useState } from 'react';
import { KeyRound, Lock, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  KeyRotationKind,
  KeyRotationView,
  SecurityStatusView,
  StepUpMethod,
  TotpSetupPayload,
} from '../../src/security/types.ts';
import { api } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { stamp } from './labels.ts';
import { Callout } from './StateViews.tsx';
import { useCoarseNow, useLiveResource } from './use-live-resource.ts';
import {
  clearCachedStepUp,
  getCachedStepUp,
  KEY_ROTATION_PATH,
  keyKindLabel,
  rotationStatus,
  SECURITY_STATUS_PATH,
  setCachedStepUp,
  stepUpMethodLabel,
  stepUpRemainingText,
  validateCycleDaysInput,
} from './security-audit-form.ts';

const REFRESH_MS = 15_000;
type Message = { tone: 'ok' | 'err'; text: string } | null;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export const SecuritySettingsPanel = memo(function SecuritySettingsPanel({ onExpired }: { onExpired: () => void }) {
  const dialog = useDialogGuard();
  const statusRes = useLiveResource<SecurityStatusView>(SECURITY_STATUS_PATH, { intervalMs: REFRESH_MS, onExpired });
  const rotationRes = useLiveResource<KeyRotationView>(KEY_ROTATION_PATH, { intervalMs: REFRESH_MS, onExpired });
  const now = useCoarseNow(5_000, statusRes.receivedAt);

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [message, setMessage] = useState<Message>(null);

  // TOTP enrollment state
  const [setup, setSetup] = useState<TotpSetupPayload | null>(null);
  const [confirmCode, setConfirmCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Step-up interactive verification state
  const [stepUpMode, setStepUpMode] = useState<'totp' | 'password'>('totp');
  const [stepUpInput, setStepUpInput] = useState('');
  const [localStepUp, setLocalStepUp] = useState(() => getCachedStepUp());

  // Key rotation defaults & manual add state
  const [apiDaysDraft, setApiDaysDraft] = useState<string | null>(null);
  const [walletDaysDraft, setWalletDaysDraft] = useState<string | null>(null);
  const [manualLabel, setManualLabel] = useState('');
  const [manualKind, setManualKind] = useState<KeyRotationKind>('api_key');
  const [manualCycle, setManualCycle] = useState('90');
  const [manualNote, setManualNote] = useState('');

  const sec = statusRes.data;
  const kr = rotationRes.data;
  if (!sec && statusRes.status === 'error') return null;

  const activeToken = localStepUp && now < localStepUp.expiresAt ? localStepUp : getCachedStepUp(now);
  const effectiveExpiresAt = activeToken?.expiresAt ?? sec?.stepUp.sessionStepUpExpiresAt ?? null;
  const effectiveMethod = activeToken?.method ?? sec?.stepUp.sessionStepUpMethod ?? null;
  const remainingText = stepUpRemainingText(effectiveExpiresAt, now);

  const runAction = async (work: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMessage(null);
    try {
      await work();
    } catch (error) {
      if (dialog.isAlive()) setMessage({ tone: 'err', text: errorText(error) });
    } finally {
      busyRef.current = false;
      if (dialog.isAlive()) {
        setBusy(false);
        void Promise.all([statusRes.refresh(), rotationRes.refresh()]);
      }
    }
  };

  const copyText = async (tag: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(tag);
    } catch {
      setMessage({ tone: 'err', text: '无法写入剪贴板，请手动选中复制' });
    }
  };

  const startTotpSetup = () => void runAction(async () => {
    const payload = await api<TotpSetupPayload>('/api/security/totp/setup', { body: {} });
    if (!dialog.isAlive()) return;
    setSetup(payload);
    setConfirmCode('');
    setRecoveryCodes(null);
    setMessage({ tone: 'ok', text: '已生成一次性 TOTP 密钥，请添加到验证器后输入 6 位验证码完成绑定。' });
  });

  const confirmTotpSetup = () => void runAction(async () => {
    const code = confirmCode.trim();
    if (!/^\d{6}$/.test(code.replace(/[\s-]+/g, ''))) {
      setMessage({ tone: 'err', text: '请输入 6 位数字动态验证码' });
      return;
    }
    const res = await api<{ enabled: true; recoveryCodes: string[] }>('/api/security/totp/confirm', { body: { code } });
    if (!dialog.isAlive()) return;
    setSetup(null);
    setConfirmCode('');
    setRecoveryCodes(res.recoveryCodes);
    setMessage({ tone: 'ok', text: '两步验证已开启。下方 8 个一次性恢复码仅展示这一次，请离线妥善保存。' });
  });

  const issueStepUp = () => void runAction(async () => {
    const useTotp = sec?.totp.enabled && stepUpMode === 'totp';
    const raw = stepUpInput.trim();
    if (!raw) {
      setMessage({ tone: 'err', text: useTotp ? '请输入 6 位 TOTP 验证码或一次性恢复码' : '请输入当前登录密码' });
      return;
    }
    const body = useTotp ? { code: raw } : { password: stepUpInput };
    const issued = await api<{ token: string; expiresAt: number; method: StepUpMethod }>('/api/security/step-up', { body });
    if (!dialog.isAlive()) return;
    setCachedStepUp(issued.token, issued.expiresAt, issued.method);
    setLocalStepUp({ token: issued.token, expiresAt: issued.expiresAt, method: issued.method });
    setStepUpInput('');
    setMessage({ tone: 'ok', text: `二次校验已通过（${stepUpMethodLabel(issued.method)}），5 分钟内可执行高危操作。` });
  });

  const disableTotp = () => void runAction(async () => {
    const token = getCachedStepUp()?.token;
    if (!token) {
      setMessage({ tone: 'err', text: '关闭 2FA 属于高危操作：请先在右侧「高危二次校验」输入 6 位 TOTP 验证码或恢复码完成验证。' });
      return;
    }
    if (!await dialog.confirm('确定关闭 TOTP 两步验证？关闭后将移除 totp.json，登录恢复为单密码模式。', {
      title: '关闭两步验证', confirmLabel: '确认关闭', tone: 'danger',
    })) return;
    if (!dialog.isAlive()) return;
    await api('/api/security/totp/disable', { body: {}, stepUpToken: token });
    if (!dialog.isAlive()) return;
    clearCachedStepUp();
    setLocalStepUp(null);
    setRecoveryCodes(null);
    setMessage({ tone: 'ok', text: '两步验证已关闭。' });
  });

  const regenerateRecovery = () => void runAction(async () => {
    const token = getCachedStepUp()?.token;
    if (!token) {
      setMessage({ tone: 'err', text: '重置恢复码属于高危操作：请先输入 6 位 TOTP 验证码或恢复码完成二次校验。' });
      return;
    }
    if (!await dialog.confirm('重新生成 8 个一次性恢复码后，旧恢复码将全部立即作废。确定继续？', {
      title: '重置恢复码', confirmLabel: '确认重置', tone: 'danger',
    })) return;
    if (!dialog.isAlive()) return;
    const res = await api<{ recoveryCodes: string[] }>('/api/security/totp/regenerate-recovery', { body: {}, stepUpToken: token });
    if (!dialog.isAlive()) return;
    setRecoveryCodes(res.recoveryCodes);
    setMessage({ tone: 'ok', text: '已重置 8 个恢复码，请立即离线保存。' });
  });

  const toggleRequireWithout2fa = (next: boolean) => void runAction(async () => {
    const token = getCachedStepUp()?.token;
    if (sec?.stepUp.active && !token) {
      setMessage({ tone: 'err', text: '修改已启用的二次校验策略须先在下方完成一次二次校验。' });
      return;
    }
    await api('/api/security/settings', {
      body: { requireStepUpWithout2fa: next },
      ...(token ? { stepUpToken: token } : {}),
    });
    if (!dialog.isAlive()) return;
    setMessage({ tone: 'ok', text: next ? '已开启未启用 2FA 时的登录密码二次校验。' : '已关闭未启用 2FA 时的密码二次校验。' });
  });

  const markRotated = (item: KeyRotationView['items'][number]) => void runAction(async () => {
    if (!await dialog.confirm(`确认「${item.label}」已在对应交易所/钱包完成轮换？将重置上次轮换时间为当前时刻。`, {
      title: '标记凭据已轮换', confirmLabel: '标记已轮换',
    })) return;
    if (!dialog.isAlive()) return;
    await api('/api/security/key-rotation/mark-rotated', { body: { id: item.id } });
    if (!dialog.isAlive()) return;
    setMessage({ tone: 'ok', text: `已将「${item.label}」标记为已轮换。` });
  });

  const saveDefaults = () => void runAction(async () => {
    const apiVal = validateCycleDaysInput(apiDaysDraft ?? String(kr?.summary.defaultApiKeyCycleDays ?? 90), 'API Key 默认周期');
    if ('error' in apiVal) { setMessage({ tone: 'err', text: apiVal.error }); return; }
    const walletVal = validateCycleDaysInput(walletDaysDraft ?? String(kr?.summary.defaultWalletCycleDays ?? 180), '热钱包默认周期');
    if ('error' in walletVal) { setMessage({ tone: 'err', text: walletVal.error }); return; }
    await api('/api/security/key-rotation/defaults', {
      body: { apiKeyCycleDays: apiVal.value, walletCycleDays: walletVal.value },
    });
    if (!dialog.isAlive()) return;
    setApiDaysDraft(null);
    setWalletDaysDraft(null);
    setMessage({ tone: 'ok', text: `已更新默认轮换周期：API Key ${apiVal.value} 天，热钱包 ${walletVal.value} 天。` });
  });

  const registerManual = () => void runAction(async () => {
    const label = manualLabel.trim();
    if (!label) { setMessage({ tone: 'err', text: '请输入脱敏名称（严禁填入私钥或密钥原文）' }); return; }
    const cycle = validateCycleDaysInput(manualCycle, '轮换周期');
    if ('error' in cycle) { setMessage({ tone: 'err', text: cycle.error }); return; }
    await api('/api/security/key-rotation/register', {
      body: {
        label,
        kind: manualKind,
        cycleDays: cycle.value,
        ...(manualNote.trim() ? { note: manualNote.trim() } : {}),
      },
    });
    if (!dialog.isAlive()) return;
    setManualLabel('');
    setManualNote('');
    setMessage({ tone: 'ok', text: `已添加轮换追踪条目「${label}」。` });
  });

  const removeManual = (id: string, label: string) => void runAction(async () => {
    if (!await dialog.confirm(`移除手工追踪条目「${label}」？`, { title: '移除追踪条目', confirmLabel: '确认移除', tone: 'danger' })) return;
    if (!dialog.isAlive()) return;
    await api('/api/security/key-rotation/remove', { body: { id } });
    if (!dialog.isAlive()) return;
    setMessage({ tone: 'ok', text: `已移除「${label}」。` });
  });

  return <section className="panel" aria-label="安全加固与密钥轮换" data-security-panel>
    <div className="section-head">
      <h2>安全加固与密钥轮换</h2>
      <span className="small-note">
        TOTP 2FA · 持久化防爆破 · 高危二次校验 · <a href="#/audit">查看操作审计流水</a>
      </span>
    </div>
    <div className="execution-live-state sec-stack">
      {!sec ? <p className="muted">正在读取安全加固状态…</p> : <>
        {sec.totp.loadError ? <Callout tone="error">totp.json 状态异常：{sec.totp.loadError}。请核对文件权限（0600）或移除损坏文件后重新绑定。</Callout> : null}
        {!sec.audit.chain.ok ? <Callout tone="error">操作审计哈希链校验异常（序号 #{sec.audit.chain.brokenAtSeq}：{sec.audit.chain.reason}），请立即前往「操作审计」核查。</Callout> : null}
        {message?.tone === 'err' ? <p className="message message-error" role="alert" data-security-message>{message.text}</p> : null}
        {message?.tone === 'ok' ? <Callout tone="success">{message.text}</Callout> : null}

        <div className="sec-subgrid">
          <div className="sec-card" data-totp-card>
            <div className="sec-card-head">
              <h3><ShieldCheck size={15} aria-hidden="true" />TOTP 两步验证（2FA）</h3>
              <span className={sec.totp.enabled ? 'sec-badge ok' : 'sec-badge'} data-totp-badge>
                {sec.totp.enabled ? '已开启' : '未开启'}
              </span>
            </div>
            <p className="muted">
              {sec.totp.enabled
                ? `启用时间：${stamp(sec.totp.enabledAt)} · 一次性恢复码剩余 ${sec.totp.recoveryRemaining}/${sec.totp.recoveryTotal} 枚。独立存放在 0600 权限的 totp.json，外部删除立即失效；access-url 应急链接始终保留。`
                : '未开启时保持既有单密码与 access-url 登录，不会锁死现有部署。开启后密码登录需额外输入 6 位动态码，且自动激活高危操作二次校验。'}
            </p>
            <div className="form-actions">
              {!sec.totp.enabled ? (
                <button type="button" className="button primary" data-totp-start disabled={busy} onClick={startTotpSetup}>
                  {setup ? '重新生成密钥' : '开启两步验证'}
                </button>
              ) : <>
                <button type="button" className="button secondary" data-totp-regen disabled={busy} onClick={regenerateRecovery}>重置恢复码</button>
                <button type="button" className="button danger" data-totp-disable disabled={busy} onClick={disableTotp}>关闭两步验证</button>
              </>}
            </div>

            {setup ? <div className="sec-setup-box" data-totp-setup>
              <strong>第 1 步：在验证器（Google Authenticator / 1Password / Bitwarden）录入密钥</strong>
              <div className="sec-secret-row">
                <code className="sec-secret-code" data-totp-secret>{setup.secretBase32}</code>
                <button type="button" className="button secondary" onClick={() => void copyText('secret', setup.secretBase32)}>
                  {copiedKey === 'secret' ? '已复制密钥' : '复制密钥'}
                </button>
              </div>
              <pre className="sec-uri-box" data-totp-uri>{setup.otpauthUri}</pre>
              <div className="form-actions">
                <button type="button" className="button secondary" onClick={() => void copyText('uri', setup.otpauthUri)}>
                  {copiedKey === 'uri' ? '已复制 URI' : '复制 otpauth URI'}
                </button>
              </div>
              <form className="sec-inline-form" onSubmit={event => { event.preventDefault(); confirmTotpSetup(); }}>
                <label htmlFor="sec-totp-confirm-code">
                  第 2 步：输入验证器显示的 6 位验证码
                  <input id="sec-totp-confirm-code" data-totp-confirm-input type="text" inputMode="numeric" maxLength={10} placeholder="123456" value={confirmCode} disabled={busy} onChange={event => setConfirmCode(event.target.value)} />
                </label>
                <button type="submit" className="button primary" data-totp-confirm-submit disabled={busy || !confirmCode.trim()}>验证并启用</button>
              </form>
            </div> : null}

            {recoveryCodes ? <div className="sec-recovery-box" data-recovery-codes>
              <strong>一次性恢复码（仅展示此一次，遗失验证器时可用）</strong>
              <div className="sec-recovery-grid">
                {recoveryCodes.map(code => <code key={code} className="sec-recovery-item">{code}</code>)}
              </div>
              <div className="form-actions">
                <button type="button" className="button secondary" onClick={() => void copyText('recovery', recoveryCodes.join('\n'))}>
                  {copiedKey === 'recovery' ? '已复制全部' : '复制全部恢复码'}
                </button>
                <button type="button" className="button secondary" onClick={() => setRecoveryCodes(null)}>我已保存，隐藏</button>
              </div>
            </div> : null}
          </div>

          <div className="sec-card" data-stepup-card>
            <div className="sec-card-head">
              <h3><Lock size={15} aria-hidden="true" />高危写操作二次校验（Step-Up）</h3>
              <span className={sec.stepUp.active ? 'sec-badge ok' : 'sec-badge'} data-stepup-badge>
                {sec.stepUp.active ? '已激活' : '待激活'}
              </span>
            </div>
            <p className="muted">
              {remainingText
                ? `本会话二次校验有效（方式：${stepUpMethodLabel(effectiveMethod)}，剩余 ${remainingText}）。`
                : '高危写接口缺令牌将返回 403 step_up_required；验证一次后 5 分钟内对当前会话有效，登出立即作废。'}
            </p>
            <label className="sec-toggle-row" htmlFor="sec-stepup-without-2fa">
              <input
                id="sec-stepup-without-2fa"
                data-stepup-toggle
                type="checkbox"
                checked={sec.stepUp.requireWithout2fa}
                disabled={busy || (!sec.stepUp.hasPassword && !sec.totp.enabled && !sec.stepUp.requireWithout2fa)}
                onChange={event => toggleRequireWithout2fa(event.target.checked)}
              />
              <span>
                未开启 2FA 时也要求登录密码二次校验
                {!sec.stepUp.hasPassword && !sec.totp.enabled ? '（需先设置登录密码）' : ''}
              </span>
            </label>

            {(sec.totp.enabled || sec.stepUp.hasPassword) ? <form className="sec-inline-form" onSubmit={event => { event.preventDefault(); issueStepUp(); }} data-stepup-form>
              {sec.totp.enabled && sec.stepUp.hasPassword ? <label htmlFor="sec-stepup-mode">
                校验方式
                <select id="sec-stepup-mode" value={stepUpMode} disabled={busy} onChange={event => { setStepUpMode(event.target.value as 'totp' | 'password'); setStepUpInput(''); }}>
                  <option value="totp">TOTP 动态码 / 恢复码</option>
                  <option value="password">当前登录密码</option>
                </select>
              </label> : null}
              <label htmlFor="sec-stepup-input">
                {sec.totp.enabled && stepUpMode === 'totp' ? '6 位动态码或恢复码' : '当前登录密码'}
                <input
                  id="sec-stepup-input"
                  data-stepup-input
                  type={sec.totp.enabled && stepUpMode === 'totp' ? 'text' : 'password'}
                  autoComplete={sec.totp.enabled && stepUpMode === 'totp' ? 'one-time-code' : 'current-password'}
                  placeholder={sec.totp.enabled && stepUpMode === 'totp' ? '6 位数字或 XXXX-XXXX' : '输入当前登录密码'}
                  value={stepUpInput}
                  disabled={busy}
                  onChange={event => setStepUpInput(event.target.value)}
                />
              </label>
              <button type="submit" className="button primary" data-stepup-submit disabled={busy || !stepUpInput.trim()}>签发 5 分钟令牌</button>
            </form> : null}

            <ul className="sec-cat-list" aria-label="受保护的高危操作类别">
              {sec.stepUp.highRiskCategories.map(cat => <li key={cat.id}>{cat.label}</li>)}
            </ul>
            <p className="muted">
              持久化防爆破：当前已记录 {sec.throttle.totalTracked} 个来源桶，锁定中 {sec.throttle.lockedBuckets} 个（重启服务保持锁定，access-url 登录可清除）。
            </p>
          </div>
        </div>

        <div className="sec-stack" data-key-rotation>
          <div className="sec-rotation-head">
            <h3><KeyRound size={15} aria-hidden="true" /> API Key 与热钱包轮换提醒</h3>
            <div className="sec-rotation-stats">
              <span className="sec-badge info">共追踪 {kr?.summary.total ?? sec.keyRotation.total} 项</span>
              {(kr?.summary.overdueCount ?? sec.keyRotation.overdueCount) > 0
                ? <span className="sec-badge err" data-rotation-overdue><ShieldAlert size={12} aria-hidden="true" />已超期 {kr?.summary.overdueCount ?? sec.keyRotation.overdueCount} 项</span>
                : <span className="sec-badge ok">无超期凭据</span>}
              {(kr?.summary.warnSoonCount ?? sec.keyRotation.warnSoonCount) > 0
                ? <span className="sec-badge warn">14 天内到期 {kr?.summary.warnSoonCount ?? sec.keyRotation.warnSoonCount} 项</span>
                : null}
              <button type="button" className="button secondary" disabled={busy} onClick={() => void rotationRes.refresh()}>
                <RefreshCw size={13} aria-hidden="true" />刷新
              </button>
            </div>
          </div>
          <p className="muted">仅记录脱敏名称、来源分类与创建/轮换时间戳，绝不存储任何 API 密钥或私钥原文。超期条目按轮换周期去重发送飞书提醒。</p>

          <form className="sec-defaults-bar" onSubmit={event => { event.preventDefault(); saveDefaults(); }}>
            <label htmlFor="sec-default-api-days">
              API Key 默认周期（天）
              <input id="sec-default-api-days" type="text" inputMode="numeric" value={apiDaysDraft ?? String(kr?.summary.defaultApiKeyCycleDays ?? 90)} disabled={busy} onChange={event => setApiDaysDraft(event.target.value)} />
            </label>
            <label htmlFor="sec-default-wallet-days">
              热钱包默认周期（天）
              <input id="sec-default-wallet-days" type="text" inputMode="numeric" value={walletDaysDraft ?? String(kr?.summary.defaultWalletCycleDays ?? 180)} disabled={busy} onChange={event => setWalletDaysDraft(event.target.value)} />
            </label>
            <button type="submit" className="button secondary" disabled={busy || (apiDaysDraft === null && walletDaysDraft === null)}>保存默认周期</button>
          </form>

          {kr && kr.items.length > 0 ? <div className="table-wrap">
            <table className="data" data-rotation-table>
              <thead>
                <tr>
                  <th>脱敏名称 · 来源</th>
                  <th>类型</th>
                  <th>状态</th>
                  <th>已使用 / 周期</th>
                  <th>上次轮换 · 下次到期</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {kr.items.map(item => {
                  const st = rotationStatus(item);
                  return <tr key={item.id} data-rotation-row={item.id}>
                    <td>
                      {item.label}
                      <br />
                      <span className="muted">{item.source}{item.note ? ` · ${item.note}` : ''}</span>
                    </td>
                    <td>{keyKindLabel(item.kind)}</td>
                    <td><span className={st.badgeClass}>{st.label}</span></td>
                    <td className="num">{item.ageDays} / {item.cycleDays} 天</td>
                    <td>{stamp(item.lastRotatedAt)}<br /><span className="muted">到期 {stamp(item.dueAt)}</span></td>
                    <td>
                      <div className="sec-rotation-actions">
                        <button type="button" className="button secondary" data-mark-rotated={item.id} disabled={busy} onClick={() => markRotated(item)}>标记已轮换</button>
                        {item.manual ? <button type="button" className="button danger" disabled={busy} onClick={() => removeManual(item.id, item.label)}>移除</button> : null}
                      </div>
                    </td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div> : <p className="muted">暂未发现已追踪的交易所 API Key 或热钱包元数据，可在下方手工登记。</p>}

          <details className="sec-manual-details">
            <summary>手工登记 API Key / 热钱包轮换追踪条目（仅脱敏名称）</summary>
            <form className="sec-manual-form" onSubmit={event => { event.preventDefault(); registerManual(); }} data-rotation-register-form>
              <label htmlFor="sec-manual-label">
                脱敏名称
                <input id="sec-manual-label" type="text" maxLength={64} placeholder="如：Binance 主账户子密钥（尾号 9a7b）" value={manualLabel} disabled={busy} onChange={event => setManualLabel(event.target.value)} />
              </label>
              <label htmlFor="sec-manual-kind">
                类型
                <select id="sec-manual-kind" value={manualKind} disabled={busy} onChange={event => {
                  const k = event.target.value as KeyRotationKind;
                  setManualKind(k);
                  setManualCycle(k === 'hot_wallet' ? String(kr?.summary.defaultWalletCycleDays ?? 180) : String(kr?.summary.defaultApiKeyCycleDays ?? 90));
                }}>
                  <option value="api_key">交易所 API Key</option>
                  <option value="hot_wallet">链上热钱包</option>
                </select>
              </label>
              <label htmlFor="sec-manual-cycle">
                轮换周期（天）
                <input id="sec-manual-cycle" type="text" inputMode="numeric" value={manualCycle} disabled={busy} onChange={event => setManualCycle(event.target.value)} />
              </label>
              <label htmlFor="sec-manual-note">
                备注（可选）
                <input id="sec-manual-note" type="text" maxLength={120} placeholder="如：仅现货只读" value={manualNote} disabled={busy} onChange={event => setManualNote(event.target.value)} />
              </label>
              <div>
                <button type="submit" className="button primary" disabled={busy || !manualLabel.trim()}>添加追踪</button>
              </div>
            </form>
          </details>
        </div>
      </>}
    </div>
  </section>;
});

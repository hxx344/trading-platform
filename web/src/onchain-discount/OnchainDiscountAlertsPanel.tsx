// 链上折价与「砸盘 vs 超发」飞书告警设置面板。
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ALERTABLE_VERDICTS,
  CHAIN_CONFIGS,
  VERDICT_LABELS,
} from '../../../src/onchain-discount/contracts.ts';
import type {
  AttributionVerdict,
  OnchainDiscountAlertsView,
} from '../../../src/onchain-discount/types.ts';
import { api } from '../api.ts';
import { clock } from '../labels.ts';
import { readFailure, type ResourceSnapshot } from '../live-resource.ts';
import { Callout, StatePanel } from '../StateViews.tsx';
import {
  alertFormFromConfig,
  buildAlertConfigPayload,
  formatDiscountPct,
  formatSignedPct,
  verdictToneClass,
  type AlertFormState,
} from './onchain-discount-form.ts';

export function OnchainDiscountAlertsPanel({
  read,
  onSaved,
  onTested,
  onClose,
}: {
  read: ResourceSnapshot<OnchainDiscountAlertsView>;
  onSaved: (next: OnchainDiscountAlertsView) => void;
  onTested?: () => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<AlertFormState | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const busyRef = useRef(false);
  const editSeqRef = useRef(0);

  useEffect(() => {
    if (read.data && !dirty) {
      setForm(alertFormFromConfig(read.data.config));
    }
  }, [read.data, dirty]);

  const failure = readFailure(read);
  if (failure) {
    return <section className="panel"><div className="panel-body">
      <StatePanel kind="error" title="读取告警设置失败" detail={failure} />
    </div></section>;
  }
  if (!read.data || !form) {
    return <section className="panel"><div className="panel-body">
      <StatePanel kind="loading" title="正在读取飞书告警设置…" />
    </div></section>;
  }

  const data = read.data;

  function patchForm(patch: Partial<AlertFormState>) {
    editSeqRef.current++;
    setDirty(true);
    setFeedback(null);
    setForm(prev => (prev ? { ...prev, ...patch } : prev));
  }

  function toggleVerdict(v: Exclude<AttributionVerdict, 'normal'>) {
    editSeqRef.current++;
    setDirty(true);
    setFeedback(null);
    setForm(prev => {
      if (!prev) return prev;
      const exists = prev.alertVerdicts.includes(v);
      return {
        ...prev,
        alertVerdicts: exists
          ? prev.alertVerdicts.filter(item => item !== v)
          : [...prev.alertVerdicts, v],
      };
    });
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (!form || busyRef.current) return;
    const built = buildAlertConfigPayload(form);
    if (!built.ok) {
      setFeedback({ tone: 'error', text: built.error });
      return;
    }
    const savedSeq = editSeqRef.current;
    busyRef.current = true;
    setSaving(true);
    setFeedback(null);
    try {
      const updated = await api<OnchainDiscountAlertsView>('/api/onchain-discount/alerts/config', {
        body: built.payload,
      });
      // L089：立即 commit 权威响应作废旧在途 GET；若保存期间用户继续修改表单则保留当前新草稿
      onSaved(updated);
      if (editSeqRef.current === savedSeq) {
        setForm(alertFormFromConfig(updated.config));
        setDirty(false);
      }
      setFeedback({ tone: 'info', text: '告警配置已保存' });
    } catch (error) {
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : '保存失败' });
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  }

  async function handleTest() {
    if (busyRef.current) return;
    busyRef.current = true;
    setTesting(true);
    setFeedback(null);
    try {
      const res = await api<{ ok: true; robot: string; sentAt: number }>('/api/onchain-discount/alerts/test', { body: {} });
      setFeedback({ tone: 'info', text: `已通过「${res.robot}」发送测试卡片` });
      onTested?.();
    } catch (error) {
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : '发送测试失败' });
    } finally {
      busyRef.current = false;
      setTesting(false);
    }
  }

  return <section className="panel" aria-label="链上折价飞书告警设置">
    <div className="section-head">
      <div>
        <h2>飞书告警设置</h2>
        <p>
          通道：{data.robotName ?? '未配置飞书机器人'} · 活跃告警 {data.activeCount} 条 · 归因升级（如砸盘升级为超发/增发砸盘）自动突破冷却立即提醒。
        </p>
      </div>
      <button type="button" className="button secondary" onClick={onClose}>收起</button>
    </div>

    <form className="panel-body" onSubmit={handleSave}>
      {!data.storageAvailable ? (
        <Callout tone="error">{data.storageError ?? '存储不可用，暂无法保存告警设置'}</Callout>
      ) : null}

      <div className="od-form-grid">
        <label className="od-check-inline">
          <input type="checkbox" checked={form.enabled} onChange={e => patchForm({ enabled: e.target.checked })} />
          <span>启用链上折价与超发飞书告警</span>
        </label>
        <label className="od-filter-field">
          <span>折价触发阈值（%）</span>
          <input data-slot="input" type="text" inputMode="decimal" value={form.minDiscountPct}
            onChange={e => patchForm({ minDiscountPct: e.target.value })} />
        </label>
        <label className="od-filter-field">
          <span>折价恢复阈值（%，须小于触发值）</span>
          <input data-slot="input" type="text" inputMode="decimal" value={form.recoverDiscountPct}
            onChange={e => patchForm({ recoverDiscountPct: e.target.value })} />
        </label>
        <label className="od-filter-field">
          <span>最低 DEX 流动性（USD）</span>
          <input data-slot="input" type="text" inputMode="decimal" value={form.minLiquidityUsd}
            onChange={e => patchForm({ minLiquidityUsd: e.target.value })} />
        </label>
        <label className="od-filter-field">
          <span>异常超发 1h 增幅阈值（%）</span>
          <input data-slot="input" type="text" inputMode="decimal" value={form.overmintSupplyJumpPct}
            onChange={e => patchForm({ overmintSupplyJumpPct: e.target.value })} />
        </label>
        <label className="od-filter-field">
          <span>重复提醒冷却（分钟）</span>
          <input data-slot="input" type="text" inputMode="numeric" value={form.cooldownMinutes}
            onChange={e => patchForm({ cooldownMinutes: e.target.value })} />
        </label>
      </div>

      <div>
        <div className="od-kpi-label">触发推送的归因类别</div>
        <div className="od-verdict-checks">
          {ALERTABLE_VERDICTS.map(v => (
            <label key={v} className="od-check-inline">
              <input
                type="checkbox"
                checked={form.alertVerdicts.includes(v)}
                onChange={() => toggleVerdict(v)}
              />
              <span>{VERDICT_LABELS[v]}</span>
            </label>
          ))}
        </div>
      </div>

      <div className="od-verdict-checks">
        <label className="od-check-inline">
          <input type="checkbox" checked={form.includeStablecoins} onChange={e => patchForm({ includeStablecoins: e.target.checked })} />
          <span>将稳定币脱锚/超发纳入告警</span>
        </label>
        <label className="od-check-inline">
          <input type="checkbox" checked={form.notifyRecovery} onChange={e => patchForm({ notifyRecovery: e.target.checked })} />
          <span>连续新鲜恢复后发送绿色恢复卡片</span>
        </label>
      </div>

      {feedback ? <Callout tone={feedback.tone === 'error' ? 'error' : 'info'}>{feedback.text}</Callout> : null}

      <div className="toolbar">
        <button type="submit" className="button primary" disabled={saving || !data.storageAvailable}>
          {saving ? '保存中…' : '保存告警设置'}
        </button>
        <button type="button" className="button secondary" disabled={testing || !data.robotName} onClick={handleTest}>
          {testing ? '发送中…' : '发送测试卡片'}
        </button>
      </div>

      {data.history.length > 0 ? (
        <div>
          <h3>近期告警记录（最近 {data.history.length} 条）</h3>
          <div className="table-wrap">
            <table className="data od-subtable">
              <thead>
                <tr><th>时间</th><th>标的</th><th>类型</th><th>归因</th><th>折价 / 1h 供给</th><th>状态</th></tr>
              </thead>
              <tbody>
                {data.history.slice(0, 12).map(row => (
                  <tr key={row.id}>
                    <td>{clock(row.sentAt)}</td>
                    <td>{row.tokenSymbol} ({CHAIN_CONFIGS[row.chainId].short})</td>
                    <td>{row.kind}</td>
                    <td><span className={`od-badge ${verdictToneClass(row.verdict)}`}>{VERDICT_LABELS[row.verdict]}</span></td>
                    <td className="od-num">{formatDiscountPct(row.discountPct)} / {formatSignedPct(row.supplyDelta1hPct)}</td>
                    <td>{row.accepted ? '已入队' : '仅记录'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </form>
  </section>;
}

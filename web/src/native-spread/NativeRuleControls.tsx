import { useRef, useState } from 'react';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { tradeRequests, tradeAcceptanceText } from '../shared/trade-request-client.ts';
import {
  canPauseOpening, canPauseRule, editChanges, editFields, previewMessage, ruleLabel, ruleRef,
  type RuleControlView, type RulePreview,
} from './rule-control-form.ts';

interface ControlProps {
  stale: boolean;
  refresh(): unknown;
  sessionExpired(): void;
  notify(text: string): void;
}

function useAction({ stale, refresh, notify, sessionExpired }: ControlProps) {
  const dialog = useDialogGuard();
  const locked = useRef(false), disabled = useRef(stale);
  disabled.current = stale;
  const [busy, setBusy] = useState(false);
  const origin = location.hash;
  const here = () => dialog.isAlive() && location.hash === origin;
  const available = () => here() && !disabled.current;
  const run = async (task: () => Promise<void>) => {
    if (locked.current || !available()) return;
    locked.current = true;
    setBusy(true);
    notify('');
    try { await task(); }
    catch (error) {
      if (!here()) return;
      if (error instanceof ApiError && error.status === 401) sessionExpired();
      else notify(error instanceof Error ? error.message : '规则操作未收到应答，请核对原请求');
    } finally {
      locked.current = false;
      if (here()) {
        setBusy(false);
        void refresh();
      }
    }
  };
  return { busy, run, dialog, available };
}

export function PauseRules({ rules, batch, ...props }: ControlProps & { rules: RuleControlView[]; batch?: boolean }) {
  const { busy, run, dialog, available } = useAction(props);
  const candidates = rules.filter(batch ? canPauseOpening : canPauseRule);
  if (!candidates.length) return null;
  const label = batch ? '暂停全部开仓' : '暂停规则';
  const pause = async () => {
    const details = candidates.map(ruleLabel).join('\n');
    const effect = batch ? '仅暂停以上规则的新开仓。已有平仓条件继续生效。' : '暂停这条规则后续的开仓和平仓触发，持仓仍归原规则管理。';
    if (!await dialog.confirm([details, effect, '暂停范围内的首腿不再新发或追挂，撤销余单并核对原单，继续对冲已成交量和执行 ADL 减仓。'].join('\n'),
      { title: label, confirmLabel: '确认暂停', tone: 'danger' }) || !available()) return;
    const result = await tradeRequests.submit({
      domain: 'execution', label, operation: 'native-pause', slot: 'native-pause:' + (batch ? 'opening' : candidates[0]!.id),
    }, async requestId => {
      const reply = await writeTradeRequest<{ requestId: string; ids: string[] }>('/api/native-spread/pause',
        { requestId, mode: batch ? 'open' : 'all', rules: candidates.map(ruleRef) }, { canReplay: available });
      if (reply.requestId !== requestId || reply.ids?.length !== candidates.length ||
        candidates.some((r, i) => reply.ids[i] !== r.id)) throw new Error('暂停应答与原规则不一致');
      return reply;
    }, { beforeNewRequest() { if (!available()) throw new Error('规则状态已变化，请刷新后重新核对'); } });
    if (available() && result.state === 'recovered') props.notify(tradeAcceptanceText(result.acceptance) + '请核对当前规则。');
  };
  return <button className="button secondary" type="button" disabled={busy || props.stale}
    onClick={() => void run(pause)}>{label}{batch && `（${candidates.length}）`}</button>;
}

export function RuleMaintenance({ rule, base, ...props }: ControlProps & { rule: RuleControlView; base: string }) {
  const { busy, run, dialog, available } = useAction(props);
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  if (!rule.paused || rule.stopping || rule.phase === 'review' || rule.phase === 'ended') return null;
  if (!rule.positionVerified || rule.phase === 'working') return <p>待原任务核清后方可编辑或继续。</p>;
  const submit = async (action: RulePreview['action']) => {
    const edit = action === 'edit';
    const preview = await api<RulePreview>('/api/native-spread/rule-preview', {
      body: { ...ruleRef(rule), action, ...(edit && { changes: editChanges(rule.ticket, draft!) }) },
      canReplay: available,
    });
    if (!available()) return;
    const message = previewMessage(rule, action, preview, base);
    const label = edit ? '修改规则参数' : '继续规则';
    if (!await dialog.confirm(message, { title: label, confirmLabel: edit ? '确认保存' : '确认继续', tone: 'danger' }) || !available()) return;
    const result = await tradeRequests.submit({
      domain: 'execution', label, operation: 'native-rule-control', slot: 'native-rule-control:' + rule.id,
    }, async requestId => {
      const reply = await writeTradeRequest<{ previewId: string; accepted: boolean }>('/api/native-spread/rule-control',
        { requestId, previewId: preview.previewId, confirmLive: true }, { canReplay: available });
      if (!reply.accepted || reply.previewId !== preview.previewId) throw new Error('应答未确认原维护预览');
      return reply;
    }, { beforeNewRequest() { if (!available()) throw new Error('规则状态已变化，请刷新后重新预览'); } });
    if (!dialog.isAlive()) return;
    if (result.state === 'recovered') props.notify(tradeAcceptanceText(result.acceptance) + '请核对当前规则。');
    setDraft(null);
  };
  const fields = editFields(rule.ticket);
  const disabled = props.stale || busy;
  if (!draft) return <div className="execution-actions">
    {rule.paused === 'all' && <button type="button" className="button secondary" disabled={disabled}
      onClick={() => setDraft(Object.fromEntries(fields.map(field => [field.key, field.value])))}>编辑参数</button>}
    <button type="button" className="button primary" disabled={disabled} onClick={() => void run(() => submit('resume'))}>继续规则</button>
  </div>;
  return <form className="ns-form-grid" aria-label="编辑规则参数" onSubmit={event => {
    event.preventDefault();
    void run(() => submit('edit'));
  }}>
    <p className="ns-span-all">数量按每腿 {base} 计。只修改后续委托，实仓和已完成进度保持不变。</p>
    {fields.map(({ key, label }) => <label key={key} className="execution-choice">{label}
      <input required inputMode="decimal" value={draft[key]} disabled={disabled}
        onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
    </label>)}
    <div className="ns-span-all execution-actions">
      <button className="button primary" type="submit" disabled={disabled}>预览修改</button>
      <button className="button secondary" type="button" disabled={busy} onClick={() => setDraft(null)}>取消编辑</button>
    </div>
  </form>;
}

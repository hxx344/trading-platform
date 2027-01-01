import { useEffect, useRef, useState } from 'react';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { tradeRequests, tradeAcceptanceText } from '../shared/trade-request-client.ts';
import {
  canPauseOpening, canPauseRule, canReplayPauseTargets, canReplayRuleMaintenance,
  editChanges, editFields, previewMessage, ruleLabel, ruleRef,
  type RuleControlView, type RulePreview,
} from './rule-control-form.ts';

interface ControlProps {
  stale: boolean;
  writeDisabledReason?: string;
  captureNative?: () => () => boolean;
  onBusyChange?: (delta: 1 | -1) => void;
  refresh(): unknown;
  sessionExpired(): void;
  notify(text: string): void;
}

function useAction({ stale, writeDisabledReason, captureNative, onBusyChange, refresh, notify, sessionExpired }: ControlProps) {
  const dialog = useDialogGuard();
  const blocked = stale || Boolean(writeDisabledReason);
  const locked = useRef(false), disabled = useRef(blocked), busyCb = useRef(onBusyChange);
  disabled.current = blocked;
  busyCb.current = onBusyChange;
  const [busy, setBusy] = useState(false);
  const origin = location.hash;
  const here = () => dialog.isAlive() && location.hash === origin;
  useEffect(() => () => {
    if (locked.current) {
      locked.current = false;
      busyCb.current?.(-1);
    }
  }, []);
  const run = async (task: (available: () => boolean) => Promise<void>) => {
    const nativeHere = captureNative?.();
    const available = () => here() && (!nativeHere || nativeHere()) && !disabled.current;
    if (locked.current || !available()) return;
    locked.current = true;
    busyCb.current?.(1);
    setBusy(true);
    notify('');
    try { await task(available); }
    catch (error) {
      if (!here()) return;
      if (error instanceof ApiError && error.status === 401) sessionExpired();
      else notify(error instanceof Error ? error.message : '规则操作未收到应答，请核对原请求');
    } finally {
      if (locked.current) {
        locked.current = false;
        busyCb.current?.(-1);
      }
      if (here()) {
        setBusy(false);
        void refresh();
      }
    }
  };
  return { busy, run, dialog, blocked };
}

export function PauseRules({ rules, batch, ...props }: ControlProps & { rules: RuleControlView[]; batch?: boolean }) {
  const { busy, run, dialog, blocked } = useAction(props);
  const latestRules = useRef(rules);
  latestRules.current = rules;
  const candidates = rules.filter(batch ? canPauseOpening : canPauseRule);
  if (!candidates.length) return null;
  const label = batch ? '暂停全部开仓' : '暂停规则';
  const pause = async (available: () => boolean) => {
    const targetRefs = candidates.map(ruleRef);
    const stillValid = () => available() && canReplayPauseTargets(latestRules.current, targetRefs, batch);
    const details = candidates.map(ruleLabel).join('\n');
    const effect = batch ? '仅暂停以上规则的新开仓。已有平仓条件继续生效。' : '暂停这条规则后续的开仓和平仓触发，持仓仍归原规则管理。';
    if (!await dialog.confirm([details, effect, '暂停范围内的首腿不再新发或追挂，撤销余单并核对原单，继续对冲已成交量和执行 ADL 减仓。'].join('\n'),
      { title: label, confirmLabel: '确认暂停', tone: 'danger' }) || !stillValid()) return;
    const result = await tradeRequests.submit({
      domain: 'execution', label, operation: 'native-pause', slot: 'native-pause:' + (batch ? 'opening' : candidates[0]!.id),
    }, async requestId => {
      const reply = await writeTradeRequest<{ requestId: string; ids: string[] }>('/api/native-spread/pause',
        { requestId, mode: batch ? 'open' : 'all', rules: targetRefs }, { canReplay: stillValid });
      if (reply.requestId !== requestId || reply.ids?.length !== targetRefs.length ||
        targetRefs.some((r, i) => reply.ids[i] !== r.id)) throw new Error('暂停应答与原规则不一致');
      return reply;
    }, { beforeNewRequest() { if (!stillValid()) throw new Error('规则状态已变化，请刷新后重新核对'); } });
    if (available() && result.state === 'recovered') props.notify(tradeAcceptanceText(result.acceptance) + '请核对当前规则。');
  };
  return <button className="button secondary" type="button" disabled={busy || blocked} title={props.writeDisabledReason}
    onClick={() => void run(pause)}>{label}{batch && `（${candidates.length}）`}</button>;
}

export function RuleMaintenance({ rule, base, ...props }: ControlProps & { rule: RuleControlView; base: string }) {
  const { busy, run, dialog, blocked } = useAction(props);
  const latestRule = useRef(rule);
  latestRule.current = rule;
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  if (!rule.paused || rule.stopping || rule.phase === 'review' || rule.phase === 'ended') return null;
  if (!rule.positionVerified || rule.phase === 'working') return <p>待原任务核清后方可编辑或继续。</p>;
  const submit = async (action: RulePreview['action'], available: () => boolean) => {
    const edit = action === 'edit';
    const baseExpected = { id: rule.id, revision: rule.revision, held: rule.held, completed: rule.completed };
    const canMaintain = (expected: { id: string; revision?: number; held: string; completed: number } = baseExpected) =>
      available() && canReplayRuleMaintenance(latestRule.current, action, expected);
    const preview = await api<RulePreview>('/api/native-spread/rule-preview', {
      body: { ...ruleRef(rule), action, ...(edit && { changes: editChanges(rule.ticket, draft!) }) },
      canReplay: () => canMaintain(),
    });
    if (!canMaintain(preview)) return;
    const message = previewMessage(rule, action, preview, base);
    const label = edit ? '修改规则参数' : '继续规则';
    if (!await dialog.confirm(message, { title: label, confirmLabel: edit ? '确认保存' : '确认继续', tone: 'danger' }) || !canMaintain(preview)) return;
    const result = await tradeRequests.submit({
      domain: 'execution', label, operation: 'native-rule-control', slot: 'native-rule-control:' + rule.id,
    }, async requestId => {
      const reply = await writeTradeRequest<{ previewId: string; accepted: boolean }>('/api/native-spread/rule-control',
        { requestId, previewId: preview.previewId, confirmLive: true }, { canReplay: () => canMaintain(preview) });
      if (!reply.accepted || reply.previewId !== preview.previewId) throw new Error('应答未确认原维护预览');
      return reply;
    }, { beforeNewRequest() { if (!canMaintain(preview)) throw new Error('规则状态已变化，请刷新后重新预览'); } });
    if (!dialog.isAlive()) return;
    if (result.state === 'recovered') props.notify(tradeAcceptanceText(result.acceptance) + '请核对当前规则。');
    setDraft(null);
  };
  const fields = editFields(rule.ticket);
  const disabled = blocked || busy;
  if (!draft) return <div className="execution-actions">
    {rule.paused === 'all' && <button type="button" className="button secondary" disabled={disabled} title={props.writeDisabledReason}
      onClick={() => setDraft(Object.fromEntries(fields.map(field => [field.key, field.value])))}>编辑参数</button>}
    <button type="button" className="button primary" disabled={disabled} title={props.writeDisabledReason}
      onClick={() => void run(available => submit('resume', available))}>继续规则</button>
  </div>;
  return <form className="ns-form-grid" aria-label="编辑规则参数" onSubmit={event => {
    event.preventDefault();
    void run(available => submit('edit', available));
  }}>
    <p className="ns-span-all">数量按每腿 {base} 计。只修改后续委托，实仓和已完成进度保持不变。</p>
    {fields.map(({ key, label }) => <label key={key} className="execution-choice">{label}
      <input required inputMode="decimal" value={draft[key]} disabled={disabled}
        onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
    </label>)}
    <div className="ns-span-all execution-actions">
      <button className="button primary" type="submit" disabled={disabled} title={props.writeDisabledReason}>预览修改</button>
      <button className="button secondary" type="button" disabled={busy} onClick={() => setDraft(null)}>取消编辑</button>
    </div>
  </form>;
}

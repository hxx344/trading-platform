import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError, exactKeys, integer, isExecutionRequestId, oneOf, parseConfirm, reject, text, UUID } from '../contracts.ts';
import { cmp, isMultiple, mul, sub } from '../decimal.ts';
import { applyStopCommand, commandDigest } from '../legs/command-receipts.ts';
import { parseNativeTicket } from '../native-contracts.ts';
import type { NativeRuleHooks } from './execution.ts';
import { closeCandidates, initialLadderQuantity, ladderTargets } from './ladder.ts';
import type { Rule, RuleTicket } from './records.ts';
import { timedQuantity } from './timed.ts';

type Revision = { id: string; revision: number };
type Preview = Revision & { previewId: string; expiresAt: number; action: 'resume' | 'edit'; ticket: RuleTicket; held: string; completed: number };
const target = (row: Record<string, unknown>): Revision => ({
  id: text(row.id, '规则编号', UUID), revision: integer(row.revision, 0, Number.MAX_SAFE_INTEGER - 1, '规则版本'),
});
const changed = (): never => reject('native_revision', '规则版本、任务或暂停状态已变化，请刷新后重试', 409);

// Build on the stored plan. Never accept a replacement ticket, instrument,
// funding source, frozen sizing basis, account, cycle count or opening mode.
function editedTicket(rule: Rule, input: unknown): RuleTicket {
  const ticket = rule.ticket, spec = ticket.automation;
  if (spec.timed) {
    const row = exactKeys(input, ['slippageBps', 'spreadPercent', 'maxQuantity', 'intervalSec',
      ...(ticket.action === 'open' ? ['maxLegUsdt'] : [])]);
    const { slippageBps, ...fields } = row;
    const parsed = parseNativeTicket({ ...ticket, slippageBps, quantity: '0', automation: { timed: { ...spec.timed, ...fields } } });
    const timed = parsed.automation!.timed!;
    const remaining = ticket.action === 'open' ? sub(timed.totalQuantity, rule.held) : rule.held;
    const quantity = timedQuantity(timed, rule.timedGrid!, remaining);
    return { ...parsed, quantity, automation: parsed.automation! };
  }
  if (spec.ladder) {
    const { slippageBps, levels, maxOrderUsdt } = exactKeys(input, ['slippageBps', 'levels', 'maxOrderUsdt']);
    if (!Array.isArray(levels) || levels.length !== spec.ladder.levels.length) return reject('native_ladder', '不允许增删原梯度档位');
    const first = exactKeys(levels[0], ['openPercent', 'closePercent', 'targetUsdt']);
    const last = exactKeys(levels.at(-1), ['openPercent', 'closePercent', 'targetUsdt']);
    const parsed = parseNativeTicket({ ...ticket, slippageBps, automation: { ...spec, openPercent: first.openPercent,
      closePercent: first.closePercent, maxLegUsdt: last.targetUsdt, ladder: { ...spec.ladder, levels, maxOrderUsdt } } });
    const ladder = parsed.automation!.ladder!;
    if (cmp(ladderTargets(ladder).at(-1)!, rule.held) < 0) reject('native_position', '梯度上限不能低于规则已有持仓', 409);
    closeCandidates(ladder, rule.held);
    // The original sizing price remains a hard ceiling. Execution sizes again
    // using fresh books and the actual submitted quantity before each order.
    const price = ladder.sizing!.price;
    const quantity = initialLadderQuantity(ladder, [{ bid: price, ask: price }, { bid: price, ask: price }]);
    return { ...parsed, quantity, automation: parsed.automation! };
  }
  const { quantity, slippageBps, ...fields } = exactKeys(input, ['quantity', 'slippageBps', 'openPercent', 'closePercent',
    'maxLegUsdt', ...(spec.funding ? ['funding'] : [])]);
  if (spec.funding) {
    const funding = exactKeys(fields.funding, ['openAnnPct', 'closeAnnPct', 'exitSpreadCapPercent'],
      ['negativeExitPeriods', 'maxPaybackHours', 'roundTripFeeBps']);
    fields.funding = { ...spec.funding, ...funding };
  }
  const parsed = parseNativeTicket({ ...ticket, slippageBps, quantity, automation: { ...spec, ...fields } });
  if (!parsed.automation || (spec.funding && !parsed.automation.funding)) return changed();
  if (parsed.quantity !== ticket.quantity && rule.principals.some(p => !p.quantityStep ||
    !isMultiple(parsed.quantity, mul(p.quantityStep, p.contractSize)))) {
    reject('native_step', '每腿数量须符合原两所合约的共同步长');
  }
  return { ...parsed, automation: parsed.automation };
}

interface Controls {
  read(id: string): Rule;
  ruleSession(id: string): string;
  update(rule: Rule, control: boolean): void;
  invalidate(id: string, delaySec?: number): void;
  monotonicNow(): number;
}
export function createRuleControls(db: DatabaseSync, hooks: NativeRuleHooks, { read, ruleSession, update, invalidate, monotonicNow }: Controls) {
  const previews = new Map<string, { preview: Preview; session: string; generation: number; deadline: number; snapshot: string }>();
  const generation = () => (db.prepare('SELECT generation FROM writer WHERE id=1').get() as { generation: number }).generation;
  const find = (ref: Revision) => {
    const rule = read(ref.id);
    if ((rule.revision ?? 0) !== ref.revision || rule.stopping ||
      (rule.phase !== 'waiting' && rule.phase !== 'holding' && rule.phase !== 'working')) changed();
    return rule;
  };
  function editable(ref: Revision, action: Preview['action']) {
    const rule = find(ref);
    if (!rule.paused || (action === 'edit' && rule.paused !== 'all') || rule.phase === 'working' ||
      rule.pending || !rule.positionVerified || rule.principals.length !== 2) changed();
    hooks.checkMaintenance?.(rule);
    return rule;
  }
  function previewControl(input: unknown, session: string) {
    const row = exactKeys(input, ['id', 'revision', 'action'], ['changes']);
    const action = oneOf(row.action, ['edit', 'resume'] as const, '维护操作');
    if ((action === 'edit') !== Object.hasOwn(row, 'changes')) reject('native_rule', '仅编辑操作可提交新参数');
    return hooks.fence(() => {
      const ref = target(row);
      const rule = editable(ref, action);
      const ticket = action === 'edit' ? editedTicket(rule, row.changes) : rule.ticket;
      const preview = { ...ref, action, ticket, previewId: randomUUID(), expiresAt: hooks.now() + 60_000,
        held: rule.held, completed: rule.completed };
      if (previews.size >= 64) previews.delete(previews.keys().next().value!);
      previews.set(preview.previewId, { preview: structuredClone(preview), session, generation: generation(),
        deadline: monotonicNow() + 60_000, snapshot: commandDigest(rule) });
      return preview;
    });
  }
  function confirmControl(input: unknown, session: string) {
    const { previewId, requestId } = parseConfirm(input);
    const kind = 'native-rule-control', digest = commandDigest({ kind, previewId });
    let rule!: Rule, preview!: Preview, delaySec: number | undefined;
    const result = applyStopCommand(db, hooks.fence, { requestId, kind, digest, target: previewId, session, acceptedAt: hooks.now() }, () => {
      if (rule.paused === 'all') {
        delete rule.fundingExitStreak;
        delete rule.fundingSwitch;
      }
      if (preview.action === 'resume') {
        delete rule.paused;
        rule.resumedAt = hooks.now();
        rule.note = rule.closeOnly ? '只平不开，等待减仓价差' : '已继续，等待重新核验条件';
      } else {
        const timed = preview.ticket.automation.timed;
        // A longer new interval must also hold for the first batch after editing.
        if (timed && rule.nextAt && timed.intervalSec !== rule.ticket.automation.timed!.intervalSec) {
          delaySec = timed.intervalSec;
          rule.nextAt = hooks.now() + timed.intervalSec * 1000;
        }
        rule.ticket = preview.ticket;
        rule.note = '参数已保存，规则仍暂停';
      }
      update(rule, true);
      return { previewId, accepted: true };
    }, () => ({ previewId, accepted: true }), () => {
      try {
        const entry = previews.get(previewId);
        if (!entry || entry.session !== session || generation() !== entry.generation ||
          hooks.now() >= entry.preview.expiresAt || monotonicNow() >= entry.deadline) {
          return new ContractError(409, 'preview_invalid', '维护预览已失效，请重新预览');
        }
        preview = entry.preview;
        rule = editable(preview, preview.action);
        if (commandDigest(rule) !== entry.snapshot) changed();
      } catch (error) { if (error instanceof ContractError) return error; throw error; }
    });
    if (rule) {
      previews.delete(previewId);
      invalidate(rule.id, delaySec);
    }
    return result;
  }
  function pause(input: unknown, session: string) {
    const row = exactKeys(input, ['mode', 'rules', 'requestId']);
    const mode = oneOf(row.mode, ['all', 'open'] as const, '暂停方式');
    if (!isExecutionRequestId(row.requestId) || !Array.isArray(row.rules) || !row.rules.length ||
      row.rules.length > (mode === 'open' ? 12 : 1)) return reject('native_rule', '规则或请求编号无效');
    const refs = row.rules.map(value => target(exactKeys(value, ['id', 'revision'])));
    if (new Set(refs.map(ref => ref.id)).size !== refs.length) reject('native_rule', '规则编号重复');
    const requestId = row.requestId, kind = 'native-pause', digest = commandDigest({ kind, mode, refs });
    const receipt = { requestId, ids: refs.map(ref => ref.id) };
    let rules: Rule[] = [];
    const holds: (() => void)[] = [];
    const result = applyStopCommand(db, hooks.fence, { requestId, kind, digest, target: requestId, session, acceptedAt: hooks.now() }, () => {
      for (const hold of holds) hold();
      for (const rule of rules) {
        rule.paused = mode;
        if (rule.phase !== 'working') rule.note = mode === 'all' ? '已暂停自动触发' : '已暂停开仓，保留平仓';
        else if (mode === 'all' || rule.pending?.action === 'open') rule.note = '首腿停发，等待原单核对、撤单和已成交量对冲';
        update(rule, true);
      }
      return receipt;
    }, () => receipt, () => {
      try {
        rules = refs.map(ref => {
          const rule = find(ref);
          if (rule.paused === 'all' || (mode === 'open' && (rule.paused || rule.closeOnly || rule.ticket.action === 'close'))) changed();
          if ((rule.phase === 'working') !== !!rule.pending) changed();
          if (rule.pending) {
            const { jobId, action } = rule.pending;
            if (jobId !== rule.lastJob || (action !== 'open' && action !== 'close')) changed();
            if (!hooks.prepareNativePause) return reject('native_unavailable', '执行器无法安全暂停在途任务', 409);
            holds.push(hooks.prepareNativePause(jobId, action, ruleSession(rule.id), mode));
          }
          return rule;
        });
      } catch (error) { if (error instanceof ContractError) return error; throw error; }
    });
    for (const rule of rules) invalidate(rule.id);
    return result;
  }
  return { previewControl, confirmControl, pause };
}

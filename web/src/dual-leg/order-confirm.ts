import { isFourLegConfirmation, isJobConfirmation } from '../api.ts';
import { TradeRequestRejected, tradeAcceptanceText, tradeRequests, type TradeRequestForReplacement } from '../shared/trade-request-client.ts';

/** 共享实盘下单确认、未知结果离开确认与结果文案工具（由原油/海力士/金油页及海力士调平共用）。 */
export const LEAVE_UNANSWERED_CONFIRM = '上次确认可能已经受理。返回后会保留原请求编号，可在待核对交易请求中查询。确定返回？';

export type OrderConfirmMessage = { tone: 'ok' | 'err' | 'muted'; text: string };

export interface DialogConfirmGuard {
  confirm(message: string, options: { title: string; confirmLabel: string; tone: 'danger' }): Promise<boolean>;
  isAlive(): boolean;
}

export const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

export async function confirmPendingStop(dialog: DialogConfirmGuard, original: TradeRequestForReplacement, verify: () => Promise<boolean>, action: '停止' | '只平不开' = '停止') {
  const result = original.settled === 'accepted' ? '已受理' : original.settled === 'rejected' ? '已被拒绝' : '尚未核实';
  const message = '原' + action + '请求 ' + original.requestId + ' ' + result + '。确认后重新核对当前目标，仍可' + action + '时发出新请求。原编号可查询。';
  if (!await dialog.confirm(message, { title: '再次' + action, confirmLabel: '核对并' + action, tone: 'danger' }) || !dialog.isAlive()) return false;
  if (!await verify()) throw new Error('当前目标已变化或已停止，请刷新核对。原请求编号仍可查询。');
  return dialog.isAlive();
}

export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export const acceptedJobText = (result: { accepted: boolean; duplicate?: boolean; job: { id: string } }, statusLabel: string, placement: '上方' | '下方' = '上方'): string => {
  if (!isJobConfirmation(result)) throw new Error('确认响应缺少任务编号或有效受理标记');
  return `${result.duplicate ? '该请求已受理过' : '已受理'}：任务 ${result.job.id.slice(0, 8)}（${statusLabel}），进度见${placement}「成交进度与结果」`;
};

export const acceptedFourLegText = (result: { accepted: boolean; duplicate?: boolean; group: string; jobs: readonly { id: string }[] }): string => {
  if (!isFourLegConfirmation(result)) throw new Error('确认响应缺少四腿任务编号、有效组编号或受理标记');
  return `${result.duplicate ? '该请求已受理过' : '已受理'}：四腿组 ${result.group.slice(0, 8)}，任务 ${result.jobs.map(job => job.id.slice(0, 8)).join('、')}，进度见上方「成交进度与结果」`;
};

export interface OrderConfirmOptions<R> {
  previewId: string;
  confirmText: string;
  confirmTitle: string;
  dialog: DialogConfirmGuard;
  slot: string;
  label: string;
  operation: 'confirm' | 'confirm-four-leg';
  tracker?: Pick<typeof tradeRequests, 'has' | 'submit'>;
  isBusy: () => boolean;
  setBusy: (busy: boolean) => void;
  currentPreviewId: () => string | undefined;
  send: (requestId: string) => Promise<R>;
  formatAccepted: (result: R) => string;
  onAccepted: (result: R) => void;
  clearPreview: () => void;
  setUnanswered: (id: string | null) => void;
  setMessage: (message: OrderConfirmMessage | null) => void;
}

const previewsToRenew = new WeakMap<NonNullable<OrderConfirmOptions<unknown>['tracker']>, Map<string, { requestId: string; previewId: string }>>();

/** 按 previewId 确认并保留未核实的原请求。预览时限由执行器在确认事务内判定。 */
export async function executeOrderConfirm<R>(options: OrderConfirmOptions<R>): Promise<void> {
  const {
    previewId, confirmText, confirmTitle, dialog, slot, label, operation, tracker = tradeRequests, isBusy, setBusy,
    currentPreviewId, send, formatAccepted, onAccepted, clearPreview, setUnanswered, setMessage,
  } = options;
  if (isBusy()) return;
  const scope = { slot, label, domain: 'execution' as const, operation, target: previewId };
  let ownsBusy = false;
  try {
    const recovering = tracker.has(slot, scope);
    if (!recovering && !await dialog.confirm(confirmText, { title: confirmTitle, confirmLabel: '确定发送', tone: 'danger' })) return;
    if (!dialog.isAlive() || isBusy() || currentPreviewId() !== previewId) return;
    ownsBusy = true;
    setBusy(true);
    setMessage({ tone: 'muted', text: recovering ? '正在核对原请求…' : '发送中…' });
    const answer = await tracker.submit(scope, async requestId => {
      const result = await send(requestId);
      return { result, text: formatAccepted(result) };
    }, {
      recoverOnly: recovering,
      beforeNewRequest() {
        if (!dialog.isAlive() || currentPreviewId() !== previewId) throw new Error('预览已变化，请重新预览。');
      },
      async replacePending(original) {
        if (original.target === previewId || !dialog.isAlive() || currentPreviewId() !== previewId) return false;
        if (!original.target) {
          // The first preview seen here is only a baseline for renewal. The original target is unknown.
          let previews = previewsToRenew.get(tracker);
          if (!previews) previewsToRenew.set(tracker, previews = new Map());
          const previous = previews.get(slot);
          if (previous?.requestId !== original.requestId) previews.set(slot, { requestId: original.requestId, previewId });
          if (previous?.requestId !== original.requestId || previous.previewId === previewId) {
            throw new Error('原请求 ' + original.requestId + ' 缺少预览关联，请返回并重新预览。原编号会保留供查询。');
          }
        }
        const text = '原请求 ' + original.requestId + ' 仍待核对。请先查看任务与交易所持仓，确认仍要执行这份新预览。原编号会保留供查询。\n' + confirmText;
        if (!await dialog.confirm(text, { title: confirmTitle, confirmLabel: '已核对，发送新预览', tone: 'danger' })) return false;
        return dialog.isAlive() && currentPreviewId() === previewId;
      },
    });
    if (!dialog.isAlive()) return;
    if (currentPreviewId() === previewId && (answer.state === 'submitted' || !answer.request.target || answer.request.target === previewId)) clearPreview();
    setUnanswered(null);
    if (answer.state === 'submitted') {
      setMessage({ tone: 'ok', text: answer.value.text });
      onAccepted(answer.value.result);
    } else {
      setMessage({ tone: 'ok', text: tradeAcceptanceText(answer.acceptance) });
    }
  } catch (error) {
    if (!dialog.isAlive()) return;
    if (error instanceof TradeRequestRejected && error.request && currentPreviewId() === previewId &&
        (!error.request.target || error.request.target === previewId)) clearPreview();
    let unanswered = false;
    try { unanswered = tracker.has(slot); } catch { /* Keep the original error visible. */ }
    setUnanswered(unanswered && currentPreviewId() === previewId ? previewId : null);
    setMessage({ tone: 'err', text: errorText(error) });
  } finally {
    if (ownsBusy) setBusy(false);
  }
}

export interface LeaveOrderPreviewOptions {
  dialog: DialogConfirmGuard;
  isBusy: () => boolean;
  currentPreviewId: () => string | undefined;
  unansweredId: string | null;
  confirmText?: string;
  onClear: () => void;
}

/** 离开当前预览；若上一笔确认结果未知，先弹出危险确认再清理预览状态。 */
export async function leaveOrderPreview(options: LeaveOrderPreviewOptions): Promise<void> {
  const { dialog, isBusy, currentPreviewId, unansweredId, confirmText = LEAVE_UNANSWERED_CONFIRM, onClear } = options;
  if (isBusy()) return;
  const previewId = currentPreviewId();
  if (previewId && unansweredId === previewId) {
    if (!await dialog.confirm(confirmText, { title: '离开确认', confirmLabel: '确定返回', tone: 'danger' })) return;
    if (!dialog.isAlive() || isBusy() || currentPreviewId() !== previewId) return;
  }
  onClear();
}

export interface OrderPreviewController {
  busy: boolean;
  seq: number;
}

export interface OrderPreviewOptions<R> {
  controller: OrderPreviewController;
  dialog: Pick<DialogConfirmGuard, 'isAlive'>;
  getFormVersion: () => number;
  setBusy: (busy: boolean) => void;
  setPreview: (preview: R | null) => void;
  setMessage: (message: OrderConfirmMessage | null) => void;
  run: () => Promise<R>;
}

/** 同步占锁并按请求序号隔离的预览执行器：阻止双击并发、阻止确认在途被迟到预览解锁或覆写（L089）。 */
export async function executeOrderPreview<R>(options: OrderPreviewOptions<R>): Promise<void> {
  const { controller, dialog, getFormVersion, setBusy, setPreview, setMessage, run } = options;
  if (controller.busy) return;
  const seq = ++controller.seq;
  controller.busy = true;
  setBusy(true);
  setMessage({ tone: 'muted', text: '预览中…' });
  setPreview(null);
  const asked = getFormVersion();
  const isLatest = (): boolean => seq === controller.seq && dialog.isAlive();
  const stale = (): boolean => {
    if (!isLatest()) return true;
    if (asked !== getFormVersion()) {
      setMessage({ tone: 'muted', text: '表单在预览期间改过，请重新预览' });
      return true;
    }
    return false;
  };
  try {
    const result = await run();
    if (!stale()) { setPreview(result); setMessage(null); }
  } catch (error) {
    if (!stale()) setMessage({ tone: 'err', text: errorText(error) });
  } finally {
    if (seq === controller.seq) {
      controller.busy = false;
      if (dialog.isAlive()) setBusy(false);
    }
  }
}

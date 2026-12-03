import { tradeAcceptanceText, tradeRequests } from './trade-request-client.ts';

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

// Only the confirm's own refusal (a bad body, an invalid preview, a lock or a cap) proves the request id was never accepted.
// A refusal given before the executor looks the id up (401, 403, 421, 5xx) or a reused id leaves the first request's result unknown.
export const confirmRefused = (error: unknown): boolean => {
  const status = statusOf(error);
  const code = (error as { code?: unknown } | null)?.code;
  return (status === 400 || status === 409) && typeof code === 'string' && code !== '' && code !== 'request_reused';
};

export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export const acceptedJobText = (result: { duplicate?: boolean; job: { id: string } }, statusLabel: string, placement: '上方' | '下方' = '上方'): string => {
  if (!result?.job || typeof result.job.id !== 'string') throw new Error('确认响应缺少任务编号');
  return `${result.duplicate ? '该请求已受理过' : '已受理'}：任务 ${result.job.id.slice(0, 8)}（${statusLabel}），进度见${placement}「成交进度与结果」`;
};

export const acceptedFourLegText = (result: { duplicate?: boolean; group: string; jobs: readonly { id: string }[] }): string => {
  if (!result || typeof result.group !== 'string' || !Array.isArray(result.jobs) || result.jobs.length === 0 || !result.jobs.every(job => typeof job?.id === 'string')) {
    throw new Error('确认响应缺少四腿任务编号');
  }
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

/** 弹窗确认并按 previewId 发送幂等确认请求；未知结果保留 requestId 与 unanswered 状态。 */
export async function executeOrderConfirm<R>(options: OrderConfirmOptions<R>): Promise<void> {
  const {
    previewId, confirmText, confirmTitle, dialog, slot, label, operation, tracker = tradeRequests, isBusy, setBusy,
    currentPreviewId, send, formatAccepted, onAccepted, clearPreview, setUnanswered, setMessage,
  } = options;
  if (isBusy()) return;
  let ownsBusy = false;
  try {
    const recovering = tracker.has(slot);
    if (!recovering && !await dialog.confirm(confirmText, { title: confirmTitle, confirmLabel: '确定发送', tone: 'danger' })) return;
    if (!dialog.isAlive() || isBusy() || currentPreviewId() !== previewId) return;
    ownsBusy = true;
    setBusy(true);
    setMessage({ tone: 'muted', text: recovering ? '正在核对原请求…' : '发送中…' });
    const answer = await tracker.submit({ slot, label, domain: 'execution', operation }, async requestId => {
      const result = await send(requestId);
      return { result, text: formatAccepted(result) };
    }, { refused: confirmRefused });
    if (!dialog.isAlive()) return;
    clearPreview();
    setUnanswered(null);
    if (answer.state === 'submitted') {
      setMessage({ tone: 'ok', text: answer.value.text });
      onAccepted(answer.value.result);
    } else {
      setMessage({ tone: 'ok', text: tradeAcceptanceText(answer.acceptance) });
    }
  } catch (error) {
    if (!dialog.isAlive()) return;
    let unanswered = false;
    try { unanswered = tracker.has(slot); } catch { /* The error already explains why storage is unavailable. */ }
    setUnanswered(unanswered ? previewId : null);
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

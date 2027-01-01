import type { FrozenStrcView, StrcReviewResult } from '../../src/apyx/strc-review.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { runApyxDomainTrade, type ApyxNotice } from './apyx-vault-shared.tsx';

export function ApyxStrcReview(props: {
  engine: 'exec' | 'flash-loop';
  rows?: FrozenStrcView[];
  stopped: boolean;
  busy: boolean;
  isBusy: () => boolean;
  setBusy: (next: boolean) => void;
  setNotice: (notice: ApyxNotice | null) => void;
  onExpired: () => void;
  onRefresh: () => Promise<void>;
}) {
  const dialog = useDialogGuard();
  if (!props.rows?.length) return null;
  const loop = props.engine === 'flash-loop';
  const review = async ({ positionId, clientOrderId, expectedEvidence, remoteId, issue }: FrozenStrcView, handoff = false) => {
    if (props.isBusy()) return;
    const confirmed = await dialog.confirm([
      `${loop ? '循环贷' : 'CoW'} 仓位 ${positionId}`, `客户号 ${clientOrderId}`, `交易所编号 ${remoteId ?? '待核'}`,
      ...(handoff ? [
        issue ?? '原单仍冻结，请保留原始委托和成交记录。',
        '确认由你接管核对。仅登记本次交接，不查询交易所、不撤单、不下单、不记账。原单和共享账户保护保持不变。',
      ] : [
        '服务会向原账户查询两次委托，核对成交下限和两份账本。核实后只补记本单新增成交，保留持仓待人工处理。',
        '本次不下单、不撤单、不恢复自动执行。缺少证据时继续冻结并记录原因。',
      ]),
      '上次结果未知时，同一操作和证据沿用原编号。证据变化后保留原号，新证据须再次确认。',
    ].join('\n'), { title: handoff ? '登记 STRC 人工接管' : '复核冻结的 STRC 原单',
      confirmLabel: handoff ? '确认接管' : '确认复核', cancelLabel: '取消', tone: 'danger' });
    if (!confirmed || !dialog.isAlive() || props.isBusy()) return;
    await runApyxDomainTrade<StrcReviewResult, boolean>({
      busyKey: true, idleBusy: false, setBusySync: props.setBusy, setNotice: props.setNotice,
      onExpired: props.onExpired, onRefresh: props.onRefresh,
      op: loop ? 'fl-review-strc' : 'review-strc', path: `/api/apyx/${props.engine}/review-strc`,
      body: requestId => ({ requestId, clientOrderId, positionId, expectedEvidence, ...(handoff ? { handoff: true } : {}) }), timeoutMs: 22_000,
      tradeOpts: { targetKey: JSON.stringify([positionId, clientOrderId, handoff ? 'handoff' : 'review', expectedEvidence]), reviewEvidence: expectedEvidence,
        accepts: result => result?.clientOrderId === clientOrderId && result.positionId === positionId
          && (handoff ? result.handoff === true && !result.settled : result.handoff === undefined)
          && typeof result.settled === 'boolean' && typeof result.message === 'string' },
      onSubmitted: result => ({ tone: result.settled ? 'info' : 'warning', text: result.message }),
      errorFallback: 'STRC 复核结果暂不可用，请核对原请求',
    });
  };
  return <section className="apyx-card" aria-label="STRC 冻结原单">
    <h3>STRC 冻结原单</h3>
    {!props.stopped && <p>请先停止本引擎并取消自动恢复，再核对原账户。</p>}
    {props.rows.map(row => <div key={row.clientOrderId}>
      <p>{row.role === 'hedge' ? '开空' : '平空'} {row.qty} STRC · 已记 {row.filledQty} · 已见下限 {row.floor ?? '缺失'}</p>
      <p className="apyx-ref-foot">客户号 {row.clientOrderId} · 交易所编号 {row.remoteId ?? '缺失'}</p>
      {row.issue && <p className="apyx-num-err">{row.issue}</p>}
      {row.handedOffAt !== undefined && <p>已登记人工接管（{new Date(row.handedOffAt).toLocaleString()}），原单仍冻结。请按原号核对交易所委托、逐笔成交与两份账本。</p>}
      <div className="apyx-btn-row">
        <button className="button secondary" type="button" disabled={props.busy || !props.stopped} onClick={() => void review(row)}>复核 STRC 原单</button>
        {row.handedOffAt === undefined && <button className="button secondary" type="button" disabled={props.busy || !props.stopped}
          onClick={() => void review(row, true)}>登记人工接管</button>}
      </div>
    </div>)}
  </section>;
}

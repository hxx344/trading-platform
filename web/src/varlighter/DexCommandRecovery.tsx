import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { isDexTradeStatus, type DexOperation } from '../../../src/dex/trade-commands.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { DOMAIN_VERIFY_GUIDES } from '../shared/pending-trade-labels.ts';
import { PendingTradeReceipt, type ReceiptStatus } from '../shared/PendingTradeReceipt.tsx';
import { Callout } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { dexCommandStatusUrl, dexPendingCommands, type PendingDexCommand } from './dex-trade-requests.ts';

const labels: Record<DexOperation, string> = {
  settings: '策略参数', 'pair-mode': '配对策略', 'live-settings': '实盘设置', 'live-close': '实盘平仓',
  'live-dismiss': '实盘人工结清', 'live-resume': '恢复实盘', 'scalp-config': '剥头皮配置',
  'scalp-close': '剥头皮平仓', 'scalp-dismiss': '剥头皮人工结清', 'scalp-resume': '恢复剥头皮',
  'maker-config': '预测挂单配置', 'maker-stop': '预测挂单停机', 'maker-reset-paper': '清空预测挂单模拟盘',
  'maker-close': '预测挂单实盘平仓', 'maker-clear-attention': '预测挂单人工确认结清',
  'double-maker-config': '双边被动挂单配置', 'double-maker-acknowledge': '双边被动挂单人工确认',
  'arb-config': '自适应套利配置',
  'order-bench-start': '启动下单测速', 'order-bench-stop': '停止下单测速', 'order-bench-reconcile': '核对测速单', 'order-bench-settle': '人工结清测速单',
};

function PendingCommand({ item, onRecovered, onExpired }: {
  item: PendingDexCommand & { sending: boolean };
  onRecovered: (text: string, tone?: 'success' | 'warning') => void;
  onExpired: () => void;
}) {
  const { operation, target, requestId, sending } = item;
  const dialog = useDialogGuard();
  const status = useLiveResource(dexCommandStatusUrl(item), {
    intervalMs: null, enabled: !sending, onExpired,
    parse: raw => {
      if (!isDexTradeStatus(raw, operation, requestId)) throw new Error('DEX 原请求暂不可查');
      return raw;
    },
  });
  const resolution = status.status === 'ready' ? status.data : undefined;
  const accepted = resolution?.state === 'accepted' ? resolution : null;
  const rejected = resolution?.state === 'rejected';
  useEffect(() => {
    if (accepted && dexPendingCommands.clear(requestId)) onRecovered(`${labels[operation]}已受理，业务编号 ${accepted.receipt.reference.id}`);
    if (rejected && dexPendingCommands.clear(requestId)) onRecovered(`${labels[operation]}已确认未受理，原编号 ${requestId}`, 'warning');
  }, [accepted, rejected, onRecovered, operation, requestId]);

  const clear = async () => {
    if (await dialog.confirm('请先在 DEX 的持仓、订单或原设置中核对这次操作。已核对现场后可清除页面的待查标记。', {
      title: '清除 DEX 待查标记', confirmLabel: '已核对，清除标记', tone: 'danger',
    }) && dialog.isAlive()) dexPendingCommands.clear(requestId);
  };
  const receiptStatus: ReceiptStatus = sending
    ? 'sending'
    : accepted
      ? 'accepted'
      : rejected
        ? 'rejected'
        : status.status === 'loading'
          ? 'checking'
          : status.error
            ? 'unavailable'
            : 'unknown';
  const statusText = sending
    ? '等待 DEX 返回受理记录。'
    : accepted
      ? '已查到受理记录，请核对业务状态。'
      : rejected
        ? 'DEX 已确认未受理。'
        : status.status === 'loading'
          ? '正在查询原编号。'
          : status.error
            ? '暂时无法查询原编号。'
            : '暂未查到受理记录，请核对业务状态。';

  return <PendingTradeReceipt
    title={labels[operation]}
    target={target || undefined}
    requestId={requestId}
    referenceId={accepted?.receipt.reference.id}
    status={receiptStatus}
    statusText={statusText}
    checklist={DOMAIN_VERIFY_GUIDES.dex}
    actions={<>
      <button type="button" className="button secondary" onClick={() => void status.refresh()} disabled={sending || status.status === 'loading'}>查询原请求</button>
      <button type="button" className="button secondary" onClick={() => void clear()} disabled={sending}>核对后清除标记</button>
    </>}
  />;
}

export function DexCommandRecovery({ onChanged, onExpired }: { onChanged: () => Promise<unknown>; onExpired: () => void }) {
  const { storage, items } = useSyncExternalStore(dexPendingCommands.subscribe, dexPendingCommands.getSnapshot);
  const [recovered, setRecovered] = useState<{ text: string; tone: 'success' | 'warning' }[]>([]);
  const dialog = useDialogGuard();
  const onRecovered = useCallback((text: string, tone: 'success' | 'warning' = 'success') => {
    setRecovered(current => [...current, { text, tone }]);
    void onChanged().catch(() => {});
  }, [onChanged]);

  const storageWarning = storage === 'unavailable'
    ? <Callout tone="warning">会话存储不可用。仅可提交单独的停用或停止操作，原编号保留在当前页面。</Callout>
    : storage === 'invalid' ? <Callout tone="warning" action={{ label: '核对后清除标记', onClick: () => {
      void dialog.confirm('页面保存的编号无法读取。请先核对 DEX 持仓、订单及配置。', { title: '清除 DEX 待查标记', confirmLabel: '已核对，清除标记', tone: 'danger' })
        .then(ok => { if (ok && dialog.isAlive()) dexPendingCommands.resetInvalid(); });
    } }}>页面保存的 DEX 待查编号无法读取。仅可提交单独的停用或停止操作。</Callout> : null;
  if (!items.length && !recovered.length) return storageWarning;
  return <section className="tp-receipt-stack" aria-label="DEX 交易请求核对">
    {storageWarning}
    {recovered.map(({ text, tone }) => <Callout key={text} tone={tone} role="status" action={{
      label: '收起', onClick: () => setRecovered(current => current.filter(item => item.text !== text)),
    }}>{text}</Callout>)}
    {items.map(item => <PendingCommand key={item.requestId} item={item} onRecovered={onRecovered} onExpired={onExpired} />)}
  </section>;
}

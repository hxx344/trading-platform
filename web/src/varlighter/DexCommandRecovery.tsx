import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { isDexTradeStatus, type DexOperation } from '../../../src/dex/trade-commands.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { dexCommandStatusUrl, dexPendingCommands, type PendingDexCommand } from './dex-trade-requests.ts';

const labels: Record<DexOperation, string> = {
  settings: '策略参数', 'pair-mode': '配对策略', 'live-settings': '实盘设置', 'live-close': '实盘平仓',
  'live-dismiss': '实盘人工结清', 'live-resume': '恢复实盘', 'scalp-config': '剥头皮配置',
  'scalp-close': '剥头皮平仓', 'scalp-dismiss': '剥头皮人工结清', 'scalp-resume': '恢复剥头皮', 'arb-config': '自适应套利配置',
  'order-bench-start': '启动下单测速', 'order-bench-stop': '停止下单测速', 'order-bench-reconcile': '核对测速单', 'order-bench-settle': '人工结清测速单',
};

function PendingCommand({ item, onRecovered, onExpired }: {
  item: PendingDexCommand & { sending: boolean };
  onRecovered: (text: string) => void;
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
  const accepted = status.status === 'ready' && status.data?.state === 'accepted' ? status.data : null;
  useEffect(() => {
    if (accepted && dexPendingCommands.clear(requestId)) onRecovered(`${labels[operation]}已受理，业务编号 ${accepted.receipt.reference.id}`);
  }, [accepted, onRecovered, operation, requestId]);

  const clear = async () => {
    if (await dialog.confirm('请先在 DEX 的持仓、订单或原设置中核对这次操作。已核对现场后可清除页面的待查标记。', {
      title: '清除 DEX 待查标记', confirmLabel: '已核对，清除标记', tone: 'danger',
    }) && dialog.isAlive()) dexPendingCommands.clear(requestId);
  };
  return <div className="vl-bench-pending">
    <p>{labels[operation]}{target ? ` · ${target}` : ''}</p>
    <p><code>{requestId}</code></p>
    <p role="status">{sending ? '等待 DEX 返回受理记录。' : accepted ? '已查到受理记录，请核对业务状态。'
      : status.status === 'loading' ? '正在查询原编号。' : status.error ? '暂时无法查询原编号。' : '暂未查到受理记录，请核对业务状态。'}</p>
    <div className="vl-actions vl-bench-head-actions">
      <button type="button" className="button secondary" onClick={() => void status.refresh()} disabled={sending || status.status === 'loading'}>查询原请求</button>
      <button type="button" className="button secondary" onClick={() => void clear()} disabled={sending}>核对后清除标记</button>
    </div>
  </div>;
}

export function DexCommandRecovery({ onChanged, onExpired }: { onChanged: () => Promise<unknown>; onExpired: () => void }) {
  const pending = useSyncExternalStore(dexPendingCommands.subscribe, dexPendingCommands.getSnapshot);
  const [recovered, setRecovered] = useState<string[]>([]);
  const dialog = useDialogGuard();
  const onRecovered = useCallback((text: string) => { setRecovered(current => [...current, text]); void onChanged().catch(() => {}); }, [onChanged]);

  if (pending === 'unavailable') return <Callout tone="warning">本站会话存储不可用，恢复存储后可提交交易请求。</Callout>;
  if (pending === 'invalid') return <Callout tone="warning" action={{ label: '核对后清除标记', onClick: () => {
    void dialog.confirm('页面保存的编号无法读取。请先核对 DEX 持仓、订单及配置。', { title: '清除 DEX 待查标记', confirmLabel: '已核对，清除标记', tone: 'danger' })
      .then(ok => { if (ok && dialog.isAlive()) dexPendingCommands.resetInvalid(); });
  } }}>页面保存的 DEX 待查编号无法读取。</Callout>;
  if (!pending.length && !recovered.length) return null;
  return <section className="panel" aria-label="DEX 交易请求核对">
    <div className="panel-heading"><h2>DEX 交易请求核对</h2></div>
    {recovered.length ? <Callout tone="success" role="status" action={{ label: '收起', onClick: () => setRecovered([]) }}>
      {recovered.map(text => <div key={text}>{text}</div>)}
    </Callout> : null}
    {pending.map(item => <PendingCommand key={item.requestId} item={item} onRecovered={onRecovered} onExpired={onExpired} />)}
  </section>;
}

import { useState, useSyncExternalStore } from 'react';
import { Callout } from '../StateViews.tsx';
import { DOMAIN_VERIFY_GUIDES } from './pending-trade-labels.ts';
import { PendingTradeReceipt } from './PendingTradeReceipt.tsx';
import { pendingTradeRequests, tradeAcceptanceText, tradeRequests, type PendingTradeRequest } from './trade-request-client.ts';

export function TradeRequestsPanel() {
  const raw = useSyncExternalStore(tradeRequests.subscribe, tradeRequests.snapshot);
  const [checking, setChecking] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  let pending: PendingTradeRequest[];
  try { pending = pendingTradeRequests(raw); }
  catch { return <Callout tone="warning" role="status">无法读取交易请求编号，请核对原操作。</Callout>; }

  async function check(record: PendingTradeRequest) {
    setChecking(record.requestId);
    setMessage('');
    try { setMessage(tradeAcceptanceText(await tradeRequests.recover(record))); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setChecking(null); }
  }

  if (!pending.length && !message) return null;
  return <section className="tp-receipt-stack" aria-label="待核对交易请求">
    {pending.map(record => (
      <PendingTradeReceipt
        key={record.requestId}
        title={record.label}
        requestId={record.requestId}
        status={checking === record.requestId ? 'checking' : 'unknown'}
        statusText={checking === record.requestId ? '正在向服务端核对原编号受理结果…' : '受理结果待核对，已保留原请求编号，核清前请勿重复提交。'}
        checklist={DOMAIN_VERIFY_GUIDES[record.domain]}
        actions={
          <button
            type="button"
            className="button secondary"
            disabled={checking !== null}
            onClick={() => void check(record)}
          >
            {checking === record.requestId ? '核对中…' : '按原编号核对'}
          </button>
        }
      />
    ))}
    {message ? (
      <Callout
        tone="info"
        role="status"
        action={!pending.length ? { label: '关闭', onClick: () => setMessage('') } : undefined}
      >
        {message}
      </Callout>
    ) : null}
  </section>;
}

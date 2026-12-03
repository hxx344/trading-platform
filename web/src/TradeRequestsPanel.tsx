import { useState, useSyncExternalStore } from 'react';
import { pendingTradeRequests, tradeAcceptanceText, tradeRequests, type PendingTradeRequest } from './trade-request-client.ts';

export function TradeRequestsPanel() {
  const raw = useSyncExternalStore(tradeRequests.subscribe, tradeRequests.snapshot);
  const [checking, setChecking] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  let pending: PendingTradeRequest[];
  try { pending = pendingTradeRequests(raw); }
  catch { return <p className="execution-message warning" role="status">无法读取交易请求编号，请核对原操作。</p>; }

  async function check(record: PendingTradeRequest) {
    setChecking(record.requestId);
    setMessage('');
    try { setMessage(tradeAcceptanceText(await tradeRequests.recover(record))); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setChecking(null); }
  }

  if (!pending.length && !message) return null;
  return <section className="panel" aria-label="待核对交易请求">
    <div className="panel-body">
      {pending.map(record => <div className="execution-actions" key={record.requestId}>
        <span>{record.label} · <code>{record.requestId}</code></span>
        <button type="button" className="button secondary" disabled={checking !== null} onClick={() => void check(record)}>{checking === record.requestId ? '核对中…' : '按原编号核对'}</button>
      </div>)}
      {message && <div className="execution-actions"><p role="status">{message}</p>
        {!pending.length && <button type="button" className="button secondary" onClick={() => setMessage('')}>关闭</button>}</div>}
    </div>
  </section>;
}

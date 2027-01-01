import { useEffect, useState } from 'react';
import {
  acknowledgeTradeRequest, scopeLegacyCrossEx, sessionPending,
  readTradeRequest, watchPendingTradeRequests, type PendingDomainRequest,
} from './domain-trade-requests.ts';
import { DOMAIN_VERIFY_GUIDES, domainOperationLabel, type ManagedDomain } from './shared/pending-trade-labels.ts';
import { PendingTradeReceipt, type ReceiptStatus } from './shared/PendingTradeReceipt.tsx';
import type { TradeRequestResolution } from '../../src/trade-request.ts';

type Domain = ManagedDomain;

type Check = PendingDomainRequest & { resolution?: TradeRequestResolution };

function receiptStatusOf(resolution: TradeRequestResolution | undefined): ReceiptStatus {
  if (!resolution) return 'checking';
  return resolution.state;
}

export function DomainTradeRecovery({ domain, sessionScope, onAcknowledged, onSeal }: {
  domain: Domain;
  sessionScope?: string;
  onAcknowledged?: () => void;
  onSeal?: (operation: string, requestId: string) => void;
}) {
  const [revision, setRevision] = useState(0);
  const visible = () => sessionPending(domain, sessionScope).filter(item => domain === 'crossex' || item.sessionScope);
  const [checks, setChecks] = useState<Check[]>(visible);
  useEffect(() => {
    if (domain === 'crossex' && sessionScope) scopeLegacyCrossEx(sessionScope);
  }, [domain, sessionScope]);
  useEffect(() => watchPendingTradeRequests(domain, () => setRevision(value => value + 1)), [domain]);
  useEffect(() => {
    const controller = new AbortController();
    const pending = visible();
    setChecks(pending);
    void Promise.all(pending.map(async item => ({
      ...item,
      resolution: await readTradeRequest(domain, item.operation, item.requestId, controller.signal)
        .catch(() => ({ state: 'unavailable' as const })),
    }))).then(results => { if (!controller.signal.aborted) setChecks(results); });
    return () => controller.abort();
  }, [domain, sessionScope, revision]);

  if (!checks.length) return null;
  const guide = DOMAIN_VERIFY_GUIDES[domain];

  return <div className="tp-receipt-stack" aria-label="交易回执" role="region">
    <p className="muted tp-receipt-note">待核原号保留在此标签页，按登录会话分别核对。</p>
    {checks.map(({ operation, requestId, resolution, volatile }) => {
      const status = receiptStatusOf(resolution);
      const statusText = resolution?.state === 'accepted'
        ? `已受理（${resolution.receipt.reference.id}），业务进度见页面状态。`
        : resolution?.state === 'rejected'
          ? '原请求已拒绝，未向场所提交。'
          : resolution?.state === 'unknown'
            ? '受理结果未知，已保留原编号。'
            : resolution?.state === 'unavailable'
              ? '原回执暂不可读，已保留原编号。'
              : '正在查原回执。';
      return <PendingTradeReceipt
        key={requestId}
        title={domainOperationLabel(domain, operation)}
        requestId={requestId}
        referenceId={resolution?.state === 'accepted' ? resolution.receipt.reference.id : undefined}
        status={status}
        statusText={statusText}
        volatileNote={volatile ? '编号仅在当前页面保留' : undefined}
        checklist={guide}
        actions={<>
          {resolution?.state === 'accepted' || resolution?.state === 'rejected'
            ? <button type="button" className="button secondary" onClick={() => {
              if (acknowledgeTradeRequest(domain, requestId, sessionScope)) onAcknowledged?.();
            }}>已核对</button>
            : <button type="button" className="button secondary" onClick={() => setRevision(value => value + 1)}>查询原回执</button>}
          {domain === 'crossex' && onSeal && (resolution?.state === 'unavailable' || resolution?.state === 'unknown') ? (
            <button type="button" className="button danger" onClick={() => onSeal(operation, requestId)}>封存未到达的原号</button>
          ) : null}
        </>}
      />;
    })}
  </div>;
}

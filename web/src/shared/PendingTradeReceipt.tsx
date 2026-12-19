import { Check, Copy, Info, OctagonAlert, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { copyTextSafe } from '../apyx-browser-utils.ts';

export type ReceiptStatus = 'sending' | 'checking' | 'accepted' | 'rejected' | 'unknown' | 'unavailable';

const STATUS_BADGE: Record<ReceiptStatus, { label: string; cls: string }> = {
  sending: { label: '发送中', cls: 'info' },
  checking: { label: '核对中', cls: 'info' },
  accepted: { label: '已受理', cls: 'success' },
  rejected: { label: '已拒绝', cls: 'warning' },
  unknown: { label: '待核对', cls: 'warning' },
  unavailable: { label: '暂不可读', cls: 'error' },
};

const TONE_FOR_STATUS: Record<ReceiptStatus, 'info' | 'success' | 'warning' | 'error'> = {
  sending: 'info',
  checking: 'info',
  accepted: 'success',
  rejected: 'warning',
  unknown: 'warning',
  unavailable: 'error',
};

export interface PendingTradeReceiptProps {
  title: string;
  target?: string;
  requestId: string;
  referenceId?: string;
  status: ReceiptStatus;
  statusText: string;
  volatileNote?: string;
  checklist?: readonly string[];
  actions?: ReactNode;
  tone?: 'info' | 'success' | 'warning' | 'error';
}

/** 统一未决交易回执条（UX-5）：统一 .callout 视觉、状态徽章、一键复制原号与分步交易所核对指引。 */
export function PendingTradeReceipt({
  title,
  target,
  requestId,
  referenceId,
  status,
  statusText,
  volatileNote,
  checklist,
  actions,
  tone,
}: PendingTradeReceiptProps) {
  const [copiedKey, setCopiedKey] = useState<'request' | 'reference' | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const copyId = async (value: string, kind: 'request' | 'reference') => {
    const ok = await copyTextSafe(value);
    if (!ok) return;
    setCopiedKey(kind);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopiedKey(null), 2_000);
  };

  const resolvedTone = tone ?? TONE_FOR_STATUS[status];
  const badge = STATUS_BADGE[status];
  const Icon = resolvedTone === 'error' ? OctagonAlert : resolvedTone === 'warning' ? TriangleAlert : Info;

  return (
    <div className={`callout ${resolvedTone} tp-receipt`} data-trade-receipt="" data-receipt-status={status}>
      <Icon size={16} aria-hidden="true" />
      <div className="callout-body tp-receipt-body">
        <div className="tp-receipt-head">
          <strong className="tp-receipt-title">
            {title}
            {target ? <span className="tp-receipt-target"> · {target}</span> : null}
          </strong>
          <span className={`tp-receipt-badge ${badge.cls}`}>{badge.label}</span>
        </div>

        <p className="tp-receipt-status" role="status">{statusText}</p>

        <div className="tp-receipt-id-row">
          <span className="tp-receipt-id-label">
            原号 <code className="mono tp-receipt-code">{requestId}</code>
          </span>
          <button
            type="button"
            className="button secondary tp-receipt-copy"
            data-copy-request-id={requestId}
            aria-label={`复制原请求编号 ${requestId}`}
            onClick={() => void copyId(requestId, 'request')}
          >
            {copiedKey === 'request' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copiedKey === 'request' ? '已复制' : '复制原号'}</span>
          </button>
          {referenceId ? (
            <>
              <span className="tp-receipt-id-label">
                业务号 <code className="mono tp-receipt-code">{referenceId}</code>
              </span>
              <button
                type="button"
                className="button secondary tp-receipt-copy"
                data-copy-reference-id={referenceId}
                aria-label={`复制业务编号 ${referenceId}`}
                onClick={() => void copyId(referenceId, 'reference')}
              >
                {copiedKey === 'reference' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                <span>{copiedKey === 'reference' ? '已复制' : '复制业务号'}</span>
              </button>
            </>
          ) : null}
          {volatileNote ? <span className="muted">{volatileNote}</span> : null}
        </div>

        {checklist && checklist.length > 0 && status !== 'accepted' && status !== 'rejected' ? (
          <details className="tp-receipt-guide">
            <summary>交易所核对指引</summary>
            <ol>
              {checklist.map(step => <li key={step}>{step}</li>)}
            </ol>
          </details>
        ) : null}

        {actions ? <div className="tp-receipt-actions">{actions}</div> : null}
      </div>
    </div>
  );
}

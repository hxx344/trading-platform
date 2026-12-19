import { useEffect, useState } from 'react';
import {
  acknowledgeTradeRequest, scopeLegacyCrossEx, sessionPending,
  readTradeRequest, watchPendingTradeRequests, type PendingDomainRequest,
} from './domain-trade-requests.ts';
import { DOMAIN_VERIFY_GUIDES, type ManagedDomain } from './shared/pending-trade-labels.ts';
import { PendingTradeReceipt, type ReceiptStatus } from './shared/PendingTradeReceipt.tsx';
import type { TradeRequestResolution } from '../../src/trade-request.ts';

type Domain = ManagedDomain;

// 按域隔离的操作名称字典（P2-3）：避免 crossex:rebalance 与 exdiv-arb:rebalance 等跨领域键名串用。
const DOMAIN_OPERATIONS: Readonly<Record<Domain, Readonly<Record<string, string>>>> = {
  crossex: {
    setup: '账户配置',
    leverage: '设置杠杆',
    'settle-leverage': '核实杠杆',
    start: '启动跨所计划',
    control: '任务控制',
    balance: '一键平衡',
    rebalance: 'CrossEx 比例调仓',
    'rebalance-config': '自动调仓设置',
  },
  'exdiv-arb': {
    settings: '除息风控设置',
    'auto-rule': '保存自动规则',
    open: '双腿开仓',
    close: '双腿平仓',
    reconcile: '查单核对',
    dismiss: '核实归档',
    'koru-rebalance-config': 'KORU 调仓设置',
    rebalance: 'EWY 单腿调仓',
    'sync-remote': '按实仓同步恢复',
  },
  apyx: {
    config: '保存参数',
    start: '启动执行',
    pause: '暂停执行',
    stop: '停止执行',
    'emergency-cancel': '急停全撤',
    unwind: '强平仓位',
    dismiss: '核实归档',
    approve: '链上授权',
    'vault-emergency-pause': '金库链上锁定',
    'vault-invalidate': '金库链上作废',
    'kyber-cancel-orders': 'Kyber 批量撤单',
    'kyber-advance-nonce': 'Kyber 推进 Nonce 作废',
    'fl-config': '循环贷保存参数',
    'fl-start': '循环贷启动',
    'fl-pause': '循环贷暂停',
    'fl-stop': '循环贷停止',
    'fl-trigger': '循环贷手动开仓',
    'fl-live-test-open': '循环贷小额实盘试单',
    'fl-deloop': '循环贷单块平仓',
    'fl-dismiss': '循环贷核实归档',
    'fl-emergency-pause': '循环贷金库锁定',
    'fl-reset-reverts': '重置回滚熔断',
  },
  options: {
    'task-start': '执行组合',
    'task-stop': '停止组合',
    'auto-open': '定时开仓开关',
    'rfq-create': '发起询价',
    'rfq-execute': '执行报价',
    'rfq-cancel': '取消询价',
  },
  mev: {
    'live-start': '开始实盘',
    'live-stop': '停止实盘',
    deploy: '部署合约',
  },
};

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
  const [checks, setChecks] = useState<Check[]>(() => sessionPending(domain, sessionScope));
  useEffect(() => {
    if (domain === 'crossex' && sessionScope) scopeLegacyCrossEx(sessionScope);
  }, [domain, sessionScope]);
  useEffect(() => watchPendingTradeRequests(domain, () => setRevision(value => value + 1)), [domain]);
  useEffect(() => {
    const controller = new AbortController();
    const pending = sessionPending(domain, sessionScope);
    setChecks(pending);
    void Promise.all(pending.map(async item => ({
      ...item,
      resolution: await readTradeRequest(domain, item.operation, item.requestId, controller.signal)
        .catch(() => ({ state: 'unavailable' as const })),
    }))).then(results => { if (!controller.signal.aborted) setChecks(results); });
    return () => controller.abort();
  }, [domain, sessionScope, revision]);

  if (!checks.length) return null;
  const domainMap = DOMAIN_OPERATIONS[domain];
  const guide = DOMAIN_VERIFY_GUIDES[domain];

  return <div className="tp-receipt-stack" aria-label="交易回执" role="region">
    {domain === 'crossex' && <p className="muted tp-receipt-note">待核原号保留在此标签页，按登录会话分别核对。</p>}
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
        title={domainMap[operation] ?? operation}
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

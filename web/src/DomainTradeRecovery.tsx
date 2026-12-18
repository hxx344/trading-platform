import { useEffect, useState } from 'react';
import {
  acknowledgeTradeRequest, scopeLegacyCrossEx, sessionPending,
  readTradeRequest, watchPendingTradeRequests, type PendingDomainRequest,
} from './domain-trade-requests.ts';
import type { TradeRequestResolution } from '../../src/trade-request.ts';

type Domain = Parameters<typeof sessionPending>[0];
const operations: Record<string, string> = {
  start: '启动', pause: '暂停', resume: '继续', cancel: '结束',
  control: '任务控制', setup: '账户配置', leverage: '设置杠杆', 'settle-leverage': '核实杠杆', balance: '一键平衡',
  'task-start': '执行组合', 'task-stop': '停止组合', 'auto-open': '定时开仓开关',
  'rfq-create': '发起询价', 'rfq-execute': '执行报价', 'rfq-cancel': '取消询价',
  stop: '停止挂单', cleanup: '清理遗留委托', 'recovery-discard': '结束恢复跟踪',
  'live-start': '开始实盘', 'live-stop': '停止实盘', deploy: '部署合约',
  config: '保存参数', 'emergency-cancel': '急停全撤', unwind: '强平仓位', dismiss: '核实归档', approve: '链上授权',
  'vault-emergency-pause': '金库链上锁定', 'vault-invalidate': '金库链上作废',
  'fl-config': '循环贷保存参数', 'fl-start': '循环贷启动', 'fl-pause': '循环贷暂停', 'fl-stop': '循环贷停止',
  'fl-trigger': '循环贷手动开仓', 'fl-live-test-open': '循环贷小额实盘试单', 'fl-deloop': '循环贷单块平仓', 'fl-emergency-pause': '循环贷金库锁定',
  'fl-dismiss': '循环贷核实归档', 'fl-reset-reverts': '重置回滚熔断',
  settings: '除息风控设置', 'auto-rule': '保存自动规则', open: '双腿开仓', close: '双腿平仓', reconcile: '查单核对',
  'koru-rebalance-config': 'KORU 调仓设置', rebalance: 'EWY 单腿调仓', 'sync-remote': '按实仓同步恢复',
};

type Check = PendingDomainRequest & { resolution?: TradeRequestResolution };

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
  return <div aria-label="交易回执" role="status">
    {domain === 'crossex' && <p className="vl-note">待核原号保留在此标签页，按登录会话分别核对。</p>}
    {checks.map(({ operation, requestId, resolution, volatile }) => <p className="vl-note" key={requestId}>
      <strong>{operations[operation] ?? operation}</strong>{' '}
      {resolution?.state === 'accepted' ? `已受理（${resolution.receipt.reference.id}），业务进度见页面状态。`
        : resolution?.state === 'rejected' ? '原请求已拒绝，未向场所提交。'
          : resolution?.state === 'unknown' ? '受理结果未知，已保留原编号。'
          : resolution?.state === 'unavailable' ? '原回执暂不可读，已保留原编号。' : '正在查原回执。'}{' '}
      <span className="muted">请求 {requestId}{volatile && ' · 编号仅在当前页面保留'}</span>{' '}
      {resolution?.state === 'accepted' || resolution?.state === 'rejected'
        ? <button type="button" className="button secondary" onClick={() => {
          if (acknowledgeTradeRequest(domain, requestId, sessionScope)) onAcknowledged?.();
        }}>已核对</button>
        : <button type="button" className="button secondary" onClick={() => setRevision(value => value + 1)}>查询原回执</button>}
      {domain === 'crossex' && onSeal && (resolution?.state === 'unavailable' || resolution?.state === 'unknown') &&
        <button type="button" className="button danger" onClick={() => onSeal(operation, requestId)}>封存未到达的原号</button>}
    </p>)}
  </div>;
}

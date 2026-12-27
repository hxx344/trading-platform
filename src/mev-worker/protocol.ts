// 主平台控制面 ↔ 远端节点 MEV Worker 通信协议常量与类型定义（docs/mev.md）。
export const MEV_WORKER_PROTOCOL_VERSION = 1;

export const MEV_WORKER_HEADERS = {
  protocol: 'x-mev-protocol',
  timestamp: 'x-mev-timestamp',
  nonce: 'x-mev-nonce',
  signature: 'x-mev-signature',
  instance: 'x-mev-worker-instance',
  tradeSubject: 'x-mev-trade-subject',
} as const;

/** 向远端 Worker 发出写请求后发生断连/超时且无法确认是否已落盘时抛出（沿用 L204 语义，禁止伪造确定拒绝）。 */
export class MevWorkerOutcomeUnknown extends Error {
  readonly operation?: string;
  readonly requestId?: string;
  constructor(message: string, meta?: { operation?: string; requestId?: string }) {
    super(message);
    this.name = 'MevWorkerOutcomeUnknown';
    this.operation = meta?.operation;
    this.requestId = meta?.requestId;
  }
}

export interface MevWorkerAlert {
  /** Absent on older v1 workers which drained alerts on read. */
  id?: string;
  key: string;
  text: string;
  at: number;
}

export interface MevWorkerStatusPayload {
  protocolVersion: number;
  instanceId: string;
  workerId: string | null;
  checkedAt: number;
  ready: boolean;
  mode: 'observe' | 'live';
  operator: string | null;
  owner: string | null;
  executor: string | null;
  headBlock: number | null;
  rpcError: string | null;
  alerts: MevWorkerAlert[];
  droppedAlerts?: number;
  lossGate?: import('../shared/loss-gate-lease.ts').LossGateView;
}

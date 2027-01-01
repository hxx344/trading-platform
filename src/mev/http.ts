import { ContractError, UUID, exactKeys } from '../contracts.ts';
import { TRADE_REQUEST_VERSION, type TradeRequestStatus, type TradeRequestStatusReader } from '../trade-request.ts';
import type { ModuleHttp, ModuleMethod, ModuleReply, ModuleRoute } from '../module-routes.ts';
import { MevWorkerOutcomeUnknown } from '../mev-worker/protocol.ts';
import type { MevViews } from '../service/mev.ts';
import type { MevStateView } from './views.ts';

// This snapshot is for a human to reconcile with their node. It never reaches the Worker command channel.
export function receiptHandoff(state: unknown, body: unknown, reviewId: string) {
  const input = exactKeys(body, ['hash', 'nonce', 'createdAt', 'operator', 'instanceId', 'executor']);
  const view = state as Partial<MevStateView> | null;
  if (!view?.receiptReview || !view.worker || view.mode !== 'observe' || view.chainId !== 1 || view.worker.stale
    || !['online', 'degraded'].includes(view.worker.status)) {
    throw new ContractError(409, 'review_unavailable', '请先停止实盘，确认已进入观察模式且节点服务的账本快照可读');
  }
  const { hash, nonce, createdAt, operator, instanceId, executor } = input;
  const { offset, total, rows } = view.receiptReview;
  if (!instanceId || view.worker.instanceId !== instanceId || view.operator !== operator || view.executor !== executor
    || typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(nonce) || !Number.isSafeInteger(createdAt)
    || !Array.isArray(rows) || !rows.some(row => row.hash === hash && row.nonce === nonce && row.createdAt === createdAt)) {
    throw new ContractError(409, 'review_changed', '执行节点、钱包或待核原号已变化，请刷新交易页核对');
  }
  return {
    reviewId, checkedAt: view.checkedAt, chainId: view.chainId, operator, executor, instanceId, hash, nonce,
    status: 'unresolved', block: view.head?.number ?? null, lastNodeReadAt: view.lastOkAt,
    nodeLagging: view.lagging || !!view.rpcError, reservedEthAllNonces: view.today?.reservedEth,
    offset, totalOpen: total, partial: rows.length < total,
    candidates: rows.filter(row => row.nonce === nonce).map(row => ({
      hash: row.hash, createdAt: row.createdAt, deadlineBlock: row.deadlineBlock, status: row.status,
      block: row.block, blockHash: row.blockHash, receiptStatus: row.receiptStatus, feeWei: row.feeWei,
      missingChecks: row.missingChecks, nextReceiptCheckAt: row.nextReceiptCheckAt, missing: row.missing,
    })),
    next: '逐一核对同钱包、同 nonce 的原哈希回执、费用、规范区块与最终锚。缺历史时恢复节点查询能力，保持观察模式等待自动复核。交接不结清、不重发、不释放预留。',
  };
}

const TRADE_OP_BY_PATH: Readonly<Record<string, string>> = {
  'live/start': 'live-start',
  'live/stop': 'live-stop',
  'setup/deploy': 'deploy',
};

export function mevTradeRequests(view: MevViews | undefined): TradeRequestStatusReader {
  return {
    operations: ['live-start', 'live-stop', 'deploy'],
    writePaths: ['/api/mev/live/start', '/api/mev/live/stop', '/api/mev/setup/deploy'],
    async read({ operation, requestId }, context) {
      return (await view?.tradeRequestStatus?.(operation, requestId, context.subject)) ?? { state: 'unavailable' };
    },
  };
}

export function mevHttp(mev: MevViews | undefined): ModuleHttp {
  const missing = () => ({ status: 404, body: { code: 'not_found', message: mev ? '不存在' : '本服务没有配置 MEV 套利模块' } });
  function route(method: ModuleMethod, path: string, action: (views: MevViews, body: unknown, subject?: string) => unknown): ModuleRoute {
    return {
      method, path: `/api/mev/${path}`,
      async handle(request): Promise<ModuleReply> {
        if (!mev) return missing();
        const body = method === 'POST' ? await request.readJson() : undefined;
        try {
          return { status: 200, body: await action(mev, body, request.access === 'session' ? request.sessionId : undefined) };
        } catch (error) {
          if (error instanceof ContractError) throw error;
          if (error instanceof MevWorkerOutcomeUnknown) {
            process.stderr.write(`MEV 远端节点接口 ${path} 应答丢失：${error.message}\n`);
            const op = TRADE_OP_BY_PATH[path];
            const reqId = (body && typeof body === 'object' && !Array.isArray(body)) ? (body as { requestId?: unknown }).requestId : undefined;
            if (op && typeof reqId === 'string' && UUID.test(reqId)) {
              const outcome: TradeRequestStatus = { version: TRADE_REQUEST_VERSION, domain: 'mev', operation: op, requestId: reqId, state: 'unknown' };
              return { status: 502, body: outcome };
            }
            return { kind: 'disconnect' };
          }
          const failure = mev.failure(error);
          if (failure.internal) process.stderr.write(`MEV 接口 ${path} 出错：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}\n`);
          return { status: failure.status, body: failure.body };
        }
      },
    };
  }
  return {
    key: 'mev', enabled: () => mev !== undefined,
    routes: [
      route('GET', 'state', (views, _body, subject) => {
        const state = views.state();
        if (!subject && state && typeof state === 'object' && 'receiptReview' in state) {
          const { receiptReview: _review, ...publicView } = state;
          return publicView;
        }
        return state;
      }),
      {
        method: 'POST', path: /^\/api\/mev\/transactions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/review$/,
        async handle(request) {
          if (!mev) return missing();
          if (request.access !== 'session') throw new ContractError(403, 'read_only', '仅登录会话可生成待核交接记录');
          const input = await request.readJson();
          return { status: 200, body: receiptHandoff(mev.state(), input, request.params[0]!) };
        },
      },
      route('POST', 'settings', (views, body) => views.settings(body)),
      route('POST', 'live/start', (views, body, subject) => views.start(body, subject)),
      route('POST', 'live/stop', (views, body, subject) => views.stop(body, subject)),
      route('POST', 'tokens', (views, body) => views.tokens(body)),
      route('POST', 'setup', (views, body) => views.setup(body)),
      route('POST', 'setup/deploy', (views, body, subject) => views.deploy(body, subject)),
      route('POST', 'setup/reset', (views, body) => views.reset(body)),
      route('POST', 'setup/rpc', (views, body) => views.rpc(body)),
    ],
    fallbacks: [{ prefix: '/api/mev/', handle: missing }],
  };
}

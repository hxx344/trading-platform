// 执行服务连 DEX 价差服务的客户端（docs/dexspread.md 第 11.2 节）。只导入协议，不导入 src/varlighter/**（11.3 的打包断言）。
import { request, type IncomingMessage } from 'node:http';
import { anySignal } from '../any-signal.mjs';
import { normalizeTraceId, type LogLevel, type ProcessLogEntry } from '../core/log-ring.ts';
import { DEX_AGENT_CHECK_TIMEOUT_MS, DEX_BACKTEST_TIMEOUT_MS, DEX_INPUT_LIMIT, DEX_OUTPUT_LIMIT, DEX_PATH, DEX_PROTOCOL, DEX_READ_TIMEOUT_MS, DEX_RECONCILE_TIMEOUT_MS, DEX_TRADE_IPC, DexError,
  type DexAccountsState, type DexPageAnswer, type DexPageRequest, type DexStatus, type DexTokenPush, type LossGatePush, type LossGateView } from './protocol.ts';
import { DEX_KEYS_VERSION, parseDexAccounts } from './keys.ts';
import { isOrderBenchRequestId, orderBenchStartRequestId, orderBenchStartUnconfirmed } from './order-bench-receipt.ts';
import { DEX_COMMANDS, dexCommandOperation, isDexCommandId, isDexTradeStatus } from './trade-commands.ts';

export { DEX_PROTOCOL } from './protocol.ts';
export type { DexAccountsState, DexPageAnswer, DexPageRequest, DexStatus, DexTokenPush } from './protocol.ts';

const DEX_AGENT_CHECK_PATHS = new Set(['scalp/config', 'live/settings', 'live/keys', 'pair-mode', 'arb/config']);
export function pageTimeoutMs(input: Pick<DexPageRequest, 'method' | 'path'>): number {
  if (input.method !== 'POST') return DEX_READ_TIMEOUT_MS;
  if (input.path === 'backtest' || input.path === 'arb/backtest') return DEX_BACKTEST_TIMEOUT_MS;
  const operation = dexCommandOperation(input.path);
  const target = operation ? DEX_COMMANDS[operation].path : input.path;
  if (target === 'order-bench/reconcile' || target === 'maker/close') return DEX_RECONCILE_TIMEOUT_MS;
  return DEX_AGENT_CHECK_PATHS.has(target) ? DEX_AGENT_CHECK_TIMEOUT_MS : DEX_READ_TIMEOUT_MS;
}

/** POST 已经发到 DEX、应答丢了或超时：结果未知，调用方断开浏览器连接，不重试（L204）。 */
export class DexOutcomeUnknown extends Error {}

function numberedCommandId(input: DexPageRequest): string | undefined {
  if (!input.tradeSubject || input.method !== 'POST') return undefined;
  const operation = dexCommandOperation(input.path);
  const requestId = (input.body as { requestId?: unknown } | null)?.requestId;
  return operation && isDexCommandId(requestId, operation) ? requestId : undefined;
}

function unavailableBeforeSending(input: DexPageRequest, message = 'DEX 价差服务未就绪'): DexPageAnswer {
  const commandId = numberedCommandId(input);
  if (commandId) return { status: 503, body: { code: 'dex_unavailable', message, notSentRequestId: commandId } };
  const requestId = orderBenchStartRequestId(input);
  const body = isOrderBenchRequestId(requestId)
    ? { code: 'dex_unavailable', message: `${message}，本次下单测速未发送`, notSentRequestId: requestId.toLowerCase() }
    : { code: 'dex_unavailable', message };
  return { status: 503, body };
}

interface Exchange { res: IncomingMessage; body: Buffer }

/** 发一个请求、读完应答。`sent` 在连接建立、请求体交给套接字之后为真。 */
function exchange(socketPath: string, path: string, body: Buffer | null, signal: AbortSignal, state: { sent: boolean }): Promise<Exchange> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: body ? 'POST' : 'GET', signal, agent: false,
      headers: body ? { host: 'localhost', 'content-type': 'application/json', 'content-length': body.length } : { host: 'localhost' } }, res => {
      const chunks: Buffer[] = []; let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > DEX_OUTPUT_LIMIT) { res.destroy(new DexError('DEX 价差服务应答过大')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => res.complete ? resolve({ res, body: Buffer.concat(chunks, bytes) }) : reject(new DexError('DEX 价差服务应答不完整')));
      res.on('error', reject);
      res.on('aborted', () => reject(new DexError('DEX 价差服务应答中断')));
    });
    req.on('socket', socket => {
      const mark = () => { state.sent = true; };
      if ((socket as { connecting?: boolean }).connecting) socket.once('connect', mark); else mark();
    });
    req.on('error', reject);
    req.end(body);
  });
}

function parse(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw new DexError('DEX 价差服务应答格式无效'); }
}

export async function dexStatus(socketPath: string, timeoutMs = 2500, signal?: AbortSignal): Promise<DexStatus> {
  const { res, body } = await exchange(socketPath, DEX_PATH + 'status', null, anySignal(signal ? [signal] : [], timeoutMs), { sent: false });
  const value = parse(body) as DexStatus;
  if (res.statusCode !== 200 || !value || typeof value.instance !== 'string' || typeof value.build !== 'string') throw new DexError('DEX 价差服务状态应答无效');
  return value;
}

function parseDexLogItems(raw: unknown): ProcessLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const items: ProcessLogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const seq = typeof rec.seq === 'number' && Number.isSafeInteger(rec.seq) && rec.seq > 0 ? rec.seq : null;
    const at = typeof rec.at === 'number' && Number.isFinite(rec.at) && rec.at >= 0 ? Math.trunc(rec.at) : null;
    const text = typeof rec.text === 'string' && rec.text.trim() ? rec.text.slice(0, 2_000) : null;
    if (seq === null || at === null || text === null) continue;
    const level: LogLevel = rec.level === 'alert' || rec.level === 'problem' ? rec.level : 'info';
    const traceId = normalizeTraceId(rec.traceId);
    items.push({ seq, at, level, source: 'dex', traceId, text });
    if (items.length >= 500) break;
  }
  return items;
}

/** 读取 DEX 价差进程近期日志环形缓冲；旧版 DEX 返回 404 时平滑降级，绝不抛错阻断主服务。 */
export async function dexLogs(
  socketPath: string,
  { since = 0, limit = 200, timeoutMs = 2_000, signal }: { since?: number; limit?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ supported: boolean; instance?: string; items: ProcessLogEntry[]; error?: string }> {
  const safeSince = Number.isSafeInteger(since) && since > 0 ? since : 0;
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const combined = anySignal(signal ? [signal] : [], timeoutMs);
  try {
    const { res, body } = await exchange(socketPath, `${DEX_PATH}logs?since=${safeSince}&limit=${safeLimit}`, null, combined, { sent: false });
    if (res.statusCode === 404) return { supported: false, items: [] };
    if (res.statusCode !== 200) return { supported: true, items: [], error: `DEX 日志接口返回 HTTP ${res.statusCode}` };
    const raw = parse(body);
    const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const instance = typeof rec.instance === 'string' ? rec.instance : undefined;
    return { supported: true, ...(instance ? { instance } : {}), items: parseDexLogItems(rec.items) };
  } catch (error) {
    return { supported: true, items: [], error: error instanceof Error ? error.message.slice(0, 180) : 'DEX 日志读取失败' };
  }
}

function parseAccountsState(value: unknown): DexAccountsState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DexError('DEX 价差服务账户应答格式无效');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'accounts' && key !== 'problem') throw new DexError('DEX 价差服务账户应答含有未知字段');
  }
  if (!('accounts' in record) || !('problem' in record)) throw new DexError('DEX 价差服务账户应答缺少字段');
  if (record.problem !== null && typeof record.problem !== 'string') throw new DexError('DEX 价差服务账户应答格式无效');
  const rawAccounts = record.accounts;
  if (!rawAccounts || typeof rawAccounts !== 'object' || Array.isArray(rawAccounts) || 'version' in rawAccounts) throw new DexError('DEX 价差服务账户应答格式无效');
  try {
    const accounts = parseDexAccounts({ version: DEX_KEYS_VERSION, ...(rawAccounts as Record<string, unknown>) });
    return { accounts, problem: record.problem === null ? null : record.problem.slice(0, 240) };
  } catch {
    throw new DexError('DEX 价差服务账户应答无效');
  }
}

export interface DexClient {
  /** 转发一个页面请求。确定没发出的失败返回 503 dex_unavailable；POST 发出后结果未知时抛 DexOutcomeUnknown。 */
  page(input: DexPageRequest, signal?: AbortSignal): Promise<DexPageAnswer>;
  /** 返回 DEX 当前生效的 token 摘要，执行面以它为准判断是否送达。 */
  pushToken(push: DexTokenPush): Promise<{ instance: string; token: string | null }>;
  pushLossGate(push: LossGatePush): Promise<{ accepted: boolean; persisted: boolean; view: LossGateView }>;
  status(): Promise<DexStatus>;
  /** 读取当前生效的场所账户标识（只读，不含私钥）。 */
  accounts(signal?: AbortSignal): Promise<DexAccountsState>;
  /** 依赖巡检读到的协议版本不认识时置为假，之后页面请求一律返回 503。 */
  setCompatible(compatible: boolean): void;
  close(): void;
}

export function createDexClient(socketPath: string): DexClient {
  const stopped = new AbortController();
  let compatible = true;
  return {
    async page(input, signal) {
      if (!compatible) return unavailableBeforeSending(input, 'DEX 价差服务版本与执行服务不匹配');
      const body = Buffer.from(JSON.stringify(input));
      if (body.length > DEX_INPUT_LIMIT) {
        const commandId = numberedCommandId(input);
        const legacyId = commandId ? undefined : orderBenchStartRequestId(input);
        const notSentRequestId = commandId ?? (isOrderBenchRequestId(legacyId) ? legacyId.toLowerCase() : undefined);
        return { status: 413, body: { code: 'body_too_large', message: '请求体过大', ...(notSentRequestId ? { notSentRequestId } : {}) } };
      }
      const timeout = pageTimeoutMs(input);
      const state = { sent: false };
      try {
        const { res, body: answer } = await exchange(socketPath, DEX_PATH + (input.tradeSubject ? DEX_TRADE_IPC : 'page'), body, anySignal([stopped.signal, signal], timeout), state);
        const value = parse(answer) as Partial<DexPageAnswer> & { message?: unknown };
        if (res.statusCode === 200 && Number.isInteger(value?.status) && value.status! >= 200 && value.status! <= 599 && Object.hasOwn(value, 'body')) {
          const reply = { status: value.status!, body: value.body ?? null };
          if ((input.method === 'POST' && reply.status === 500) || orderBenchStartUnconfirmed(input, reply)) {
            throw new DexError('DEX 价差服务未确认写入结果');
          }
          const operation = input.tradeSubject && input.method === 'POST' ? dexCommandOperation(input.path) : undefined;
          if (operation && reply.status >= 200 && reply.status < 300) {
            const requestId = (input.body as { requestId?: unknown } | null)?.requestId;
            if (!isDexTradeStatus(reply.body, operation, requestId)) throw new DexError('DEX 未返回相符的交易请求状态');
          }
          return reply;
        }
        // These bare replies carry format or routing errors from before the page handler ran.
        const beforeDispatch = res.statusCode === 400 || res.statusCode === 404 || res.statusCode === 413 || res.statusCode === 415;
        if (input.method === 'POST' && (!beforeDispatch || typeof value?.message !== 'string')) throw new DexError('DEX 价差服务未确认写入结果');
        const message = typeof value?.message === 'string' ? value.message.slice(0, 240) : 'DEX 价差服务未能处理请求';
        const unhandled = beforeDispatch ? numberedCommandId(input) : undefined;
        if (unhandled) {
          const status = res.statusCode === 404 ? 404 : res.statusCode === 413 ? 413 : 503;
          const code = status === 404 ? 'dex_command_unsupported' : status === 413 ? 'body_too_large' : 'dex_unavailable';
          return { status, body: { code, message, notSentRequestId: unhandled } };
        }
        if (res.statusCode === 400 || res.statusCode === 404) return { status: 404, body: { code: 'not_found', message: '不存在' } };
        return { status: res.statusCode === 413 ? 413 : 503, body: { code: res.statusCode === 413 ? 'body_too_large' : 'dex_unavailable', message } };
      } catch (error) {
        if (input.method !== 'POST' || !state.sent) return unavailableBeforeSending(input);
        // 回测不改数据：发出后超时或应答丢失直接告诉页面，不必按结果未知处理。
        if (input.path === 'backtest' || input.path === 'arb/backtest') return { status: 504, body: { code: 'dex_timeout', message: '回测没有在限时内完成，请缩短区间后重试' } };
        throw new DexOutcomeUnknown(error instanceof Error ? error.message.slice(0, 200) : 'DEX 价差服务应答丢失');
      }
    },
    async pushToken(push) {
      const { res, body } = await exchange(socketPath, DEX_PATH + 'var-token', Buffer.from(JSON.stringify(push)), anySignal([stopped.signal], DEX_READ_TIMEOUT_MS), { sent: false });
      const value = parse(body) as { token?: unknown };
      const instance = res.headers['x-dex-instance'];
      if (res.statusCode !== 200 || (typeof value?.token !== 'string' && value?.token !== null) || typeof instance !== 'string') throw new DexError('DEX 价差服务没有确认 token');
      return { instance, token: value.token };
    },
    async pushLossGate(push) {
      const { res, body } = await exchange(socketPath, DEX_PATH + 'loss-breaker', Buffer.from(JSON.stringify(push)), anySignal([stopped.signal], DEX_READ_TIMEOUT_MS), { sent: false });
      if (res.statusCode === 404) throw new DexError('DEX 价差服务版本较旧，未接入亏损熔断', 404);
      const value = parse(body) as { accepted?: unknown; persisted?: unknown; view?: LossGateView };
      if (res.statusCode !== 200 || typeof value?.accepted !== 'boolean' || typeof value.persisted !== 'boolean' || !value.view) throw new DexError('DEX 价差服务没有确认熔断状态');
      return { accepted: value.accepted, persisted: value.persisted, view: value.view };
    },
    status: () => dexStatus(socketPath, 2500, stopped.signal),
    async accounts(signal) {
      if (!compatible) throw new DexError('DEX 价差服务版本与执行服务不匹配');
      const { res, body } = await exchange(socketPath, DEX_PATH + 'accounts', null, anySignal(signal ? [stopped.signal, signal] : [stopped.signal], DEX_READ_TIMEOUT_MS), { sent: false });
      if (res.statusCode === 404) throw new DexError('DEX 价差服务版本较旧，不支持读取场所账户');
      if (res.statusCode !== 200) throw new DexError('DEX 价差服务未能返回场所账户');
      return parseAccountsState(parse(body));
    },
    setCompatible(value) { compatible = value; },
    close() { stopped.abort(); },
  };
}

export const dexCompatible = (status: DexStatus): boolean => status.protocol === DEX_PROTOCOL;

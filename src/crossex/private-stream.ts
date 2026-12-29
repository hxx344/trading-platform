// One authenticated connection per active plan. A new connection never inherits
// outstanding writes, position deltas or order evidence from the old transport.
import { createHmac, randomUUID } from 'node:crypto';
import { isRecord } from '../live/http.ts';
import type { Credentials } from './types.ts';

const ENDPOINT = 'wss://api.gateio.ws/ws/crossex';
const seconds = () => Math.floor(Date.now() / 1000);
type Row = Record<string, unknown>;
export type PrivatePush = (channel: string, payload: Row, time: number) => void;
const failureMessages = {
  network: '私有连接网络中断',
  heartbeat: '私有连接心跳超时',
  timeout: '私有连接写入回执超时',
  writing: '私有连接写入期间中断，回执不明',
  protocol: '私有推送协议或身份校验失败',
  closed: '私有连接关闭，原因未确认',
} as const;
type PrivateFailure = keyof typeof failureMessages;
export function privateFailureMessage(ws?: PrivateSocket) {
  return failureMessages[ws?.failure ?? 'closed'];
}
export function canReconnect(ws: PrivateSocket) {
  return !ws.alive && (ws.failure === 'network' || ws.failure === 'heartbeat');
}
export interface PrivateSocket {
  readonly uid: string;
  readonly alive: boolean;
  readonly failure?: PrivateFailure;
  close(): void;
  // undefined is the ONLY safe fallback. Once send is entered even a synchronous
  // error is ambiguous. A timeout retires this connection before reconciliation.
  request(channel: 'place_order' | 'cancel_order', payload: Row | string, guard: () => void, timeoutMs?: number): Promise<Row> | undefined;
}

export async function subscribePrivate(credentials: Credentials, uid: string, symbols: string[],
  notify: (data: unknown, trade: boolean) => void, lost: () => void,
  socket: (url: string) => WebSocket = url => new WebSocket(url)): Promise<() => void> {
  const sub = await openPrivate(credentials, uid, symbols, (ch, data) => notify(data, ch === 'usertrades'), lost, socket, false);
  return sub.close;
}

export function openPrivate({ key, secret }: Credentials, uid: string, symbols: string[], notify: PrivatePush,
  lost: () => void, socket: (url: string) => WebSocket = url => new WebSocket(url),
  trading: boolean | 'orders-only' = true, signal?: AbortSignal): Promise<PrivateSocket> {
  return new Promise((resolve, reject) => {
    const error = new Error('CrossEx 私有委托和成交通道未就绪，请检查网络、读取权限与时间');
    let ws: WebSocket;
    try { ws = socket(ENDPOINT); } catch { reject(error); return; }
    let closed = false, loggedIn = false, ready = false, awaitingPong = false;
    let failure: PrivateFailure | undefined;
    const channels = trading === 'orders-only' ? ['order'] :
      trading ? ['order', 'usertrades', 'position', 'asset'] : ['order', 'usertrades'];
    const targets = (channel: string) => channel === 'asset' ? ['!all'] : symbols;
    const pending = new Map<string, { channel: string; finish(reply?: Row): void }>();
    const subscribed = new Set<string>();
    const deadline = setTimeout(fail, 4000);
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    function close() {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', abort);
      clearTimeout(deadline);
      clearInterval(heartbeat);
      for (const request of pending.values()) request.finish();
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
      try { ws.close(); } catch { /* Already disconnected. */ }
    }
    const session: PrivateSocket = {
      uid, close,
      get alive() { return ready && !closed && ws.readyState === 1; },
      get failure() { return failure; },
      request(channel, payload, guard, timeoutMs = 750) {
        if (trading !== true || !session.alive || ws.bufferedAmount > 0) return;
        const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 750;
        const request_id = randomUUID();
        const frame = JSON.stringify({ time: seconds(), event: 'api', channel, request_id, payload });
        guard();
        return new Promise<Row>((accept, refuse) => {
          const timer = setTimeout(() => fail('timeout'), waitMs);
          pending.set(request_id, { channel, finish(reply) {
            clearTimeout(timer);
            pending.delete(request_id);
            if (reply) accept(reply);
            else refuse(new Error('CrossEx 写入结果未知，请核对原号'));
          } });
          try { ws.send(frame); } catch { fail(); }
        });
      },
    };
    function fail(reason: PrivateFailure = 'protocol') {
      if (closed) return;
      // Record before close() drains the requests. A lost write receipt always
      // vetoes unattended recovery, even on a genuine transport failure.
      failure = pending.size && reason !== 'timeout' ? 'writing' : reason;
      close();
      if (ready) lost();
      else reject(error);
    }
    function ping() {
      if (closed) return;
      if (awaitingPong) return fail('heartbeat');
      awaitingPong = true;
      try { ws.send(JSON.stringify({ time: seconds(), event: 'ping', channel: 'crossex.ping' })); }
      catch { fail(); }
    }

    function abort() { fail('closed'); }
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    ws.onclose = event => fail(event?.code === 1006 ? 'network' : 'closed');
    ws.onerror = event => {
      const err: unknown = event && 'error' in event ? event.error : undefined;
      const cause = isRecord(err) && isRecord(err.cause) ? err.cause : err;
      const code = isRecord(cause) ? cause.code : undefined;
      fail(code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ENETUNREACH' ? 'network' : 'closed');
    };
    ws.onopen = () => {
      if (closed) return;
      try {
        const time = seconds();
        const sign = createHmac('sha512', secret).update('channel=&event=login&time=' + time).digest('hex');
        ws.send(JSON.stringify({ time, event: 'login', payload: { method: 'api_key', api_key: key, sign } }));
      } catch { fail(); }
    };
    ws.onmessage = event => {
      if (closed) return;
      try {
        if (typeof event.data !== 'string' || event.data.length > 65536) return fail();
        const msg: unknown = JSON.parse(event.data);
        if (!isRecord(msg) || !isRecord(msg.result)) return fail();
        const { channel, payload } = msg;
        if (msg.event === 'api') {
          const req = typeof msg.request_id === 'string' && pending.get(msg.request_id);
          if (!req || channel !== req.channel) return fail();
          req.finish(msg);
          return;
        }
        if (msg.result.code !== '100000') return fail();
        if (!loggedIn) {
          if (msg.event !== 'login' || !isRecord(payload) || typeof payload.conn_id !== 'string' || !payload.conn_id
            || (payload.user_id != null && payload.user_id !== uid)) return fail();
          loggedIn = true;
          for (const name of channels) {
            ws.send(JSON.stringify({ time: seconds(), event: 'subscribe', channel: name, payload: targets(name) }));
          }
          return;
        }
        if (msg.event === 'ping' && channel === 'crossex.pong') {
          awaitingPong = false;
          return;
        }
        if (msg.event !== 'subscribe' || typeof channel !== 'string' || !channels.includes(channel)) return fail();
        // Both data and acknowledgements use event=subscribe. Only complete
        // symbol arrays acknowledge a subscription, never an individual fill.
        if (Array.isArray(payload)) {
          if (payload.length !== targets(channel).length || !targets(channel).every(s => payload.includes(s))) return fail();
          subscribed.add(channel);
          if (!ready && subscribed.size === channels.length) {
            clearTimeout(deadline);
            heartbeat = setInterval(ping, 2000);
            ready = true;
            resolve(session);
          }
          return;
        }
        if (!isRecord(payload) || payload.user_id !== uid || (channel !== 'asset' &&
          (typeof payload.symbol !== 'string' || !symbols.includes(payload.symbol)))) return fail();
        if (typeof payload.reduce_only === 'boolean') payload.reduce_only = String(payload.reduce_only);
        notify(channel, payload, typeof msg.time_ms === 'number' ? msg.time_ms : 0);
      } catch { fail(); }
    };
  });
}

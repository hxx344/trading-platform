// Gate CrossEx private push. No trading commands or automatic reconnects: losing
// either channel invalidates the live maker and triggers REST reconciliation.
import { createHmac } from 'node:crypto';
import { isRecord } from '../live/http.ts';
import type { Credentials } from './types.ts';

const ENDPOINT = 'wss://api.gateio.ws/ws/crossex';
const channels = ['order', 'usertrades'];
const seconds = () => Math.floor(Date.now() / 1000);

export function subscribePrivate({ key, secret }: Credentials, uid: string, symbols: string[],
  notify: (data: unknown, trade: boolean) => void, lost: () => void,
  socket: (url: string) => WebSocket = url => new WebSocket(url)): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const error = new Error('CrossEx 私有委托和成交通道未就绪，请检查网络、读取权限与时间');
    let ws: WebSocket;
    try { ws = socket(ENDPOINT); } catch { reject(error); return; }
    let closed = false, loggedIn = false, ready = false, awaitingPong = false;
    const subscribed = new Set<string>();
    const deadline = setTimeout(fail, 4000);
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      clearInterval(heartbeat);
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
      try { ws.close(); } catch { /* Already disconnected. */ }
    }
    function fail() {
      if (closed) return;
      close();
      if (ready) lost();
      else reject(error);
    }
    function ping() {
      if (closed) return;
      if (awaitingPong) return fail();
      awaitingPong = true;
      try { ws.send(JSON.stringify({ time: seconds(), event: 'ping', channel: 'crossex.ping' })); }
      catch { fail(); }
    }

    ws.onclose = ws.onerror = fail;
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
        if (!isRecord(msg) || !isRecord(msg.result) || msg.result.code !== '100000') return fail();
        const { channel, payload } = msg;
        if (!loggedIn) {
          if (msg.event !== 'login' || !isRecord(payload) || typeof payload.conn_id !== 'string' || !payload.conn_id
            || (payload.user_id != null && payload.user_id !== uid)) return fail();
          loggedIn = true;
          for (const name of channels) {
            ws.send(JSON.stringify({ time: seconds(), event: 'subscribe', channel: name, payload: symbols }));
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
          if (payload.length !== symbols.length || !symbols.every(s => payload.includes(s))) return fail();
          subscribed.add(channel);
          if (!ready && subscribed.size === channels.length) {
            clearTimeout(deadline);
            heartbeat = setInterval(ping, 2000);
            ready = true;
            resolve(close);
          }
          return;
        }
        if (!isRecord(payload) || payload.user_id !== uid || typeof payload.symbol !== 'string'
          || !symbols.includes(payload.symbol)) return fail();
        if (typeof payload.reduce_only === 'boolean') payload.reduce_only = String(payload.reduce_only);
        notify(payload, channel === 'usertrades');
      } catch { fail(); }
    };
  });
}

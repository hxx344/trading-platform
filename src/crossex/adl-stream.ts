import type { Runtime } from './execution.ts';
import type { AdlView } from './types.ts';
import type { PrivateSocket } from './private-stream.ts';
import { pairKey } from './pair.ts';

// The independent order subscription can wake verification, but cannot send orders.
// The existing REST monitor drives retries, so a broken socket never stalls a poll.
export function adlStream(rt: Runtime, receive: (row: Record<string, unknown>) => void) {
  type Session = {
    key: string;
    controller: AbortController;
    socket?: Pick<PrivateSocket, 'close' | 'alive' | 'uid'>;
  };
  let session: Session | undefined, retryAt = 0, failures = 0, generation = '';
  function scope() {
    const s = rt.book.state, arm = s.adl?.arm;
    if (rt.stopping() || rt.book.blocked || !arm || !s.binding || !s.activePair ||
        arm.job !== s.job?.id || arm.pair !== pairKey(s.activePair)) return '';
    return JSON.stringify([s.bindingVersion, s.binding.uid, arm.job, arm.pair, arm.since]);
  }
  function close() {
    const old = session;
    session = undefined;
    old?.controller.abort();
    old?.socket?.close();
  }
  function sync() {
    const key = scope();
    if (key !== generation) {
      close();
      generation = key;
      retryAt = failures = 0;
    }
    if (!key || session || rt.now() < retryAt) return;
    const current: Session = { key, controller: new AbortController() };
    session = current;
    const { binding, activePair: pair } = rt.book.state;
    const symbols = [pair!.legA.symbol, pair!.legB.symbol];
    const valid = () => session === current && current.key === scope();
    function lost() {
      if (session !== current) return;
      close();
      retryAt = rt.now() + Math.min(30_000, 3000 * 2 ** Math.min(failures++, 4));
    }
    async function connect() {
      const client = rt.client();
      if (!client.openAdl) return lost();
      const socket = await client.openAdl(symbols, row => {
        if (!valid() || row.user_id !== binding!.uid || row.attribute !== 'ADL' ||
            typeof row.symbol !== 'string' || !symbols.includes(row.symbol)) return;
        receive(row);
        if (!valid() && session === current) close();
      }, lost, current.controller.signal);
      if (!valid() || !socket.alive || socket.uid !== binding!.uid) {
        socket.close();
        lost();
        return;
      }
      current.socket = socket;
      failures = 0;
    }
    void connect().catch(lost);
  }
  function status(): AdlView['stream'] {
    const key = scope();
    if (!key) return 'off';
    if (session?.key !== key) return 'fallback';
    if (!session.socket) return 'connecting';
    return session.socket.alive ? 'live' : 'fallback';
  }
  return { sync, close, status };
}

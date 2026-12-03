import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { readComponentBuild } from '../component-build.ts';
import { createMarketClient, marketHealth } from './ipc.ts';
import { OBSERVER_PROTOCOL } from './observer-protocol.ts';

async function waitVarIdle(socket: string): Promise<void> {
  const client = createMarketClient(socket);
  const signal = AbortSignal.timeout(3_000);
  try {
    while (!signal.aborted) {
      const state = await client.call<{ protocol?: number; active?: boolean }>('varScreener.capability', null, signal);
      if (state?.protocol !== OBSERVER_PROTOCOL || typeof state.active !== 'boolean') break;
      if (!state.active) return;
      await pause(100, undefined, { signal });
    }
    throw new Error('无法确认 Var 采集已停止');
  } finally { client.close(); }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { socket: { type: 'string' }, root: { type: 'string' }, 'var-idle': { type: 'boolean' } } });
    if (!values.socket) throw new Error('需要 --socket');
    if (values['var-idle']) await waitVarIdle(values.socket);
    else {
      if (!values.root) throw new Error('需要 --root');
      const status = await marketHealth(values.socket) as { protocol: number; build: string };
      if (status.protocol !== 1 || status.build !== readComponentBuild(values.root, 'market')) throw new Error('行情组件尚未切到目标版本');
    }
  } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : '行情探测失败'}\n`); process.exitCode = 1; }
}

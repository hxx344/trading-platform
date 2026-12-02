// Var 标的筛选本地替身预览（docs/var-screener.md）：只启模拟执行器与替身 Var 采集器，不连真实网络。
//   pnpm build:web; node scripts/dev-var-screener.ts [--port 4735]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { varScreenerLoop, varScreenerViews, type VarScreenerHolder } from '../src/service/var-screener.ts';
import { fakeVarScreener } from '../test/var-screener-fake.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4735' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-var-screener-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, nativeSpreads: true, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

const holder: VarScreenerHolder = { feed: null };
const run = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: ['transfers'],
  views: { varScreener: varScreenerViews(holder) },
  startedMessage: `Var 标的筛选预览（替身数据）已启动，数据目录 ${dir}`,
  background: context => [varScreenerLoop(holder, fakeVarScreener(), context)],
});

let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/var-screener\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
rmSync(dir, { recursive: true, force: true });

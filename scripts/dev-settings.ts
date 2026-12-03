// A local preview of the settings page's module switches (docs/module-switch.md). The root helper is stood in for
// here: a switch is planned by the real module-switch.ts on a config kept in memory, refused by the real guard while a
// module is "busy" (CrossEx always is in this preview), and answered in the helper's phases a second or two apart.
// Nothing is written outside a throwaway data directory and nothing goes to the network.
//   pnpm build:web; node scripts/dev-settings.ts [--port 4736]
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openStore } from '../src/store.ts';
import { createExecutor } from '../src/executor.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { runExecutor } from '../src/runtime.ts';
import { demoHttp } from './demo-http.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { parseImportBody, type ImportResult } from '../src/service/import-handoff.ts';
import { guardModuleSwitch } from '../src/service/module-guard.ts';
import { changesText, moduleStates, planModuleSwitch, type Json } from '../src/service/module-switch.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4736' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-settings-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!executor.acquire()) throw new Error('写入租约被占用');

// Oil, monitor, asset and CrossEx set up (asset switched off), options and Ondo never imported.
let config: Json = { secretsFile: '/etc/trading-platform/secrets.json', pairs: [], oil: {}, monitor: {}, asset: {}, crossex: {}, disabledModules: ['asset'] };
let result: ImportResult | null = null;
const submit = (body: unknown): { id: string; at: number } => {
  guardModuleSwitch(body, moduleStates(config), { crossex: () => ['仍有活动或待核实委托'] });
  const parsed = parseImportBody(body);
  const id = randomUUID(), at = Date.now();
  const answer = (phase: ImportResult['phase'], message: string, more: Partial<ImportResult> = {}) => { result = { id, action: parsed.action, at: Date.now(), phase, message, ...more }; };
  if (parsed.action !== 'modules') { answer('failed', '本预览没有工作台可读，只演示模块开关'); return { id, at }; }
  const plan = planModuleSwitch(config, parsed.modules ?? {});
  const what = changesText(plan.changes);
  answer('running', '正在读取配置');
  setTimeout(() => answer('restarting', `已写入配置（${what}），正在重启服务`), 1_000);
  setTimeout(() => { config = plan.config; answer('done', `已${what}，服务已重启`, { modules: moduleStates(config) }); }, 3_000);
  return { id, at };
};

const run = runExecutor({
  executor, store, dir, port, app, passes: [],
  ...demoHttp(executor, { views: { status: () => ({ modules: moduleStates(config) }) } }),
  imports: { submit, latest: () => result },
  startedMessage: `设置页预览（模块开关，替身导入助手）已启动，数据目录 ${dir}`,
});
let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/settings\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
rmSync(dir, { recursive: true, force: true });

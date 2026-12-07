// A local, network-free preview of the dependency incident timeline (docs/observability.md 2.1). Seeded episodes cover
// a blip, a long outage, delivery retry/unknown states, a recovery awaiting handoff and a restart's unsampled stretch.
//   pnpm build:web; node scripts/dev-dependency-history.ts [--port 4745]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutorServer } from '../test/executor-http-fixture.ts';
import { createHarness } from '../test/harness.ts';
import { openDependencyHistory, type Delivery } from '../src/service/dependency-history.ts';
import { loadWebApp } from '../src/web-assets.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4745' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-dependency-history-'));
const file = join(dir, 'dependency-history.sqlite');
const clock = { now: Date.now() - 3 * 3_600_000 };
const deliveries = new Map<number, Delivery>([
  [1, { sentAt: clock.now + 40 * 60_000, attempts: 0, lastError: null, nextAt: 0 }],
  [2, { sentAt: null, attempts: 2, lastError: '飞书返回 HTTP 500（替身）', nextAt: clock.now + 4 * 3_600_000 }],
  [4, { sentAt: null, attempts: 0, lastError: null, nextAt: clock.now + 4 * 3_600_000 }],
]);
const open = () => openDependencyHistory({ file, now: () => clock.now, delivery: ids => new Map(ids.flatMap(id => deliveries.has(id) ? [[id, deliveries.get(id)!] as const] : [])) });

const first = open();
first.recorder.problem('feed:binance', '永续行情断流', 'binance', '数据过期，最后一条消息在 20 秒前', clock.now, clock.now);
first.recorder.healthy('feed:binance', clock.now + 20_000);
first.recorder.closed('feed:binance', clock.now + 20_000, 'handoff');
clock.now += 5 * 60_000;
first.recorder.problem('market', '行情服务不可用', '公开行情进程（trading-platform-market）', '无法连接：connect ECONNREFUSED（替身）', clock.now, clock.now);
first.recorder.notice('market', 'alert', clock.now, 1);
clock.now += 35 * 60_000;
first.recorder.healthy('market', clock.now);
first.recorder.notice('market', 'recovery', clock.now, 2);
first.recorder.closed('market', clock.now, 'handoff');
clock.now += 20 * 60_000;
first.recorder.problem('stream:***9a7b', 'ASTER 用户推送断开', '账户 ***9a7b', 'socket hang up（替身）', clock.now, clock.now);
first.recorder.notice('stream:***9a7b', 'alert', clock.now, 3);
first.recorder.flush(clock.now);
first.close();

clock.now += 30 * 60_000;
const history = open();
history.recorder.healthy('stream:***9a7b', clock.now + 10_000);
clock.now += 20 * 60_000;
history.recorder.problem('control', '页面控制面不可用', '控制面进程（trading-platform-control，端口 4700）', '无法连接：fetch failed（替身）', clock.now, clock.now);
history.recorder.notice('control', 'alert', clock.now, 4);
history.recorder.flush(clock.now);
clock.now += 10 * 60_000;
history.recorder.healthy('control', clock.now);
history.recorder.flush(clock.now);

const harness = createHarness();
// Loopback-only fixture token, never used by the installed service.
const accessToken = 'dependency-history-preview';
const server = createExecutorServer({
  executor: harness.ex, accessToken, app: loadWebApp(), log() {},
  views: {
    status: () => ({
      health: { now: Date.now(), startedAt: clock.now, generation: 1, retired: false, schemaVersion: 1, walBytes: 0, walLimitBytes: 64 * 2 ** 20,
        writes: { transactions: 0, busy: 0, maxWaitMs: 0, maxHoldMs: 0, waitBuckets: [], waitBucketsMs: [] }, loops: [] },
      samples: { available: true, error: null },
    }),
    dependencyHistory: query => history.query(query),
  },
});
await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
process.stdout.write(`登录链接：http://127.0.0.1:${port}/login?token=${accessToken}\n登录后打开：http://127.0.0.1:${port}/#/status\n按 Ctrl+C 停止（临时数据目录随之删除）\n`);
let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  history.close();
  harness.dispose();
  rmSync(dir, { recursive: true, force: true });
}
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });

// Local preview of the read-only rollback report in the update dialog (docs/update.md《回退兼容性预览》).
// The update helper is a fixture; the preview itself uses the production rule evaluator and only throwaway files.
//   pnpm build:web; node scripts/dev-rollback-preview.ts [--port 4788]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openStore } from '../src/store.ts';
import { createExecutor } from '../src/executor.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { runExecutor } from '../src/runtime.ts';
import { createRollbackPreviewView } from '../src/service/rollback-preview.ts';
import type { UpdateView } from '../src/service/update-types.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4788' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-rollback-preview-'));
const configPath = join(dir, 'config.json'), secretsPath = join(dir, 'secrets.json'), liveKeysFile = join(dir, 'live-keys.json');
writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.202.0' }));
writeFileSync(configPath, JSON.stringify({ secretsFile: secretsPath, pairs: [] }));
writeFileSync(secretsPath, JSON.stringify({ feishu: { webhook: 'fixture-not-a-real-webhook' } }));
writeFileSync(liveKeysFile, JSON.stringify({ entropy_scalp: { address: 'fixture-address', privateKey: 'fixture-private-key', master: 'fixture-master' } }));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!executor.acquire()) throw new Error('写入租约被占用');
const update: UpdateView = {
  current: { version: 'v0.202.0', commit: null, packaged: false },
  latest: { version: 'v0.202.0', name: 'v0.202.0', notes: '', publishedAt: null, url: 'https://example.invalid/' },
  checkedAt: Date.now(), checking: false, error: null, retryAt: null, manualAt: 0, available: false,
  enabled: true, pending: null, job: null,
};
const rollbackPreview = createRollbackPreviewView({
  root: dir, configPath, dataDir: dir, liveKeysFile, nativeConfigured: () => false,
  // Deliberately unavailable in this fixture so the four verdict categories can be checked in one report.
  scalpView: async () => null,
});
const run = runExecutor({
  executor, store, dir, port, app, passes: [],
  ...demoHttp(executor, { views: {
    update: { status: () => update, check: async () => update, apply: () => update }, rollbackPreview,
  } }),
  startedMessage: `系统更新对话框的回退兼容性预览已启动，数据目录 ${dir}`,
});
let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/\n在侧栏打开「系统更新」，目标版本输入 v0.164.0。\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
rmSync(dir, { recursive: true, force: true });

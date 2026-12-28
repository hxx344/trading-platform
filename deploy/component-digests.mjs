// Fingerprint the sources actually run by each installed unit. Node strips TS type imports before the resolver sees them.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(process.argv[2]);
const packagePath = file => relative(root, file).split(sep).join('/');
const imports = new Map();
const entries = {
  executor: 'src/service/main.ts',
  control: 'src/control/main.ts',
  market: 'src/market/main.ts',
  dex: 'src/dex/main.ts',
  'mev-worker': 'src/mev-worker/main.ts',
};
const hooks = registerHooks({ resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  if (resolved.url.startsWith('file:')) {
    const child = packagePath(fileURLToPath(resolved.url));
    if (!child.startsWith('src/')) throw new Error('组件运行依赖不在程序包 src 中：' + child);
    const parent = context.parentURL?.startsWith('file:') ? packagePath(fileURLToPath(context.parentURL)) : undefined;
    if (!imports.has(parent)) imports.set(parent, new Set());
    imports.get(parent).add(child);
  }
  return resolved;
} });
for (const entry of Object.values(entries)) await import(pathToFileURL(join(root, entry)));
hooks.deregister();

// These imports provide the in-process readers for a checkout or simulation. In the installed executor those
// call sites always receive the market IPC implementation. Any other importer still adds the file and its children.
const localReaders = new Map([
  ['src/service/monitor.ts', ['src/chain-arb/read.ts']],
  ['src/service/options-iv.ts', ['src/market/deribit-iv-data.ts']],
  ['src/monitor/anthropic.ts', ['src/monitor/market-readers.ts']],
  ['src/monitor/hynix.ts', ['src/monitor/market-readers.ts']],
  ['src/monitor/oil.ts', ['src/monitor/market-readers.ts']],
  ['src/monitor/perpetual.ts', ['src/monitor/perpetual-feed.ts', 'src/vendor/perpetual-depth.mjs',
    'src/vendor/perpetual-price-reader.mjs', 'src/vendor/perpetual-funding-reader.mjs', 'src/vendor/perpetual-fundamentals.mjs']],
  ['src/vendor/perpetual-price-history-service.mjs', ['src/vendor/perpetual-price-reader.mjs']],
  ['src/vendor/perpetual-funding-history-service.mjs', ['src/vendor/perpetual-funding-reader.mjs']],
  ['src/vendor/perpetual-quality-service.mjs', ['src/vendor/perpetual-fundamentals.mjs']],
]);
function reachable(entry, installedExecutor = false) {
  const files = new Set([entry]);
  for (const parent of files) {
    for (const child of imports.get(parent) ?? []) {
      if (!installedExecutor || !localReaders.get(parent)?.includes(child)) files.add(child);
    }
  }
  return files;
}
const executor = reachable(entries.executor, true), control = reachable(entries.control), market = reachable(entries.market), dex = reachable(entries.dex), mevWorker = reachable(entries['mev-worker']);
// The DEX spread runs in its own service (docs/dexspread.md 11.3). An executor import of its engine would silently put the
// engine back into the executor's fingerprint and restart ASTER on every DEX-only release; refuse to package that.
const leaked = [...executor].filter(path => path.startsWith('src/varlighter/'));
if (leaked.length) throw new Error('执行面不得导入 DEX 价差引擎：' + leaked.join(', '));
// The standalone MEV Worker runtime runs on the remote Ethereum node host (docs/mev.md). The main executor only shares
// protocol/auth types with it and must never pull the worker server/main/config into its own restart fingerprint.
const leakedWorker = [...executor].filter(path => path.startsWith('src/mev-worker/') && !['src/mev-worker/auth.ts', 'src/mev-worker/protocol.ts'].includes(path));
if (leakedWorker.length) throw new Error('执行面不得导入独立 MEV Worker 运行时：' + leakedWorker.join(', '));
// Helpers run at import/installation time. The import handoff and service submitter are runtime dependencies.
const helperOnly = new Set(['update-helper', 'take-handoff', 'watch-config', 'mev-setup', 'import-helper', 'import-helper-channel', 'import-workbench', 'import-shared',
  'import-modules', 'import-options', 'import-monitor-alerts',
  'import-monitor-variational', 'import-monitor-paper', 'import-perpetual-settings', 'workbench-source'].map(name => 'src/service/' + name + '.ts'));
helperOnly.add('src/market/probe.ts');
helperOnly.add('src/dex/probe.ts');
helperOnly.add('src/dex/move-db.ts');
// Run by install.sh as root from the target release; the DEX service never imports it.
helperOnly.add('src/dex/keys-setup.ts');
helperOnly.add('src/service/crowdsec-collector.ts');
for (const entry of readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || /\.d\.(?:ts|mts|cts)$/.test(entry.name)) continue;
  const path = packagePath(join(entry.parentPath, entry.name));
  if (path.startsWith('src/control/') || [
    'src/web-assets.ts', 'src/service/update.ts', 'src/service/update-handoff.ts', 'src/service/update-types.ts',
    'src/service/update-manifest.ts', 'src/service/update-request.ts',
  ].includes(path)) control.add(path);
  // Preserve the conservative executor default for sources whose runtime owner is unknown.
  // Engine sources nobody imports at the moment still belong to the DEX service, never to the executor.
  else if ((path.startsWith('src/varlighter/') || path.startsWith('src/dex/')) && !executor.has(path)) { if (!helperOnly.has(path)) dex.add(path); }
  else if (path.startsWith('src/mev-worker/') && !executor.has(path)) { if (!helperOnly.has(path)) mevWorker.add(path); }
  else if (!market.has(path) && !dex.has(path) && !mevWorker.has(path) && !helperOnly.has(path)) executor.add(path);
}
executor.add('scripts/variational-balance.py');
executor.add('scripts/variational-request.py');
if (market.has('src/monitor/variational-transport.ts')) market.add('scripts/variational-request.py');
if (dex.has('src/monitor/variational-transport.ts')) dex.add('scripts/variational-request.py');
for (const file of ['src/core/lighter-signer/SHA256SUMS', 'src/core/lighter-signer/lighter-signer.wasm', 'src/core/lighter-signer/wasm_exec.js']) {
  if (executor.has('src/core/lighter-signer.ts')) executor.add(file);
  if (dex.has('src/core/lighter-signer.ts')) dex.add(file);
}
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const runtime = ['name', 'type', 'main', 'imports', 'exports', 'dependencies', 'optionalDependencies', 'engines'].map(key => [key, pkg[key]]);
for (const [name, files] of Object.entries({ control, executor, market, dex, 'mev-worker': mevWorker })) {
  const hash = createHash('sha256').update(JSON.stringify(runtime) + '\n');
  for (const path of [...files].sort()) {
    hash.update(path + '\0').update(createHash('sha256').update(readFileSync(join(root, path))).digest());
  }
  writeFileSync(join(root, '.' + name + '-sha256'), hash.digest('hex') + '\n');
}

// Only package.sh supplies an output path. Use the exact files going into this archive, including unit templates.
if (process.argv[3]) {
  const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
  const services = {};
  for (const name of ['executor', 'control', 'market', 'dex']) {
    const unit = name === 'executor' ? 'trading-platform.service' : `trading-platform-${name}.service`;
    services[name] = {
      code: readFileSync(join(root, `.${name}-sha256`), 'utf8').trim(),
      unit: sha(join(root, 'deploy', unit)),
    };
  }
  writeFileSync(join(root, '.installer-sha256'), sha(new URL('./install.sh', import.meta.url)) + '\n');
  writeFileSync(process.argv[3], JSON.stringify({ schema: 1, version: 'v' + pkg.version, services }) + '\n');
}

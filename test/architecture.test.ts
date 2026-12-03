import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cycleEdges, readDependencies, readSourceGraph, runtimeGraph } from './architecture-graph.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = readSourceGraph(root);
const runtime = runtimeGraph(source);

// Directories contain both libraries and composition roots: the live canary wires an executor and a store.
const foundation = new Set([
  'src/decimal.ts', 'src/any-signal.mjs', 'src/data-dir.ts', 'src/crash-guard.ts', 'src/redact-diagnostic.ts',
  'src/component-build.ts', 'src/candle-blocks.ts', 'src/candle-blocks-server.ts', 'src/service/handoff-file.ts', 'src/until-aborted.ts',
]);
const contracts = new Set(['src/connector.ts', 'src/contracts.ts', 'src/adl-contracts.ts', 'src/market/protocol.ts', 'src/dex/protocol.ts', 'src/native-contracts.ts', 'src/trade-request.ts']);
const execution = new Set(['src/legs/executor.ts', 'src/store.ts', 'src/barrels.ts', 'src/four-leg-fill.ts']);

function layer(file: string): number {
  if (foundation.has(file) || file.startsWith('src/core/')) return 0;
  if (file.startsWith('src/dual-leg/')) return 1; // Shared market and position readers sit below execution and business code.
  if (contracts.has(file) || file.startsWith('src/vendor/') || (file.startsWith('src/live/') && file !== 'src/live/canary.ts')) return 1;
  if (file === 'src/legs/legacy-pair-records.ts') return 3; // Only the facade decodes historical business markers.
  if (execution.has(file) || file.startsWith('src/legs/')) return 2;
  return 3; // Business modules and process wiring. A newly added business directory is covered automatically.
}

function upwardEdges(graph: ReadonlyMap<string, Set<string>>): Set<string> {
  const result = new Set<string>();
  for (const [from, targets] of graph) {
    for (const to of targets) {
      if (layer(from) < layer(to)) result.add(from + ' -> ' + to);
    }
  }
  return result;
}

function checkBaseline(actual: Iterable<string>, existing: readonly string[]) {
  assert.deepEqual([...actual].sort(), [...existing].sort(), '核对具体引用及原因；解除的例外须同时从基线删除');
}

test('架构基线：既有循环的具体文件边，含旧循环内的新增引用', () => {
  checkBaseline(cycleEdges(runtime), []);
});

test('架构基线：基础设施、交易所接入和通用执行代码的运行时依赖方向', () => {
  for (const file of [...foundation, ...contracts, ...execution]) assert.ok(source.has(file), '更新已迁移文件的层级：' + file);
  checkBaseline(upwardEdges(runtime), []);
});

test('执行器装配入口为生产、模拟和 canary 提供同一套业务政策', () => {
  assert.equal(layer('src/legs/executor.ts'), 2);
  assert.equal(layer('src/executor.ts'), 3);
  checkBaseline(runtime.get('src/executor.ts')!, [
    'src/contracts.ts', 'src/legs/executor.ts', 'src/legs/pair-policy.ts', 'src/legs/legacy-pair-records.ts', 'src/legs/single-flight.ts',
    'src/oil/execution-policy.ts', 'src/hynix/execution-policy.ts', 'src/goldoil/held.ts',
    'src/native-spread/executor-runtime.ts', 'src/native-spread/order-policy.ts',
    'src/aster/execution-runtime.ts',
  ]);
  for (const entry of ['src/service/main.ts', 'src/main.ts', 'src/live/canary.ts']) {
    assert.ok(runtime.get(entry)?.has('src/executor.ts'), entry);
  }
});

test('执行服务的 HTTP、运行循环和清单装配只加载公用能力', () => {
  const sharedModuleFiles = new Set(['src/service/module-config.ts', 'src/service/module-switch.ts']);
  const domainExecution = new Set(['src/executor.ts', 'src/transfer.ts', 'src/adl.ts', 'src/positions.ts']);
  const boundaryEntries = ['src/http.ts', 'src/runtime.ts', 'src/service/executor-modules.ts', 'src/module-routes.ts'];
  for (const entry of boundaryEntries) {
    const reachable = new Set([entry]);
    for (const file of reachable) for (const target of runtime.get(file) ?? []) reachable.add(target);
    const unexpected = [...reachable].filter(file => file !== entry && (domainExecution.has(file) ||
      (/^src\/[^/]+\//.test(file) && !/^src\/(core|live|vendor)\//.test(file) && !sharedModuleFiles.has(file))));
    assert.deepEqual(unexpected, [], entry);
  }
});

test('发布基线：Worker 和 Python 的独立入口与实际路径', () => {
  const entries: string[] = [], indirect: string[] = [];
  for (const [from, deps] of source) {
    for (const to of deps.programs) {
      assert.ok(statSync(join(root, to)).isFile(), from + ' -> ' + to);
      entries.push(from + ' -> ' + to);
    }
    for (const arg of deps.indirectWorkers) indirect.push(from + ' -> new Worker(' + arg + ')');
  }
  checkBaseline(entries, [
    'src/asset/sources/variational-python.ts -> scripts/variational-balance.py', // Executor's balance reader.
    'src/monitor/variational-transport.ts -> scripts/variational-request.py', // Var transport, shared by installed readers.
    ...['history', 'arb-history', 'scalp', 'replay'].map(name => 'src/varlighter/engine.ts -> src/varlighter/' + name + '-worker.ts'),
    'src/varlighter/lead-streams.ts -> src/varlighter/lead-worker.ts',
    'src/varlighter/lead-runtime-worker.ts -> src/varlighter/lead-runtime-worker.ts', // New thread, same source.
    'src/varlighter/recorder.ts -> src/varlighter/tick-worker.ts',
  ]);
  // runReplay receives the scalp/replay URLs listed above. A new computed worker site needs its own ownership check.
  checkBaseline(indirect, ['src/varlighter/engine.ts -> new Worker(file)']);
});

test('更新助手和安装探针可独立加载交接代码', () => {
  for (const entry of ['src/service/update-helper.ts', 'src/control/probe.ts']) {
    const reachable = new Set([entry]);
    for (const file of reachable) for (const dependency of runtime.get(file) ?? []) reachable.add(dependency);
    assert.ok(reachable.has('src/service/update-handoff.ts'), entry);
    assert.ok(!reachable.has('src/service/update.ts'), entry);
    if (entry === 'src/service/update-helper.ts') assert.ok(!reachable.has('src/contracts.ts'), entry);
  }
});

test('工作台导入的提交、只读校验与 root 认领各有独立运行入口', () => {
  const protocol = 'src/service/import-handoff.ts', submit = 'src/service/import-channel.ts';
  const claim = 'src/service/import-helper-channel.ts', take = 'src/service/take-handoff.ts';
  const entries = [
    ['src/service/main.ts', [submit, 'src/service/executor-modules.ts'], [claim, take]],
    ['src/service/module-guard.ts', [], [submit, claim, take]],
    ['src/service/import-workbench.ts', [], [submit, claim, take]],
    ['src/service/import-helper.ts', [claim, take, 'src/service/module-config.ts'], [
      submit, 'src/service/executor-modules.ts', 'src/service/observer-modules.ts', 'src/service/var-screener.ts', 'src/service/news.ts',
    ]],
  ] as const;
  for (const [entry, present, absent] of entries) {
    const reachable = new Set<string>([entry]);
    for (const file of reachable) for (const dependency of runtime.get(file) ?? []) reachable.add(dependency);
    for (const file of [protocol, ...present]) assert.ok(reachable.has(file), entry + ' -> ' + file);
    for (const file of absent) assert.ok(!reachable.has(file), entry + ' -> ' + file);
  }
});

function runtimeEdges(from: string, to: string): string[] {
  const edges: string[] = [];
  for (const [file, targets] of runtime) {
    if (file.startsWith(from)) for (const target of targets) if (target.startsWith(to)) edges.push(file + ' -> ' + target);
  }
  return edges;
}

test('跨模块引用：资产账本查询、链上套利的资产端接口、期权行情回退和 ASTER 套接字类型', () => {
  const reachable = (entry: string) => {
    const seen = new Set([entry]);
    for (const file of seen) for (const dependency of runtime.get(file) ?? []) seen.add(dependency);
    return seen;
  };
  // The synchronizer reads the ledger through ledger-read.ts. The store keeps the lock, the credentials and the snapshot writes.
  assert.ok(runtime.get('src/asset/sync.ts')!.has('src/asset/ledger-read.ts'));
  assert.ok(!reachable('src/asset/ledger-read.ts').has('src/asset/store.ts'));
  assert.ok(!reachable('src/asset/sync.ts').has('src/asset/store.ts'));
  // Chain arbitrage declares the directory and deposit-proof sources. The asset store implements them and the service injects it.
  checkBaseline([...runtimeEdges('src/chain-arb/', 'src/asset/'), ...runtimeEdges('src/service/chain-arb', 'src/asset/')], []);
  assert.ok(![...reachable('src/service/chain-arb-ledger.ts')].some(file => file.startsWith('src/asset/')));
  checkBaseline([...runtimeEdges('src/options/', 'src/market/'), ...runtimeEdges('src/market/', 'src/options/')], [
    'src/options/client.ts -> src/market/options-data.ts', // Local public-data fallback without the market service.
    'src/market/options-data.ts -> src/options/listing.ts', // Shared Bybit pagination; it does not load the signed client.
  ]);
  assert.ok(!reachable('src/market/options-data.ts').has('src/options/client.ts'));
  // The account stream owns the listen key. The depth stream only shares the socket shape.
  assert.ok(source.get('src/aster/depth-stream.ts')!.types.has('src/aster/socket.ts'));
  const asterToService: string[] = [];
  for (const [file, deps] of source) {
    if (!file.startsWith('src/aster/')) continue;
    for (const target of [...deps.values, ...deps.dynamic, ...deps.types]) if (target.startsWith('src/service/')) asterToService.push(file + ' -> ' + target);
  }
  checkBaseline(asterToService, []);
});

test('扫描语义：声明级类型、内联类型、重导出、动态导入与跨线程入口', () => {
  const deps = readDependencies('src/core/a.ts', [
    "import type { A } from './decl.ts'; export type { A } from './decl.ts';",
    "type T = typeof import('./query.ts'); import type C = require('./decl.cts');",
    "import { type Only } from './inline.ts'; export { type Again } from './inline-export.ts';",
    "import { value, type Mixed } from './mixed.ts'; export * from './re-export.mjs'; import './side.js';",
    "const load = () => import('./lazy.ts'); const common = require('./common.cjs');",
    "new Worker(new URL('./a.ts', import.meta.url)); const url = new URL('./replay.ts', import.meta.url); new Worker(url);",
    "// import './comment.ts';",
    "const documentation = \"import('./example.ts')\";",
  ].join('\n'));
  checkBaseline(deps.values, ['inline.ts', 'inline-export.ts', 'mixed.ts', 're-export.mjs', 'side.js', 'common.cjs'].map(f => 'src/core/' + f));
  checkBaseline(deps.types, ['decl.ts', 'query.ts', 'decl.cts', 'inline.ts', 'inline-export.ts', 'mixed.ts'].map(f => 'src/core/' + f));
  checkBaseline(deps.dynamic, ['src/core/lazy.ts']);
  checkBaseline(deps.programs, ['src/core/a.ts', 'src/core/replay.ts']);
  checkBaseline(deps.indirectWorkers, ['url']);
  assert.throws(() => readDependencies('src/x.ts', 'import(somePath)'), /src\/x\.ts:1/);
});

test('守卫能发现动态回边、同组新增边、自环和基础文件对新业务的引用', () => {
  const graph = runtimeGraph(new Map([
    ['src/core/a.ts', readDependencies('src/core/a.ts', "import '../new/b.ts'; import type { T } from '../new/types.ts';")],
    ['src/dual-leg/reader.ts', readDependencies('src/dual-leg/reader.ts', "import '../new/b.ts';")],
    ['src/new/b.ts', readDependencies('src/new/b.ts', "export * from './c.ts'; import './b.ts';")],
    ['src/new/c.ts', readDependencies('src/new/c.ts', "void import('../core/a.ts'); import './b.ts';")],
  ]));
  checkBaseline(upwardEdges(graph), ['src/core/a.ts -> src/new/b.ts', 'src/dual-leg/reader.ts -> src/new/b.ts']);
  checkBaseline(cycleEdges(graph), ['src/core/a.ts -> src/new/b.ts', 'src/new/b.ts -> src/new/c.ts',
    'src/new/c.ts -> src/core/a.ts', 'src/new/c.ts -> src/new/b.ts', 'src/new/b.ts -> src/new/b.ts']);
});

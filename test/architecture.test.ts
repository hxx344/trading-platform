import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { approvedEntries, moduleEntries } from './module-boundaries.ts';
import { cycleEdges, readDependencies, readSourceGraph, runtimeGraph } from './architecture-graph.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = readSourceGraph(root);
const runtime = runtimeGraph(source);

// Directories contain both libraries and composition roots: the live canary wires an executor and a store.
const foundation = new Set([
  'src/decimal.ts', 'src/any-signal.mjs', 'src/data-dir.ts', 'src/crash-guard.ts', 'src/redact-diagnostic.ts',
  'src/component-build.ts', 'src/candle-blocks.ts', 'src/candle-blocks-server.ts', 'src/service/handoff-file.ts', 'src/until-aborted.ts',
]);
const contracts = new Set(['src/connector.ts', 'src/contracts.ts', 'src/market/protocol.ts', 'src/dex/protocol.ts', 'src/native-contracts.ts', 'src/trade-request.ts']);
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

function parsed(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest);
}

function namedValueImports(file: ts.SourceFile): Map<string, { path: string; exported: string }> {
  const imports = new Map<string, { path: string; exported: string }>();
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteralLike(node.moduleSpecifier) || node.importClause?.isTypeOnly) continue;
    const names = node.importClause?.namedBindings;
    if (!names || !ts.isNamedImports(names)) continue;
    const path = posix.join(posix.dirname(file.fileName), node.moduleSpecifier.text);
    for (const item of names.elements) {
      if (!item.isTypeOnly) imports.set(item.name.text, { path, exported: item.propertyName?.text ?? item.name.text });
    }
  }
  return imports;
}

const facade = 'src/executor.ts';
const registry = 'src/execution-entry-modules.ts';
const entryContracts = 'src/execution-entry-contracts.ts';
const businessDeclarations = {
  oil: 'src/oil/execution-module.ts',
  hynix: 'src/hynix/execution-module.ts',
  goldoil: 'src/goldoil/execution-module.ts',
  native: 'src/native-spread/execution-module.ts',
} as const;

test('架构基线：既有循环的具体文件边，含旧循环内的新增引用', () => {
  checkBaseline(cycleEdges(runtime), []);
});

test('架构基线：基础设施、交易所接入和通用执行代码的运行时依赖方向', () => {
  for (const file of [...foundation, ...contracts, ...execution]) assert.ok(source.has(file), '更新已迁移文件的层级：' + file);
  checkBaseline(upwardEdges(runtime), []);
});

test('模块依赖：跨目录运行时入口逐项评审，删除失效例外', () => {
  checkBaseline(moduleEntries(runtime), approvedEntries);
  assert.deepEqual(moduleEntries(new Map([
    ['src/one/module.ts', new Set(['src/core/a.ts', 'src/two/new.ts', 'src/one/b.ts'])],
  ])), ['one -> two/new.ts']);
});

test('执行器入口只加载通用能力和声明目录，业务选择归属声明', () => {
  assert.equal(layer('src/legs/executor.ts'), 2);
  assert.equal(layer(facade), 3);
  checkBaseline(runtime.get(facade)!, [
    registry, 'src/legs/executor.ts', 'src/legs/legacy-pair-records.ts', 'src/legs/single-flight.ts',
  ]);
  checkBaseline(source.get(facade)!.types, [
    registry, entryContracts, 'src/legs/executor.ts', 'src/legs/pair-policy.ts', 'src/trade-request.ts',
  ]);
  checkBaseline(runtime.get(entryContracts)!, []);

  const businessTerms = new Set([
    ...Object.keys(businessDeclarations), 'nativeRules', 'checkHynixRebalance', 'goldoilHeld', 'nativeTradeRequestStatus',
    'native-start', 'native-stop',
  ]);
  const unexpected: string[] = [];
  function checkTerms(node: ts.Node) {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
        (businessTerms.has(node.text) || node.text.startsWith('/api/native-spread/'))) unexpected.push(node.text);
    ts.forEachChild(node, checkTerms);
  }
  checkTerms(parsed(facade));
  assert.deepEqual(unexpected, []);
});

test('执行器声明目录中四个市场各自绑定其业务模块', () => {
  const dependencies = runtime.get(registry);
  assert.ok(dependencies, registry);
  checkBaseline(dependencies, Object.values(businessDeclarations));
  const file = parsed(registry);
  const imports = namedValueImports(file);
  const factory = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'createExecutionEntryModules');
  assert.ok(factory && ts.isFunctionDeclaration(factory));
  const expression = factory.body?.statements.find(ts.isReturnStatement)?.expression;
  const declaration = expression && ts.isSatisfiesExpression(expression) ? expression.expression : expression;
  assert.ok(declaration && ts.isObjectLiteralExpression(declaration));
  assert.equal(declaration.properties.length, Object.keys(businessDeclarations).length);
  const registered = declaration.properties.map(item => {
    assert.ok(ts.isPropertyAssignment(item) && ts.isIdentifier(item.name));
    const value = ts.isCallExpression(item.initializer) ? item.initializer.expression : item.initializer;
    assert.ok(ts.isIdentifier(value));
    return [item.name.text, imports.get(value.text)?.path];
  });
  assert.deepEqual(Object.fromEntries(registered), businessDeclarations);
});

test('发布入口：生产、模拟和 canary 都通过共用执行器加载全部业务声明', () => {
  const declarations = new Set<string>([registry, ...Object.values(businessDeclarations)]);
  for (const [entry, callCount] of [['src/service/main.ts', 1], ['src/main.ts', 2], ['src/live/canary.ts', 1]] as const) {
    const file = parsed(entry);
    const names = new Set([...namedValueImports(file)].filter(([, item]) => item.path === facade && item.exported === 'createExecutor').map(([name]) => name));
    let actualCalls = 0;
    function countCalls(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.has(node.expression.text)) actualCalls++;
      ts.forEachChild(node, countCalls);
    }
    countCalls(file);
    assert.equal(actualCalls, callCount, entry);
    // A direct import is reserved for the two composition steps, so another entry cannot bypass the common catalogue.
    const reachable = new Set<string>([entry]);
    for (const from of reachable) {
      for (const target of runtime.get(from) ?? []) {
        if (declarations.has(target)) assert.equal(from, target === registry ? facade : registry, from + ' -> ' + target);
        reachable.add(target);
      }
    }
    for (const declaration of declarations) assert.ok(reachable.has(declaration), entry + ' -> ' + declaration);
  }
});

test('执行服务的 HTTP、运行循环和清单装配只加载公用能力', () => {
  const sharedModuleFiles = new Set(['src/service/module-config.ts', 'src/service/module-switch.ts']);
  const domainExecution = new Set([facade, registry]);
  const boundaryEntries = ['src/http.ts', 'src/runtime.ts', 'src/service/executor-modules.ts', 'src/module-routes.ts'];
  const unexpected = (graph: ReadonlyMap<string, Set<string>>, entry: string) => {
    const reachable = new Set([entry]);
    for (const file of reachable) for (const target of graph.get(file) ?? []) reachable.add(target);
    return [...reachable].filter(file => file !== entry && (domainExecution.has(file) ||
      (/^src\/[^/]+\//.test(file) && !/^src\/(core|live|vendor)\//.test(file) && !sharedModuleFiles.has(file))));
  };
  for (const entry of boundaryEntries) {
    assert.ok(runtime.has(entry), entry);
    assert.deepEqual(unexpected(runtime, entry), [], entry);
  }
  // v0.420.0: a projection used a value import solely to format a pair key.
  const fixture = new Map([
    ['src/http.ts', new Set(['src/read-projections.ts'])],
    ['src/read-projections.ts', new Set(['src/crossex/pair.ts'])],
  ]);
  assert.deepEqual(unexpected(fixture, 'src/http.ts'), ['src/crossex/pair.ts']);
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
    'src/varlighter/checkpoint-worker.ts -> src/varlighter/checkpoint-worker.ts', // PASSIVE checkpoint on a separate SQLite connection.
    'src/varlighter/warm-worker.ts -> src/varlighter/warm-worker.ts', // Read-only warm baseline & adaptive stats worker.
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

test('币种阶段读取合约规格时不加载专属行情组件，保持执行器可独立升级', () => {
  const entry = 'src/token-regime/clients.ts';
  assert.ok(runtime.has(entry));
  const files = new Set([entry]);
  for (const file of files) for (const dependency of runtime.get(file) ?? []) files.add(dependency);
  for (const reader of ['src/monitor/perpetual-feed.ts', 'src/vendor/perpetual-exchanges.mjs', 'src/vendor/perpetual-price-reader.mjs']) {
    assert.ok(!files.has(reader), entry + ' -> ' + reader);
  }
});

test('链上折价与超发监控不加载专属行情或 DEX 引擎组件，保持执行器边界清晰', () => {
  const entry = 'src/onchain-discount/clients.ts';
  assert.ok(runtime.has(entry));
  const files = new Set([entry]);
  for (const file of files) for (const dependency of runtime.get(file) ?? []) files.add(dependency);
  for (const file of files) {
    assert.ok(!file.startsWith('src/market/') && !file.startsWith('src/varlighter/') && !file.startsWith('src/dex/'), entry + ' -> ' + file);
  }
});

test('跨模块引用：资产账本查询、链上套利的资产端接口、期权行情回退和 ASTER 不依赖服务层', () => {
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
  // The ASTER connectors never reach into the service layer.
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

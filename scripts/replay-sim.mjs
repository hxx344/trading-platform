#!/usr/bin/env node
// Offline deterministic historical market replay & multi-strategy simulation CLI.
// Zero network access, zero live exchange calls.
//
// Usage:
//   node scripts/replay-sim.mjs --dataset builtin:oil-bz-cl-reversion --strategy dual-leg
//   node scripts/replay-sim.mjs --dataset ./path/to/rec.jsonl.gz --strategy native-spread --params '{"openSpreadBps":20,"latencyMs":80}' --out report.json
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBuiltinDataset, getBuiltinDatasets } from '../src/replay/builtins.ts';
import { runReplaySimulation } from '../src/replay/engine.ts';
import { parseRecordingBuffer } from '../src/replay/format.ts';
import { formatReplayReportCsv } from '../src/replay/http.ts';
import { createReplayStrategy, validateExecutionParams, validateStrategyParams } from '../src/replay/strategies.ts';
import { DEFAULT_EXECUTION_PARAMS } from '../src/replay/types.ts';

const EXECUTION_KEYS = new Set([
  'latencyMs',
  'makerFeeBps',
  'takerFeeBps',
  'slippageBps',
  'maxQuoteAgeMs',
  'maxWindowSkewMs',
  'initialCapitalUsd',
]);

const MAX_CLI_FILE_BYTES = 32 * 1024 * 1024;

function printHelp() {
  const builtins = getBuiltinDatasets().map(b => `  - ${b.info.id}  (${b.info.recommendedStrategy})  ${b.info.title}`).join('\n');
  process.stdout.write([
    '统一行情回放与多策略离线模拟 CLI（100% 离线确定性，不连接实盘）',
    '',
    '用法:',
    '  node scripts/replay-sim.mjs --dataset <path|builtin:id> --strategy <dual-leg|native-spread> [--params <json>] [--out <path>] [--json]',
    '  node scripts/replay-sim.mjs --list',
    '  node scripts/replay-sim.mjs --help',
    '',
    '参数:',
    '  --dataset <path|builtin:id>   内置基准场景 ID 或本地 .jsonl / .jsonl.gz 录制文件路径',
    '  --strategy <id>               策略适配器：dual-leg | native-spread（缺省时使用数据集推荐策略）',
    '  --params <json>               JSON 参数覆盖（支持顶层混写执行/策略参数，或 { execution, strategyParams }）',
    '  --out <path>                  保存完整报告到文件（.csv 导出成交明细，其余导出完整 JSON）',
    '  --json                        向 stdout 输出完整 JSON 报告',
    '  --list                        列出所有内置基准场景',
    '  --help, -h                    显示此帮助信息',
    '',
    '内置基准场景:',
    builtins,
    '',
  ].join('\n'));
}

function parseCliArgs(argv) {
  const opts = {
    dataset: null,
    strategy: null,
    params: null,
    out: null,
    json: false,
    list: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--dataset') {
      const next = argv[++i];
      if (!next) throw new Error('--dataset 缺少路径或 builtin:id 参数');
      opts.dataset = next;
    } else if (arg === '--strategy') {
      const next = argv[++i];
      if (next !== 'dual-leg' && next !== 'native-spread') {
        throw new Error('--strategy 仅支持 dual-leg 或 native-spread');
      }
      opts.strategy = next;
    } else if (arg === '--params') {
      const next = argv[++i];
      if (!next) throw new Error('--params 缺少 JSON 字符串');
      opts.params = next;
    } else if (arg === '--out') {
      const next = argv[++i];
      if (!next) throw new Error('--out 缺少输出路径');
      opts.out = next;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

function splitParamsJson(rawJson) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`--params 不是有效 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--params 必须是 JSON 对象');
  }
  const hasNested = Object.hasOwn(parsed, 'execution') || Object.hasOwn(parsed, 'strategyParams');
  if (hasNested) {
    return {
      execution: parsed.execution,
      strategyParams: parsed.strategyParams,
    };
  }
  const execution = {};
  const strategyParams = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (EXECUTION_KEYS.has(k)) execution[k] = v;
    else strategyParams[k] = v;
  }
  return { execution, strategyParams };
}

function loadCliDataset(spec) {
  if (spec.startsWith('builtin:')) {
    const found = getBuiltinDataset(spec);
    if (!found) throw new Error(`未找到内置基准场景：${spec}`);
    return {
      parsed: found.parsed,
      recommendedStrategy: found.info.recommendedStrategy,
      defaultExecution: found.info.defaultExecution,
    };
  }
  const abs = resolve(spec);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st) throw new Error(`找不到录制文件：${spec}`);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`拒绝读取符号链接或非普通文件：${spec}`);
  if (st.size > MAX_CLI_FILE_BYTES) throw new Error(`录制文件超过上限（${MAX_CLI_FILE_BYTES / (1024 * 1024)} MiB）`);
  const raw = readFileSync(abs);
  const fileName = basename(abs);
  const parsed = parseRecordingBuffer(raw, { datasetId: fileName, title: fileName });
  if (parsed.events.length === 0) throw new Error(`录制文件没有可回放的有效行情事件：${fileName}`);
  const inst = parsed.meta.instruments;
  const recommendedStrategy = inst.length >= 2 && inst[0].symbol === inst[1].symbol && inst[0].venue !== inst[1].venue
    ? 'native-spread'
    : 'dual-leg';
  return {
    parsed,
    recommendedStrategy,
    defaultExecution: DEFAULT_EXECUTION_PARAMS,
  };
}

function formatSummaryText(report) {
  const s = report.stats;
  const rejEntries = Object.entries(s.rejectionsByReason)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  return [
    `回放完成 [${report.status}]  run=${report.id}  耗时=${report.elapsedMs}ms`,
    `数据集:   ${report.datasetId} (${report.datasetTitle})`,
    `策略:     ${report.strategy}`,
    `输入指纹: ${report.inputHash}`,
    `事件处理: ${s.processedEvents}/${s.totalEvents}（损坏行=${s.malformedLines}, 重复丢弃=${s.duplicateDropped}, 乱序丢弃=${s.outOfOrderDropped}）`,
    `绩效摘要: 成交=${s.tradeCount} 笔 | 胜率=${s.winRate}% | 净利=${s.netPnlUsd.toFixed(4)} USD (${s.returnPct}%)`,
    `成本拆解: 毛利=${s.grossPnlUsd.toFixed(4)} USD | 手续费=${s.feeUsd.toFixed(4)} USD | 滑点=${s.slippageUsd.toFixed(4)} USD`,
    `风险指标: 最大回撤=${s.maxDrawdownPct}% (${s.maxDrawdownUsd.toFixed(4)} USD) | 夏普=${s.sharpeRatio} | 平均持仓=${Math.round(s.avgHoldMs / 1000)}s`,
    `拒单统计: 总计 ${s.totalRejections} 次${rejEntries ? ` (${rejEntries})` : ''}`,
    ...(report.abortReason ? [`中止说明: ${report.abortReason}`] : []),
    '',
  ].join('\n');
}

export async function runCli(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`参数错误：${error instanceof Error ? error.message : String(error)}\n使用 --help 查看用法。\n`);
    return 2;
  }

  if (opts.help) {
    printHelp();
    return 0;
  }

  if (opts.list) {
    const builtins = getBuiltinDatasets();
    for (const item of builtins) {
      process.stdout.write(`${item.info.id}\t${item.info.recommendedStrategy}\t${item.info.eventCount ?? 0} events\t${item.info.title}\n`);
    }
    return 0;
  }

  if (!opts.dataset) {
    process.stderr.write('参数错误：必须提供 --dataset <path|builtin:id>（可用 --list 查看内置场景）\n');
    return 2;
  }

  try {
    const loaded = loadCliDataset(opts.dataset);
    const strategyId = opts.strategy ?? loaded.recommendedStrategy;
    const overrides = opts.params ? splitParamsJson(opts.params) : { execution: undefined, strategyParams: undefined };
    const execution = validateExecutionParams(overrides.execution, loaded.defaultExecution);
    const strategyParams = validateStrategyParams(strategyId, overrides.strategyParams, loaded.parsed.meta.instruments);
    const strategy = createReplayStrategy(strategyId, strategyParams);

    const report = await runReplaySimulation({
      dataset: loaded.parsed,
      strategy,
      execution,
      strategyParams,
    });

    if (opts.out) {
      const outPath = resolve(opts.out);
      mkdirSync(dirname(outPath), { recursive: true });
      const content = outPath.toLowerCase().endsWith('.csv')
        ? formatReplayReportCsv(report)
        : `${JSON.stringify(report, null, 2)}\n`;
      writeFileSync(outPath, content, 'utf8');
    }

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatSummaryText(report));
    }
    return 0;
  } catch (error) {
    process.stderr.write(`回放执行失败：${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}

// CI performance audit, EWMA live duration merge, static drift analysis, and GitHub Issue / optional Feishu alerting.
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { UNIT_PATTERNS } from './test.ts';

export { UNIT_PATTERNS };

export const DEFAULT_BUDGETS = Object.freeze({
  normalWallWarnSec: 60,
  normalWallAlertSec: 75,
  baselineWarnPct: 25,
  baselineWarnMinDeltaSec: 12,
  baselineAlertPct: 40,
  baselineAlertMinDeltaSec: 18,
  testStepWarnSec: 42,
  testStepAlertSec: 52,
  testSkewWarn: 1.5,
  testSkewAlert: 1.8,
  browserTotalWarnSec: 55,
  browserTotalAlertSec: 68,
  installStepWarnSec: 30,
  installStepAlertSec: 40,
  watchStepWarnSec: 45,
  watchStepAlertSec: 58,
  checkTotalWarnSec: 50,
  checkTotalAlertSec: 65,
  queueWarnSec: 15,
  queueAlertSec: 30,
  planTotalWarnSec: 20,
  planTotalAlertSec: 35,
  systemdTotalWarnSec: 150,
  systemdTotalAlertSec: 185,
  signalTotalWarnSec: 300,
  signalTotalAlertSec: 360,
  staticMissingWarn: 15,
  staticStaleWarn: 10,
  staticSkewWarn: 1.35,
});

export const BROWSER_PATTERNS = ['web/browser/*.test.mjs'];
export const PERF_ISSUE_TITLE = '[CI 性能退化] 构建耗时超出预算';
export const PERF_ISSUE_LABEL = 'ci-perf';

export function discoverFiles(cwd, patterns = [...UNIT_PATTERNS, ...BROWSER_PATTERNS]) {
  return [...new Set(patterns.flatMap(pattern => globSync(pattern, { cwd })).map(f => f.split(sep).join('/')))].sort();
}

export function readJsonObject(filePath) {
  if (!filePath || !existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function cleanDurationMap(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.max(1, Math.round(v));
  }
  return out;
}

export function mergeTimingsEwma({ staticMap = {}, liveMap = {}, observations = {}, existingFiles = null, alpha = 0.3 }) {
  const base = { ...cleanDurationMap(staticMap), ...cleanDurationMap(liveMap) };
  const allowed = existingFiles ? new Set(existingFiles) : null;
  const merged = {};
  let prunedCount = 0;
  for (const [file, ms] of Object.entries(base)) {
    if (allowed && !allowed.has(file)) { prunedCount++; continue; }
    merged[file] = ms;
  }
  let updatedCount = 0;
  let addedCount = 0;
  for (const [file, raw] of Object.entries(cleanDurationMap(observations))) {
    if (allowed && !allowed.has(file)) continue;
    const prev = merged[file];
    if (prev !== undefined) {
      merged[file] = Math.max(1, Math.round((1 - alpha) * prev + alpha * raw));
      updatedCount++;
    } else {
      merged[file] = raw;
      addedCount++;
    }
  }
  const sorted = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { merged: sorted, updatedCount, addedCount, prunedCount };
}

function simulateShardSkew(unitFiles, assignWeights, trueWeights, shardCount) {
  if (!unitFiles.length || shardCount < 2) return 1;
  const assignKnown = unitFiles.map(f => assignWeights[f]).filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const assignFallback = assignKnown.length ? assignKnown[Math.floor(assignKnown.length / 2)] : 1;
  const weightOf = f => (typeof assignWeights[f] === 'number' && Number.isFinite(assignWeights[f]) && assignWeights[f] >= 0 ? assignWeights[f] : assignFallback);

  const trueKnown = unitFiles.map(f => trueWeights[f]).filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const trueFallback = trueKnown.length ? trueKnown[Math.floor(trueKnown.length / 2)] : assignFallback;
  const trueWeightOf = f => (typeof trueWeights[f] === 'number' && Number.isFinite(trueWeights[f]) && trueWeights[f] >= 0 ? trueWeights[f] : trueFallback);

  const order = [...unitFiles].sort((a, b) => weightOf(b) - weightOf(a) || (a < b ? -1 : a > b ? 1 : 0));
  const planned = new Array(shardCount).fill(0);
  const actual = new Array(shardCount).fill(0);
  for (const file of order) {
    let target = 0;
    for (let i = 1; i < shardCount; i++) if (planned[i] < planned[target]) target = i;
    planned[target] += weightOf(file);
    actual[target] += trueWeightOf(file);
  }
  const min = Math.min(...actual);
  const max = Math.max(...actual);
  return min > 0 ? Number((max / min).toFixed(2)) : 1;
}

export function analyzeStaticDrift({ staticMap = {}, liveMap = {}, unitFiles = [], browserFiles = [], shardCount = 6, budgets = DEFAULT_BUDGETS }) {
  const staticClean = cleanDurationMap(staticMap);
  const liveClean = cleanDurationMap(liveMap);
  const allCurrent = new Set([...unitFiles, ...browserFiles]);
  const missingUnit = unitFiles.filter(f => staticClean[f] === undefined);
  const missingBrowser = browserFiles.filter(f => staticClean[f] === undefined);
  const stale = Object.keys(staticClean).filter(f => !allCurrent.has(f));
  const predictedSkew = simulateShardSkew(unitFiles, staticClean, liveClean, shardCount);
  const needsSync = missingUnit.length >= budgets.staticMissingWarn
    || stale.length >= budgets.staticStaleWarn
    || predictedSkew > budgets.staticSkewWarn;
  return {
    totalUnitFiles: unitFiles.length,
    missingUnitCount: missingUnit.length,
    missingBrowserCount: missingBrowser.length,
    staleCount: stale.length,
    predictedSkew,
    needsSync,
    missingSample: missingUnit.slice(0, 10),
  };
}

function durationSec(startIso, endIso) {
  if (!startIso || !endIso) return 0;
  const diff = Date.parse(endIso) - Date.parse(startIso);
  return Number.isFinite(diff) && diff > 0 ? Math.max(1, Math.round(diff / 1000)) : 0;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function stepDuration(job, predicate) {
  let max = 0;
  for (const step of job.steps ?? []) {
    if (predicate(step.name ?? '')) max = Math.max(max, durationSec(step.started_at, step.completed_at));
  }
  return max;
}

export function evaluateRunPerformance({ run, jobs, recentNormalWallSecs = [], staticDrift = null, budgets = DEFAULT_BUDGETS }) {
  const activeJobs = (jobs ?? []).filter(j => j.conclusion !== 'skipped' && j.started_at && j.completed_at);
  const runStartMs = Date.parse(run.run_started_at || run.created_at);
  // "Re-run failed jobs" copies the untouched jobs into the new attempt with their original timestamps and the
  // new run_attempt, while run_started_at moves to the re-run. A job that started before run_started_at is such
  // a copy; its own attempt began at created_at only when exactly one attempt preceded this one.
  const latestAttempt = Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 ? run.run_attempt : 1;
  const carriedOver = j => latestAttempt > 1 && Date.parse(j.started_at) < runStartMs;
  const partialRerun = activeJobs.some(carriedOver);
  // From the third attempt on, which earlier attempt a copied job ran in is unknown: its queue time reads 0.
  const firstAttemptStartMs = latestAttempt === 2 ? Date.parse(run.created_at ?? '') : NaN;
  const runEndMs = activeJobs.length
    ? Math.max(...activeJobs.map(j => Date.parse(j.completed_at)))
    : Date.parse(run.updated_at || run.created_at);
  const wallSec = Number.isFinite(runStartMs) && Number.isFinite(runEndMs) && runEndMs > runStartMs
    ? Math.round((runEndMs - runStartMs) / 1000) : 0;

  const planJob = activeJobs.find(j => j.name === 'platform-plan');
  const planEndMs = planJob ? Date.parse(planJob.completed_at) : runStartMs;
  const systemdJobs = activeJobs.filter(j => j.name.startsWith('platform-systemd'));
  const signalJobs = activeJobs.filter(j => j.name.startsWith('signal-runtime'));
  const testJobs = activeJobs.filter(j => /^test \(\d+\)$/.test(j.name));
  const installJobs = activeJobs.filter(j => /^install \(.+\)$/.test(j.name));
  const watchJobs = activeJobs.filter(j => j.name === 'watch' || j.name.startsWith('watch ('));
  const browserJobs = activeJobs.filter(j => j.name === 'web-browser' || j.name.startsWith('web-browser ('));
  const checkJob = activeJobs.find(j => j.name === 'check');

  const category = systemdJobs.length && signalJobs.length ? 'full'
    : signalJobs.length ? 'signal'
      : systemdJobs.length ? 'systemd'
        : 'normal';

  const jobStats = activeJobs.map(j => {
    const isDependent = j.name.startsWith('platform-systemd') || j.name.startsWith('signal-runtime')
      || /^test \(\d+\)$/.test(j.name) || j.name === 'web-browser' || j.name.startsWith('web-browser (');
    const isHeavyDependent = j.name.startsWith('platform-systemd') || j.name.startsWith('signal-runtime');
    const carried = carriedOver(j);
    const attemptStartMs = carried ? firstAttemptStartMs : runStartMs;
    const sameAttemptAsPlan = planJob && carriedOver(planJob) === carried && (!carried || latestAttempt === 2);
    const refMs = isDependent && planJob ? (sameAttemptAsPlan ? planEndMs : attemptStartMs) : attemptStartMs;
    const startMs = Date.parse(j.started_at);
    const queueSec = Number.isFinite(refMs) && Number.isFinite(startMs) && startMs > refMs ? Math.round((startMs - refMs) / 1000) : 0;
    return {
      name: j.name,
      durSec: durationSec(j.started_at, j.completed_at),
      queueSec,
      isDependent: isHeavyDependent,
    };
  }).sort((a, b) => b.durSec - a.durSec);

  const findings = [];
  const pushFinding = (level, code, metric, actual, budget, detail, action) => {
    findings.push({ level, code, metric, actual, budget, detail, action });
  };

  const baselineMedianSec = category === 'normal' && !partialRerun && recentNormalWallSecs.length >= 3 ? median(recentNormalWallSecs) : null;
  if (category === 'normal' && !partialRerun) {
    if (wallSec > budgets.normalWallAlertSec) {
      pushFinding('alert', 'normal_wall', '常规 CI 总耗时', `${wallSec}s`, `<=${budgets.normalWallAlertSec}s`,
        `最慢任务：${jobStats[0]?.name ?? '-'}（${jobStats[0]?.durSec ?? 0}s，排队 ${jobStats[0]?.queueSec ?? 0}s）`,
        '检查 Top 1 慢任务与排队时间，拆解串行重步骤或补齐缓存');
    } else if (wallSec > budgets.normalWallWarnSec) {
      pushFinding('warn', 'normal_wall', '常规 CI 总耗时', `${wallSec}s`, `<=${budgets.normalWallWarnSec}s`,
        `最慢任务：${jobStats[0]?.name ?? '-'}（${jobStats[0]?.durSec ?? 0}s）`,
        '关注最慢任务是否持续逼近 75s 告警线');
    }
    if (baselineMedianSec !== null && baselineMedianSec > 0) {
      const deltaSec = wallSec - baselineMedianSec;
      const deltaPct = Number((deltaSec * 100 / baselineMedianSec).toFixed(2));
      if (deltaSec * 100 > baselineMedianSec * budgets.baselineAlertPct && deltaSec > budgets.baselineAlertMinDeltaSec) {
        pushFinding('alert', 'baseline_regression', '较近 10 次中位数退化', `+${deltaSec}s (+${deltaPct}%)`, `<=${budgets.baselineAlertPct}%`,
          `当前 ${wallSec}s，近 ${recentNormalWallSecs.length} 次主线中位数 ${baselineMedianSec}s`,
          '对比本提交前后变更，定位新引入的串行步骤、慢测试或缓存失效');
      } else if (deltaSec * 100 > baselineMedianSec * budgets.baselineWarnPct && deltaSec > budgets.baselineWarnMinDeltaSec) {
        pushFinding('warn', 'baseline_regression', '较近 10 次中位数偏慢', `+${deltaSec}s (+${deltaPct}%)`, `<=${budgets.baselineWarnPct}%`,
          `当前 ${wallSec}s，近 ${recentNormalWallSecs.length} 次主线中位数 ${baselineMedianSec}s`,
          '观察下一轮是否持续退化');
      }
    }
  }

  const testStepDurs = testJobs.map(j => ({ name: j.name, sec: stepDuration(j, n => n.includes('npm test')) })).filter(x => x.sec > 0);
  let testMax = null, testMin = null, testSkew = 1;
  if (testStepDurs.length) {
    testStepDurs.sort((a, b) => b.sec - a.sec);
    testMax = testStepDurs[0];
    testMin = testStepDurs[testStepDurs.length - 1];
    testSkew = testMin.sec > 0 ? Number((testMax.sec / testMin.sec).toFixed(2)) : 1;
    if (testMax.sec > budgets.testStepAlertSec) {
      pushFinding('alert', 'test_shard_slow', '单测最慢分片', `${testMax.name} ${testMax.sec}s`, `<=${budgets.testStepAlertSec}s`,
        `分片范围 ${testMin.sec}s–${testMax.sec}s（偏斜 ${testSkew}x）`,
        '确认动态耗时缓存已生效，检查新增长耗时单测或考虑增加分片');
    } else if (testMax.sec > budgets.testStepWarnSec) {
      pushFinding('warn', 'test_shard_slow', '单测最慢分片', `${testMax.name} ${testMax.sec}s`, `<=${budgets.testStepWarnSec}s`,
        `分片范围 ${testMin.sec}s–${testMax.sec}s（偏斜 ${testSkew}x）`,
        '下一轮主线缓存刷新将自动再平衡；若持续超线请排查新增慢用例');
    }
    if (testStepDurs.length >= 2 && testMax.sec >= 25) {
      if (testSkew > budgets.testSkewAlert) {
        pushFinding('alert', 'test_shard_skew', '单测分片偏斜', `${testSkew}x (${testMax.sec}s/${testMin.sec}s)`, `<=${budgets.testSkewAlert}x`,
          `最慢 ${testMax.name}，最快 ${testMin.name}`,
          '核查 ci-test-durations-v1 缓存是否命中，并同步更新 scripts/test-durations.json');
      } else if (testSkew > budgets.testSkewWarn) {
        pushFinding('warn', 'test_shard_skew', '单测分片偏斜', `${testSkew}x (${testMax.sec}s/${testMin.sec}s)`, `<=${budgets.testSkewWarn}x`,
          `最慢 ${testMax.name}，最快 ${testMin.name}`,
          '已由动态缓存平滑校准，持续偏斜时同步静态表');
      }
    }
  }

  const maxBrowser = browserJobs
    .map(j => ({
      name: j.name,
      sec: durationSec(j.started_at, j.completed_at),
      stepSec: stepDuration(j, n => n.includes('Chrome') || n.includes('web-browser')),
    }))
    .sort((a, b) => b.sec - a.sec)[0];
  if (maxBrowser) {
    if (maxBrowser.sec > budgets.browserTotalAlertSec) {
      pushFinding('alert', 'web_browser_slow', '替身浏览器验收', `${maxBrowser.name} ${maxBrowser.sec}s`, `<=${budgets.browserTotalAlertSec}s`,
        `脚本步耗时 ${maxBrowser.stepSec}s`,
        '检查 web/browser 新增慢用例，必要时再拆重型用例');
    } else if (maxBrowser.sec > budgets.browserTotalWarnSec) {
      pushFinding('warn', 'web_browser_slow', '替身浏览器验收', `${maxBrowser.name} ${maxBrowser.sec}s`, `<=${budgets.browserTotalWarnSec}s`,
        `脚本步耗时 ${maxBrowser.stepSec}s`,
        '关注 web/browser/monitor-loading 与 loading 耗时趋势');
    }
  }

  const installStepDurs = installJobs
    .filter(j => j.name !== 'install (all)')
    .map(j => ({ name: j.name, sec: stepDuration(j, n => n.includes('test-install.sh')) }))
    .sort((a, b) => b.sec - a.sec);
  if (installStepDurs[0]) {
    const top = installStepDurs[0];
    if (top.sec > budgets.installStepAlertSec) {
      pushFinding('alert', 'install_part_slow', '安装测试最慢分组', `${top.name} ${top.sec}s`, `<=${budgets.installStepAlertSec}s`,
        '超出 AGENTS.md 的 25s 分组目标过多',
        `将 ${top.name} 对应块拆出或均衡到较轻的 install 分组`);
    } else if (top.sec > budgets.installStepWarnSec) {
      pushFinding('warn', 'install_part_slow', '安装测试最慢分组', `${top.name} ${top.sec}s`, `<=${budgets.installStepWarnSec}s`,
        '超出 25s 目标 + 5s 缓冲',
        `避免继续往 ${top.name} 追加新的安装检查`);
    }
  }

  const watchStepDurs = watchJobs
    .map(j => ({ name: j.name, sec: stepDuration(j, n => n.includes('test-watch-systemd.sh')) }))
    .sort((a, b) => b.sec - a.sec);
  if (watchStepDurs[0]) {
    const top = watchStepDurs[0];
    if (top.sec > budgets.watchStepAlertSec) {
      pushFinding('alert', 'watch_slow', '副服务器巡检验收', `${top.name} ${top.sec}s`, `<=${budgets.watchStepAlertSec}s`,
        `完整任务 ${durationSec(watchJobs.find(j => j.name === top.name)?.started_at, watchJobs.find(j => j.name === top.name)?.completed_at)}s`,
        '检查 deploy/test-watch-systemd.sh 是否新增串行故障注入等待，考虑进一步分组');
    } else if (top.sec > budgets.watchStepWarnSec) {
      pushFinding('warn', 'watch_slow', '副服务器巡检验收', `${top.name} ${top.sec}s`, `<=${budgets.watchStepWarnSec}s`,
        '逼近单组上限',
        '控制 test-watch-systemd.sh 新增检查的等待时长');
    }
  }

  if (checkJob) {
    const cSec = durationSec(checkJob.started_at, checkJob.completed_at);
    const tscSec = stepDuration(checkJob, n => n.includes('tsc'));
    if (cSec > budgets.checkTotalAlertSec) {
      pushFinding('alert', 'check_slow', '类型与专项核验 (check)', `${cSec}s (tsc ${tscSec}s)`, `<=${budgets.checkTotalAlertSec}s`,
        'tsc 或并行专项测试明显变慢',
        '检查 tsc-buildinfo 缓存是否命中以及专项核验是否新增重型用例');
    } else if (cSec > budgets.checkTotalWarnSec) {
      pushFinding('warn', 'check_slow', '类型与专项核验 (check)', `${cSec}s (tsc ${tscSec}s)`, `<=${budgets.checkTotalWarnSec}s`,
        '接近预算上限',
        '确认 tsc 增量缓存正常复用');
    }
  }

  if (planJob) {
    const pSec = durationSec(planJob.started_at, planJob.completed_at);
    if (pSec > budgets.planTotalAlertSec) {
      pushFinding('alert', 'plan_slow', 'platform-plan', `${pSec}s`, `<=${budgets.planTotalAlertSec}s`,
        '计划阶段偏慢会拖迟所有下游矩阵启动',
        '确认常规运行使用浅检出 fetch-depth: 1，仅触发 signal-runtime 时再 unshallow');
    } else if (pSec > budgets.planTotalWarnSec) {
      pushFinding('warn', 'plan_slow', 'platform-plan', `${pSec}s`, `<=${budgets.planTotalWarnSec}s`,
        '计划阶段略慢',
        '检查 git fetch 或 GitHub API 延迟');
    }
  }

  const maxRootQueue = jobStats.filter(j => !j.isDependent).sort((a, b) => b.queueSec - a.queueSec)[0];
  if (maxRootQueue) {
    if (maxRootQueue.queueSec > budgets.queueAlertSec) {
      pushFinding('alert', 'runner_queue', '常规任务排队等待', `${maxRootQueue.name} ${maxRootQueue.queueSec}s`, `<=${budgets.queueAlertSec}s`,
        `当前活跃任务数 ${activeJobs.length}（仓库上限 20 槽）`,
        '检查是否同时有多个分支运行 CI，或常规并发任务数已超过 20 槽');
    } else if (maxRootQueue.queueSec > budgets.queueWarnSec) {
      pushFinding('warn', 'runner_queue', '常规任务排队等待', `${maxRootQueue.name} ${maxRootQueue.queueSec}s`, `<=${budgets.queueWarnSec}s`,
        `当前活跃任务数 ${activeJobs.length}`,
        '避免同时触发过多分支 CI 导致占满 20 槽');
    }
  }

  const maxSysd = systemdJobs.map(j => ({ name: j.name, sec: durationSec(j.started_at, j.completed_at) })).sort((a, b) => b.sec - a.sec)[0];
  if (maxSysd) {
    if (maxSysd.sec > budgets.systemdTotalAlertSec) {
      pushFinding('alert', 'systemd_slow', '真实 systemd 最慢组', `${maxSysd.name} ${maxSysd.sec}s`, `<=${budgets.systemdTotalAlertSec}s`,
        '单个 systemd 场景已超过 3 分钟',
        `拆分 ${maxSysd.name} 内可独立启动的验收子段`);
    } else if (maxSysd.sec > budgets.systemdTotalWarnSec) {
      pushFinding('warn', 'systemd_slow', '真实 systemd 最慢组', `${maxSysd.name} ${maxSysd.sec}s`, `<=${budgets.systemdTotalWarnSec}s`,
        '单个 systemd 场景超过 2.5 分钟',
        `关注 ${maxSysd.name} 是否继续膨胀`);
    }
  }

  const maxSig = signalJobs.map(j => ({ name: j.name, sec: durationSec(j.started_at, j.completed_at) })).sort((a, b) => b.sec - a.sec)[0];
  if (maxSig && maxSig.sec > budgets.signalTotalAlertSec) {
    pushFinding('alert', 'signal_slow', 'signal-runtime 最慢版本', `${maxSig.name} ${maxSig.sec}s`, `<=${budgets.signalTotalAlertSec}s`,
      '超出 8 轮×30s 预期运行范围',
      '排查 runner 抖动或 check-signal-runtime.mjs 异常卡顿');
  } else if (maxSig && maxSig.sec > budgets.signalTotalWarnSec) {
    pushFinding('warn', 'signal_slow', 'signal-runtime 最慢版本', `${maxSig.name} ${maxSig.sec}s`, `<=${budgets.signalTotalWarnSec}s`,
      '略高于常规 265s 耗时',
      '确认 Node 负载未出现异常停顿');
  }

  if (staticDrift?.needsSync) {
    pushFinding('warn', 'static_durations_drift', '静态耗时表漂移',
      `缺 ${staticDrift.missingUnitCount} 单测 / 过期 ${staticDrift.staleCount} / 预测偏斜 ${staticDrift.predictedSkew}x`,
      `缺<${budgets.staticMissingWarn}、偏斜<=${budgets.staticSkewWarn}x`,
      '动态 Actions Cache 已实时兜底均衡，但仓库内静态基线 scripts/test-durations.json 已落后',
      '在本地运行 `node scripts/ci-perf-audit.mjs --sync-durations` 一键同步最新实测表');
  }

  const status = findings.some(f => f.level === 'alert') ? 'alert' : findings.some(f => f.level === 'warn') ? 'warn' : 'ok';
  return {
    runId: run.id,
    event: run.event,
    branch: run.head_branch,
    sha: run.head_sha,
    category,
    wallSec,
    baselineMedianSec,
    activeJobCount: activeJobs.length,
    runAttempt: latestAttempt,
    partialRerun,
    topJobs: jobStats.slice(0, 5),
    testSummary: testMax ? { max: testMax, min: testMin, skew: testSkew, shards: testStepDurs.length } : null,
    status,
    findings,
  };
}

// `inconclusive` marks a run whose wall time could not be judged (a partial re-run): passing the remaining budgets is
// no evidence of recovery, so it neither advances nor resets a streak. Findings it does have still count.
export function nextStreakState(prev = {}, { runId, status, inconclusive = false, regression = null }) {
  const prevState = {
    lastRunId: Number.isSafeInteger(prev.lastRunId) ? prev.lastRunId : 0,
    warnStreak: Number.isSafeInteger(prev.warnStreak) ? prev.warnStreak : 0,
    okStreak: Number.isSafeInteger(prev.okStreak) ? prev.okStreak : 0,
    issueOpen: prev.issueOpen === true,
    regressionLevel: prev.issueOpen && [1, 2].includes(prev.regressionLevel) ? prev.regressionLevel : 0,
    stableRuns: prev.issueOpen && [1, 2].includes(prev.stableRuns) ? prev.stableRuns : 0,
  };
  if (runId <= prevState.lastRunId) {
    return { state: prevState, issueAction: 'none' };
  }
  if (inconclusive && status === 'ok') {
    return { state: { ...prevState, lastRunId: runId }, issueAction: 'none' };
  }
  const state = {
    ...prevState,
    lastRunId: runId,
    warnStreak: status === 'ok' ? 0 : prevState.warnStreak + 1,
    okStreak: status === 'ok' ? prevState.okStreak + 1 : 0,
  };
  // A fixed budget breach and a slowdown relative to recent main runs are different events.
  // Only comparable runs can re-arm the latter. A full systemd run or a partial retry cannot.
  const level = regression === 'alert' ? 2 : regression === 'warn' ? 1 : 0;
  if (level) {
    state.regressionLevel = Math.max(prevState.regressionLevel, level);
    state.stableRuns = 0;
  } else if (regression === 'ok' && state.regressionLevel) {
    state.stableRuns++;
    if (state.stableRuns >= 3) {
      state.regressionLevel = 0;
      state.stableRuns = 0;
    }
  }
  let issueAction = 'none';
  if (prevState.issueOpen) {
    if (state.okStreak >= 3) issueAction = 'close';
    else issueAction = level > prevState.regressionLevel ? 'escalate' : 'refresh';
  } else if (status === 'alert' || state.warnStreak >= 2) {
    issueAction = 'create';
  }
  if (issueAction === 'create') state.issueOpen = true;
  if (issueAction === 'close') state.issueOpen = false;
  return { state, issueAction };
}

export function pickLatestLiveArtifact(artifacts = []) {
  const valid = (artifacts ?? []).filter(a =>
    a && a.name === 'ci-test-durations-live' && a.expired !== true
    && Number.isSafeInteger(a.workflow_run?.id) && a.workflow_run.id > 0);
  if (!valid.length) return null;
  const preferred = valid.find(a => a.workflow_run?.head_branch === 'main') ?? valid[0];
  return { artifactId: preferred.id, runId: preferred.workflow_run.id, createdAt: preferred.created_at ?? '' };
}

export function renderAuditMarkdown({ audit, runUrl, staticDrift, streak }) {
  const badge = audit.status === 'alert' ? '🔴 超预算告警' : audit.status === 'warn' ? '🟡 偏慢预警' : '🟢 符合预算';
  const lines = [
    `## CI 构建耗时审计 — ${badge}`,
    '',
    `- **运行**：[#${audit.runId}](${runUrl})（\`${audit.event}\` / \`${audit.branch}\` / \`${String(audit.sha ?? '').slice(0, 8)}\`）`,
    `- **类型 / 墙钟 / 活跃任务**：\`${audit.category}\` / **${audit.wallSec}s** / ${audit.activeJobCount} jobs`
      + (audit.baselineMedianSec !== null ? `（近主线常规中位数 ${audit.baselineMedianSec}s）` : ''),
  ];
  if (audit.partialRerun) {
    lines.push(`- **重跑**：第 ${audit.runAttempt} 次尝试只重跑了部分任务，墙钟仅为本次尝试的跨度，不参与总耗时与基线判定；排队等待按各任务所在尝试的起点计算`);
  }
  if (audit.testSummary) {
    lines.push(`- **单测分片（${audit.testSummary.shards} 片）**：最慢 \`${audit.testSummary.max.name}\` ${audit.testSummary.max.sec}s，最快 \`${audit.testSummary.min.name}\` ${audit.testSummary.min.sec}s，偏斜 **${audit.testSummary.skew}x**`);
  }
  if (staticDrift) {
    lines.push(`- **静态耗时表健康度**：单测总数 ${staticDrift.totalUnitFiles}，缺失 ${staticDrift.missingUnitCount}，过期 ${staticDrift.staleCount}，静态预测偏斜 ${staticDrift.predictedSkew}x`);
  }
  if (streak) {
    lines.push(`- **连续状态**：连续预警/告警 ${streak.warnStreak} 次，连续达标 ${streak.okStreak} 次`);
  }
  lines.push('', '### Top 5 最慢任务', '', '| 任务 | 执行耗时 | 排队等待 |', '| --- | ---: | ---: |');
  for (const job of audit.topJobs) {
    lines.push(`| ${job.name} | ${job.durSec}s | ${job.queueSec}s |`);
  }
  if (audit.findings.length) {
    lines.push('', '### 预算发现与建议动作', '', '| 级别 | 指标 | 实测 | 预算 | 说明与建议 |', '| --- | --- | --- | --- | --- |');
    for (const f of audit.findings) {
      lines.push(`| ${f.level === 'alert' ? '告警' : '预警'} | ${f.metric} | ${f.actual} | ${f.budget} | ${f.detail}。**建议**：${f.action} |`);
    }
  } else {
    lines.push('', '所有耗时与分片预算均在阈值内。');
  }
  return lines.join('\n') + '\n';
}

function ghHeaders(token) {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
  };
}

async function ghJson(api, repo, path, token, init = {}) {
  const response = await fetch(`${api}/repos/${repo}/${path}`, {
    ...init,
    headers: { ...ghHeaders(token), ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`GitHub API ${init.method ?? 'GET'} ${path} -> HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function fetchAllJobs(api, repo, runId, token) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const body = await ghJson(api, repo, `actions/runs/${runId}/jobs?per_page=100&page=${page}`, token);
    jobs.push(...(body.jobs ?? []));
    if (jobs.length >= (body.total_count ?? jobs.length) || (body.jobs?.length ?? 0) < 100) break;
  }
  return jobs;
}

// Use the same classification and end time as the current run. A fast systemd run is still
// a systemd run, and a long normal run belongs in the baseline. Cache only first attempts.
async function normalHistory(api, repo, token, runId, cached = {}) {
  // Bound cold starts to the newest 100 successful pushes. Stop as soon as ten comparable runs are found.
  const history = await ghJson(api, repo, 'actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=100', token);
  const samples = [];
  const byRun = {};
  for (const run of history.workflow_runs ?? []) {
    if (run.id >= runId || (run.run_attempt ?? 1) !== 1) continue;
    let sec = cached[run.id];
    if (!Number.isSafeInteger(sec) || sec < 0) {
      const jobs = await fetchAllJobs(api, repo, run.id, token);
      if (!jobs.length) continue;
      const prior = evaluateRunPerformance({ run, jobs });
      sec = prior.category === 'normal' ? prior.wallSec : 0;
    }
    byRun[run.id] = sec;
    if (sec > 0) samples.push(sec);
    if (samples.length === 10) break;
  }
  return { samples, byRun };
}

async function readPerfIssue(api, repo, token) {
  const openIssues = await ghJson(api, repo, `issues?state=open&labels=${encodeURIComponent(PERF_ISSUE_LABEL)}&per_page=20`, token);
  return openIssues.find(issue => !issue.pull_request && issue.title === PERF_ISSUE_TITLE);
}

// The issue outlives Actions caches. Keep the last processed run and notification state with its report.
function previousStreak(cached, existing) {
  const marker = /<!-- ci-perf-v1 (\{[^\n]*\}) -->/.exec(existing?.body ?? '');
  if (marker) {
    try {
      const saved = JSON.parse(marker[1]);
      if (Number.isSafeInteger(saved.lastRunId) && saved.lastRunId >= (cached.lastRunId ?? 0)) cached = saved;
    } catch { /* use the cache for an older or manually edited issue */ }
  }
  return { ...cached, issueOpen: Boolean(existing) };
}

// A comment can land even when the response is lost or the subsequent report PATCH fails.
// Recover it before advancing any later run, including a quiet one. Unchanged counts need no request.
async function unrecordedNotice(api, repo, token, existing, prev) {
  if (!existing?.comments || existing.comments === prev.commentCount) return null;
  for (let page = Math.ceil(existing.comments / 100); page >= 1; page--) {
    const comments = await ghJson(api, repo, `issues/${existing.number}/comments?per_page=100&page=${page}`, token);
    for (const comment of comments.reverse()) {
      if (comment.user?.login !== 'github-actions[bot]') continue;
      const marker = /<!-- ci-perf-notice (\d+) ([12]) -->/.exec(comment.body);
      if (!marker) continue;
      const runId = Number(marker[1]);
      if (!Number.isSafeInteger(runId) || runId <= (prev.lastRunId ?? 0)) return null;
      return { runId, status: 'alert', regression: marker[2] === '2' ? 'alert' : 'warn' };
    }
  }
  return null;
}

async function syncPerfIssue({ api, repo, token, action, existing, markdown, audit, runUrl, streak, alreadyPosted }) {
  if (action === 'none') return;
  const body = streak.issueOpen ? `${markdown}\n<!-- ci-perf-v1 ${JSON.stringify(streak)} -->` : markdown;
  if (action === 'create') {
    try {
      await ghJson(api, repo, 'labels', token, {
        method: 'POST',
        body: JSON.stringify({ name: PERF_ISSUE_LABEL, color: 'd93f0b', description: 'CI 构建耗时预算退化自动追踪' }),
      });
    } catch { /* label already exists or no label permission; proceed */ }
    await ghJson(api, repo, 'issues', token, {
      method: 'POST',
      body: JSON.stringify({ title: PERF_ISSUE_TITLE, body, labels: [PERF_ISSUE_LABEL] }),
    });
    return;
  }
  const path = `issues/${existing.number}`;
  if (action === 'escalate' && !alreadyPosted) {
    const finding = audit.findings.find(f => f.code === 'baseline_regression') ?? audit.findings[0] ?? null;
    const changeSummary = finding?.actual ?? '超出退化预算';
    const marker = `<!-- ci-perf-notice ${audit.runId} ${streak.regressionLevel} -->`;
    await ghJson(api, repo, `${path}/comments`, token, {
      method: 'POST',
      body: JSON.stringify({ body: `主线 [#${audit.runId}](${runUrl}) 耗时 **${audit.wallSec}s**，近期中位数为 ${audit.baselineMedianSec}s，变化为 ${changeSummary}。\n\n${marker}` }),
    });
  }
  // Commit the notice state only after posting. Closing already triggers a GitHub notification.
  await ghJson(api, repo, path, token, {
    method: 'PATCH',
    body: JSON.stringify(action === 'close' ? { body, state: 'closed' } : { body }),
  });
}

async function notifyFeishuIfConfigured({ audit, runUrl, action }) {
  const webhook = (process.env.CI_PERF_FEISHU_WEBHOOK ?? '').trim();
  if (!webhook || !['create', 'escalate', 'close'].includes(action)) return;
  try {
    const title = action === 'close' ? '【CI 性能已恢复】' : '【CI 构建耗时退化】';
    const summary = audit.findings.length
      ? audit.findings.map(f => `- ${f.metric}：${f.actual}（预算 ${f.budget}）`).join('\n')
      : `连续 3 次主线 CI 恢复正常（最新 ${audit.wallSec}s）。`;
    const payload = {
      msg_type: 'text',
      content: { text: `${title} trading-platform\n运行：${runUrl}\n类型：${audit.category} | 墙钟：${audit.wallSec}s\n${summary}` },
    };
    const secret = (process.env.CI_PERF_FEISHU_SECRET ?? '').trim();
    if (secret) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      payload.timestamp = timestamp;
      payload.sign = createHmac('sha256', `${timestamp}\n${secret}`).digest('base64');
    }
    const response = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.warn(`可选飞书通知返回 HTTP ${response.status}`);
      return;
    }
    const body = await response.json().catch(() => null);
    const code = body?.code ?? body?.StatusCode;
    if (code !== 0) console.warn(`可选飞书通知未确认送达：code=${String(code)}`);
  } catch (error) {
    console.warn(`可选飞书通知失败（不影响审计）：${error.message}`);
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) opts[key] = true;
      else { opts[key] = next; i++; }
    }
  }
  return opts;
}

function attemptSortKey(name) {
  const m = /-attempt-(\d+)$/.exec(name);
  return m ? Number(m[1]) : 0;
}

function collectObservationsFromDir(dir) {
  const obs = {};
  if (!dir || !existsSync(dir)) return obs;
  const walk = current => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      attemptSortKey(a.name) - attemptSortKey(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) Object.assign(obs, cleanDurationMap(readJsonObject(full)));
    }
  };
  walk(dir);
  return obs;
}

async function runMergeTimings(opts) {
  const cwd = process.cwd();
  const staticPath = opts.static ?? 'scripts/test-durations.json';
  const livePath = opts.live ?? '';
  const dir = opts.dir ?? '';
  const outPath = opts.out;
  if (!outPath) throw new Error('缺少 --out 参数');
  const alpha = opts.alpha ? Number(opts.alpha) : 0.3;
  const staticMap = readJsonObject(staticPath);
  const liveMap = readJsonObject(livePath);
  const observations = collectObservationsFromDir(dir);
  const unitFiles = discoverFiles(cwd, UNIT_PATTERNS);
  const browserFiles = discoverFiles(cwd, BROWSER_PATTERNS);
  const result = mergeTimingsEwma({ staticMap, liveMap, observations, existingFiles: [...unitFiles, ...browserFiles], alpha });
  const drift = analyzeStaticDrift({ staticMap, liveMap: result.merged, unitFiles, browserFiles, shardCount: 6 });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(result.merged, null, 2) + '\n');
  if (opts['drift-out']) {
    mkdirSync(dirname(opts['drift-out']), { recursive: true });
    writeFileSync(opts['drift-out'], JSON.stringify(drift, null, 2) + '\n');
  }
  console.log(`合并动态耗时完成：观测 ${Object.keys(observations).length} 项（更新 ${result.updatedCount}、新增 ${result.addedCount}、清理 ${result.prunedCount}），静态缺失单测 ${drift.missingUnitCount} 项，预测偏斜 ${drift.predictedSkew}x`);
}

async function runAudit(opts) {
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  if (!repo || !token) throw new Error('缺少 GITHUB_REPOSITORY 或 GITHUB_TOKEN');

  let targetRunId = Number(opts['run-id'] || process.env.TARGET_RUN_ID || 0);
  if (!Number.isSafeInteger(targetRunId) || targetRunId < 1) {
    const recent = await ghJson(api, repo, 'actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1', token);
    targetRunId = recent.workflow_runs?.[0]?.id ?? 0;
  }
  if (!targetRunId) throw new Error('找不到可审计的 ci.yml 运行编号');

  const run = await ghJson(api, repo, `actions/runs/${targetRunId}`, token);
  const jobs = await fetchAllJobs(api, repo, targetRunId, token);

  const allowWrite = opts['sync-issue'] === true && run.event === 'push' && run.head_branch === 'main';
  const stateFile = opts['state-file'] ?? '';
  const cached = allowWrite && stateFile ? readJsonObject(stateFile) : {};
  const history = await normalHistory(api, repo, token, run.id, cached.history);

  let staticDrift = null;
  if (opts['drift-file'] && existsSync(opts['drift-file'])) {
    staticDrift = readJsonObject(opts['drift-file']);
  } else if (existsSync('scripts/test-durations.json')) {
    const cwd = process.cwd();
    const staticMap = readJsonObject('scripts/test-durations.json');
    const loadedLive = opts['live-file'] ? readJsonObject(opts['live-file']) : {};
    const liveMap = Object.keys(loadedLive).length ? loadedLive : staticMap;
    staticDrift = analyzeStaticDrift({
      staticMap,
      liveMap,
      unitFiles: discoverFiles(cwd, UNIT_PATTERNS),
      browserFiles: discoverFiles(cwd, BROWSER_PATTERNS),
      shardCount: 6,
    });
  }

  const audit = evaluateRunPerformance({ run, jobs, recentNormalWallSecs: history.samples, staticDrift });
  let streak = null, existing, alreadyPosted = false;
  let issueAction = 'none';
  if (allowWrite && stateFile) {
    existing = await readPerfIssue(api, repo, token);
    let prev = previousStreak(cached, existing);
    const pending = await unrecordedNotice(api, repo, token, existing, prev);
    const retry = pending?.runId === audit.runId;
    if (pending && !retry) prev = nextStreakState(prev, pending).state;
    const regression = audit.baselineMedianSec === null ? null
      : audit.findings.find(f => f.code === 'baseline_regression')?.level ?? 'ok';
    // A retry of the same run can have a different duration. Count it once at the highest
    // level already posted or observed, and only post again for a genuine upgrade.
    alreadyPosted = retry && (pending.regression === 'alert' || regression !== 'alert');
    const next = nextStreakState(prev, alreadyPosted ? pending
      : { runId: audit.runId, status: audit.status, inconclusive: audit.partialRerun, regression });
    streak = next.state;
    issueAction = alreadyPosted && pending.regression !== regression ? 'refresh' : next.issueAction;
    streak.commentCount = (existing?.comments ?? 0) + Number(issueAction === 'escalate' && !alreadyPosted);
  }

  const runUrl = `${serverUrl}/${repo}/actions/runs/${audit.runId}`;
  const markdown = renderAuditMarkdown({ audit, runUrl, staticDrift, streak });
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  if (audit.status !== 'ok') {
    for (const f of audit.findings) {
      console.log(`::${f.level === 'alert' ? 'warning' : 'notice'}::[CI 性能] ${f.metric}: ${f.actual}（预算 ${f.budget}）— ${f.action}`);
    }
  }
  if (streak) {
    await syncPerfIssue({ api, repo, token, action: issueAction, existing, markdown, audit, runUrl, streak, alreadyPosted });
    console.log(`CI 性能追踪 #${audit.runId} ${issueAction}`);
    mkdirSync(dirname(stateFile), { recursive: true });
    if (audit.runAttempt === 1) history.byRun[run.id] = audit.category === 'normal' ? audit.wallSec : 0;
    const savedHistory = streak.lastRunId > run.id ? cached.history : history.byRun;
    writeFileSync(stateFile, JSON.stringify({ ...streak, history: savedHistory }, null, 2) + '\n');
    await notifyFeishuIfConfigured({ audit, runUrl, action: issueAction });
  }
}

function runSyncDurations() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const repo = execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: root, encoding: 'utf8' }).trim();
  const artifactsJson = execFileSync('gh', ['api', `repos/${repo}/actions/artifacts?name=ci-test-durations-live&per_page=10`], { cwd: root, encoding: 'utf8' });
  const picked = pickLatestLiveArtifact(JSON.parse(artifactsJson).artifacts);
  if (!picked) throw new Error('尚未找到未过期的主线 ci-test-durations-live 产物，可先在分支运行 gh workflow run ci.yml -f measure_durations=true');
  const tmp = mkdtempSync(join(tmpdir(), 'tp-sync-dur-'));
  try {
    execFileSync('gh', ['run', 'download', String(picked.runId), '-n', 'ci-test-durations-live', '-D', tmp], { cwd: root, stdio: 'inherit' });
    const downloaded = join(tmp, 'test-durations-live.json');
    const data = cleanDurationMap(readJsonObject(downloaded));
    const currentFiles = new Set(discoverFiles(root));
    const filtered = Object.fromEntries(Object.entries(data).filter(([k]) => currentFiles.has(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    if (!Object.keys(filtered).length) throw new Error('下载的动态耗时表为空');
    writeFileSync(join(root, 'scripts/test-durations.json'), JSON.stringify(filtered, null, 2) + '\n');
    console.log(`已同步 ${Object.keys(filtered).length} 项实测耗时到 scripts/test-durations.json（来源运行 #${picked.runId}）`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts['merge-timings']) await runMergeTimings(opts);
  else if (opts.audit) await runAudit(opts);
  else if (opts['sync-durations']) runSyncDurations();
  else {
    console.error('用法：node scripts/ci-perf-audit.mjs [--merge-timings | --audit | --sync-durations]');
    process.exit(2);
  }
}

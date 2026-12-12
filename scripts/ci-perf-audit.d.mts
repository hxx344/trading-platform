export interface CiPerfBudgets {
  normalWallWarnSec: number;
  normalWallAlertSec: number;
  baselineWarnPct: number;
  baselineWarnMinDeltaSec: number;
  baselineAlertPct: number;
  baselineAlertMinDeltaSec: number;
  testStepWarnSec: number;
  testStepAlertSec: number;
  testSkewWarn: number;
  testSkewAlert: number;
  browserTotalWarnSec: number;
  browserTotalAlertSec: number;
  installStepWarnSec: number;
  installStepAlertSec: number;
  watchStepWarnSec: number;
  watchStepAlertSec: number;
  checkTotalWarnSec: number;
  checkTotalAlertSec: number;
  queueWarnSec: number;
  queueAlertSec: number;
  planTotalWarnSec: number;
  planTotalAlertSec: number;
  systemdTotalWarnSec: number;
  systemdTotalAlertSec: number;
  signalTotalWarnSec: number;
  signalTotalAlertSec: number;
  staticMissingWarn: number;
  staticStaleWarn: number;
  staticSkewWarn: number;
}

export interface StaticDriftReport {
  totalUnitFiles: number;
  missingUnitCount: number;
  missingBrowserCount: number;
  staleCount: number;
  predictedSkew: number;
  needsSync: boolean;
  missingSample: string[];
}

export interface AuditFinding {
  level: 'warn' | 'alert';
  code: string;
  metric: string;
  actual: string;
  budget: string;
  detail: string;
  action: string;
}

export interface AuditResult {
  runId: number;
  event: string;
  branch: string;
  sha: string;
  category: 'normal' | 'systemd' | 'signal' | 'full';
  wallSec: number;
  baselineMedianSec: number | null;
  activeJobCount: number;
  runAttempt: number;
  partialRerun: boolean;
  topJobs: Array<{ name: string; durSec: number; queueSec: number; isDependent: boolean }>;
  testSummary: { max: { name: string; sec: number }; min: { name: string; sec: number }; skew: number; shards: number } | null;
  status: 'ok' | 'warn' | 'alert';
  findings: AuditFinding[];
}

export interface StreakState {
  lastRunId: number;
  warnStreak: number;
  okStreak: number;
  issueOpen?: boolean;
  regressionLevel?: number;
  stableRuns?: number;
  commentCount?: number;
}

export const DEFAULT_BUDGETS: Readonly<CiPerfBudgets>;
export const UNIT_PATTERNS: readonly string[];
export const BROWSER_PATTERNS: string[];
export const PERF_ISSUE_TITLE: string;
export const PERF_ISSUE_LABEL: string;

export function pickLatestLiveArtifact(artifacts?: Array<{
  id: number;
  name: string;
  expired?: boolean;
  created_at?: string;
  workflow_run?: { id?: number; head_branch?: string };
}>): { artifactId: number; runId: number; createdAt: string } | null;

export function discoverFiles(cwd: string, patterns?: readonly string[]): string[];
export function readJsonObject(filePath: string): Record<string, unknown>;
export function mergeTimingsEwma(input: {
  staticMap?: Record<string, number>;
  liveMap?: Record<string, number>;
  observations?: Record<string, number>;
  existingFiles?: readonly string[] | null;
  alpha?: number;
}): { merged: Record<string, number>; updatedCount: number; addedCount: number; prunedCount: number };
export function analyzeStaticDrift(input: {
  staticMap?: Record<string, number>;
  liveMap?: Record<string, number>;
  unitFiles?: readonly string[];
  browserFiles?: readonly string[];
  shardCount?: number;
  budgets?: CiPerfBudgets;
}): StaticDriftReport;
export function evaluateRunPerformance(input: {
  run: { id: number; event: string; head_branch: string; head_sha: string; run_attempt?: number; run_started_at?: string; created_at?: string; updated_at?: string };
  jobs: Array<{
    name: string;
    conclusion?: string | null;
    started_at?: string | null;
    completed_at?: string | null;
    steps?: Array<{ name?: string; started_at?: string | null; completed_at?: string | null }>;
  }>;
  recentNormalWallSecs?: number[];
  staticDrift?: StaticDriftReport | null;
  budgets?: CiPerfBudgets;
}): AuditResult;
export function nextStreakState(
  prev: Partial<StreakState>,
  next: { runId: number; status: 'ok' | 'warn' | 'alert'; inconclusive?: boolean; regression?: 'ok' | 'warn' | 'alert' | null },
): { state: StreakState; issueAction: 'none' | 'create' | 'refresh' | 'escalate' | 'close' };
export function renderAuditMarkdown(input: {
  audit: AuditResult;
  runUrl: string;
  staticDrift: StaticDriftReport | null;
  streak: StreakState | null;
}): string;

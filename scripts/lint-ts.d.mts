export type LintRule =
  | 'ts-ignore'
  | 'ts-expect-error'
  | 'ts-nocheck'
  | 'as-any'
  | 'explicit-any'
  | 'as-unknown-as-baseline'
  | 'test-only'
  | 'debugger'
  | 'console-debug';

export interface LintViolation {
  file: string;
  rule: LintRule;
  line: number;
  column: number;
  detail: string;
}

export interface FileLintResult {
  file: string;
  lines: number;
  violations: Array<Omit<LintViolation, 'file'>>;
  explicitAnyLocations: Array<{ line: number; column: number; detail: string }>;
  asUnknownAsLocations: Array<{ line: number; column: number }>;
}

export interface BaselineStatus {
  actual: number;
  limit: number;
  filesWithHits: number;
  reducible: Array<{ file: string; actual: number; baseline: number }>;
}

export interface DirSizeStat {
  files: number;
  totalLines: number;
  over1000: number;
  over2000: number;
  over3000: number;
}

export interface LintRunResult {
  ok: boolean;
  emptyTarget: boolean;
  elapsedMs: number;
  scannedProdFiles: number;
  scannedTestFiles: number;
  violations: LintViolation[];
  baselines: {
    asUnknownAs: BaselineStatus;
    explicitAny: BaselineStatus;
  };
  oversized: {
    top: Array<{ file: string; lines: number }>;
    over1000Count: number;
    over2000Count: number;
    over3000Count: number;
    byDir: Record<string, DirSizeStat>;
  };
}

export const DEFAULT_PROD_DIRS: readonly string[];
export const DEFAULT_TEST_DIRS: readonly string[];
export const EXPLICIT_ANY_BASELINE: Readonly<Record<string, number>>;
export const AS_UNKNOWN_AS_BASELINE: Readonly<Record<string, number>>;

export function lintSourceText(
  filePath: string,
  sourceText: string,
  options?: { isTestFile?: boolean },
): FileLintResult;

export function runLintTs(options?: {
  rootDir?: string;
  prodDirs?: readonly string[];
  testDirs?: readonly string[];
  asUnknownAsBaseline?: Readonly<Record<string, number>>;
  explicitAnyBaseline?: Readonly<Record<string, number>>;
  topN?: number;
}): LintRunResult;

export function formatLintOutput(result: LintRunResult, options?: { report?: boolean }): string;

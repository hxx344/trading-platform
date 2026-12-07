// Shapes of 《目标版本回退兼容性只读预览》 (docs/update.md 第 5 节), apart from the Node side so the page can import them.

/** compatible: nothing to do; blocking: the old version fails or loses control of state unless handled first; manual: a step is required; unknown: not provable read-only. */
export type RollbackVerdict = 'compatible' | 'blocking' | 'manual' | 'unknown';
export const ROLLBACK_VERDICTS: readonly RollbackVerdict[] = ['blocking', 'unknown', 'manual', 'compatible'];

export interface RollbackSource { file: string; section: string }

export interface RollbackItem {
  id: string;
  /** The rule applies when the target is earlier than this version and the current version is not. */
  before: string;
  verdict: RollbackVerdict;
  title: string;
  detail: string;
  /** Manual steps before rolling back; empty when the rule does not concern the current state. */
  steps: string[];
  /** What the read-only state showed: field names and counts only, never values. */
  evidence: string[];
  sources: RollbackSource[];
}

export interface RollbackPreviewUnsupported {
  supported: false;
  current: string;
  target: string;
  reviewedThrough: string;
  reason: string;
}

export interface RollbackPreviewReport {
  supported: true;
  current: string;
  target: string;
  reviewedThrough: string;
  overall: RollbackVerdict;
  counts: Record<RollbackVerdict, number>;
  items: RollbackItem[];
  checkedAt: number;
}

export type RollbackPreview = RollbackPreviewUnsupported | RollbackPreviewReport;

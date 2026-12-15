// Lightweight Node 24 test reporter: emits per-file duration_ms for passed test files with zero extra test runs.
import { relative, sep } from 'node:path';

export default async function* timingReporter(source) {
  yield* timingReporterForRoot(source, process.cwd());
}

export async function* timingReporterForRoot(source, root) {
  const timings = {};
  for await (const event of source) {
    if (event.type !== 'test:summary') continue;
    const data = event.data;
    if (!data || data.success !== true || typeof data.file !== 'string') continue;
    const ms = data.duration_ms;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
    const rel = relative(root, data.file).split(sep).join('/');
    if (!rel || rel.startsWith('..')) continue;
    timings[rel] = Math.max(1, Math.round(ms));
  }
  const sorted = Object.fromEntries(Object.entries(timings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  yield JSON.stringify(sorted, null, 2) + '\n';
}

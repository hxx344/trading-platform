import { hash } from 'node:crypto';
import { hotfixFor, type Finding } from './evidence.ts';

export interface Sample {
  head_branch: string;
  head_sha: string;
  first: string | null;
  conclusion: string | null;
  head_commit?: { message?: string };
  seconds?: number;
}

function rate(values: (boolean | undefined)[]) {
  const known = values.filter(v => v !== undefined);
  const count = known.filter(Boolean).length;
  return { count, total: known.length, unknown: values.length - known.length,
    percent: known.length ? Math.round(count * 1000 / known.length) / 10 : null };
}

export function windowMetrics(main: Sample[], release: Sample[]) {
  const durations = main.flatMap(r => r.seconds === undefined ? [] : [r.seconds]).sort((a, b) => a - b);
  const success = (outcome: string | null) => outcome === null ? undefined : outcome === 'success';
  return {
    firstCI: rate(main.map(r => success(r.first))),
    ciP90Seconds: durations.length ? durations[Math.ceil(durations.length * 0.9) - 1] : null,
    firstRelease: rate(release.map(r => success(r.first))),
    finalRelease: rate(release.map(r => success(r.conclusion))),
    emergency: rate(release.filter(r => r.conclusion === 'success').map(r => {
      const marker = hotfixFor(r.head_commit?.message ?? '');
      return marker ? marker !== '无' : undefined;
    })),
  };
}

export function reviewMetrics(reviews: { findings: Finding[] }[]) {
  const causes = new Set<string>();
  const repeats: string[] = [];
  for (const review of reviews) for (const item of review.findings) {
    if (causes.has(item.cause)) repeats.push(item.cause);
    causes.add(item.cause);
  }
  const findings = reviews.flatMap(r => r.findings);
  return { records: reviews.length, registeredRegressions: rate(findings.map(f => Boolean(f.file && f.title))),
    duplicateCauses: [...new Set(repeats)].sort(), repeatCount: repeats.length };
}

// Exact, non-trivial consecutive lines. Report only paths/line numbers. Never include source text.
export function duplicates(files: Iterable<[string, string]>, width = 12) {
  const seen = new Map<string, { file: string; line: number }[]>();
  const pairs = new Map<string, { first: { file: string; line: number }; second: { file: string; line: number } }>();
  for (const [file, source] of files) {
    const lines = source.split(/\r?\n/).map((line, i) => ({ text: line.trim(), line: i + 1 }))
      .filter(l => l.text.length >= 10 && !/^(?:\/\/|\/\*|\*|import\b|export\s+type\b)/.test(l.text));
    for (let i = 0; i <= lines.length - width; i++) {
      const key = hash('sha256', lines.slice(i, i + width).map(l => l.text).join('\n'));
      const sources = seen.get(key) ?? [];
      if (sources.some(s => s.file === file)) continue;
      const second = { file, line: lines[i].line };
      for (const first of sources) {
        const pair = first.file + '\n' + file;
        if (!pairs.has(pair)) pairs.set(pair, { first, second });
      }
      sources.push(second);
      seen.set(key, sources);
    }
  }
  return { filePairs: pairs.size, examples: [...pairs.values()].slice(0, 20) };
}

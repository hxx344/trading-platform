// Launched by test.ts with --import=test-stdout-guard.mjs. Node propagates that
// preload to each file process. The separated executor file stays on the CLI.
import { writeFileSync } from 'node:fs';
import { run } from 'node:test';
import { dot } from 'node:test/reporters';
import timingReporter from './test-timing-reporter.mjs';

const [destination, workers, ...files] = process.argv.slice(2);
if (!destination || !files.length) throw new Error('缺少单测计时路径或文件');
const summaries = [];
let success = false;
const results = run({
  files, concurrency: Number(workers) || true, isolation: 'process',
  setup(reporter) {
    reporter.on('test:summary', data => {
      if (data.file === undefined) success = data.success;
      else summaries.push({ type: 'test:summary', data });
    });
  },
});
for await (const line of results.compose(dot)) process.stdout.write(line);
for await (const json of timingReporter(summaries)) writeFileSync(destination, json);
process.exitCode = success ? 0 : 1;

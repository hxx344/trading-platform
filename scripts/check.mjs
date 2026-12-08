// Parallel type-check runner for server (`tsconfig.json`) and web (`web/tsconfig.json`).
// Uses per-worktree incremental buildinfo in os.tmpdir() by default (pass `--no-incremental` for a cold full check).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const noIncremental = process.argv.includes('--no-incremental');
const root = resolve(process.cwd());
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

const cacheDir = noIncremental
  ? null
  : join(tmpdir(), 'trading-platform-tsc', createHash('sha256').update(root).digest('hex').slice(0, 12));
if (cacheDir) mkdirSync(cacheDir, { recursive: true });

function runProject(name, projectFile, buildInfoName) {
  const args = [tscBin, '-p', projectFile];
  if (cacheDir) args.push('--incremental', '--tsBuildInfoFile', join(cacheDir, buildInfoName));
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (error) => {
      resolvePromise({ name, code: 1, output: `${error instanceof Error ? error.message : String(error)}\n` });
    });
    child.on('close', (code) => {
      resolvePromise({ name, code: code ?? 1, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

const results = await Promise.all([
  runProject('server', 'tsconfig.json', 'server.tsbuildinfo'),
  runProject('web', 'web/tsconfig.json', 'web.tsbuildinfo'),
]);

let failed = false;
for (const res of results) {
  if (res.output) process.stderr.write(res.output);
  if (res.code !== 0) failed = true;
}
process.exitCode = failed ? 1 : 0;

// Tests for the headless agy runner: strict env allowlist, stream input and final result parsing,
// real child-process execution via a Node stub (happy path + schema file cleanup, auth_expired, timeout kill,
// abort cancellation, stdout overflow kill, missing binary ENOENT).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSafeChildEnv, createAgyCliRunner, parseAgyStreamResult } from '../src/options/ai-runner.ts';

let stubSeq = 0;
function writeStub(dir: string, code: string): string {
  const file = join(dir, `agy-stub-${++stubSeq}.mjs`);
  writeFileSync(file, code, 'utf8');
  return file;
}

test('buildSafeChildEnv：仅保留白名单变量，剔除交易密钥与无关环境，支持 TP_OPTIONS_AI_HOME', () => {
  const env = buildSafeChildEnv({
    PATH: '/usr/bin',
    HOME: '/home/default',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    TP_OPTIONS_AI_HOME: '/var/lib/agy-home',
    BYBIT_API_SECRET: 'super-secret',
    GEMINI_API_KEY: 'should-not-leak',
    TP_SESSION_SECRET: 'nope',
    AWS_SECRET_ACCESS_KEY: 'nope',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.HOME, '/var/lib/agy-home');
  assert.equal(env.BYBIT_API_SECRET, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.TP_SESSION_SECRET, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
});

const resultFrame = (result: object) => JSON.stringify({ event: 'result', result });

test('解析 agy 最终事件中的结构化提案、身份失效与中断', () => {
  const ok1 = parseAgyStreamResult(resultFrame({ status: 'SUCCESS', conversation_id: 'c1', structured_output: { action: 'wait' }, usage: { input: 100 } }), '');
  assert.equal(ok1.ok, true);
  if (ok1.ok) {
    assert.deepEqual(ok1.output, { action: 'wait' });
    assert.equal(ok1.conversationId, 'c1');
    assert.deepEqual(ok1.usage, { input: 100 });
  }

  const ok2 = parseAgyStreamResult(resultFrame({ status: 'SUCCESS', response: '{"action":"hold"}' }), '');
  assert.equal(ok2.ok, true);
  if (ok2.ok) assert.deepEqual(ok2.output, { action: 'hold' });

  const auth1 = parseAgyStreamResult(resultFrame({ status: 'ERROR', error: 'Authentication required (code: -32000)' }), '');
  assert.equal(auth1.ok, false);
  if (!auth1.ok) assert.equal(auth1.kind, 'auth_expired');

  const auth2 = parseAgyStreamResult('', 'Error: Credentials expired, please sign in');
  assert.equal(auth2.ok, false);
  if (!auth2.ok) assert.equal(auth2.kind, 'auth_expired');

  const progress = JSON.stringify({ event: 'step_update', step_update: { text_delta: 'synthetic-private-position' } });
  const complete = resultFrame({ status: 'SUCCESS', structured_output: { action: 'wait' } });
  for (const stream of [progress, progress + '\ninvalid', [progress, complete, complete].join('\n')]) {
    const parsed = parseAgyStreamResult(stream, '');
    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.kind, 'invalid_output');
      assert.doesNotMatch(parsed.message, /synthetic-private-position/);
    }
  }

  const cancelled = parseAgyStreamResult(resultFrame({ status: 'CANCELED', error: 'user interrupted' }), '');
  assert.equal(cancelled.ok, false);
  if (!cancelled.ok) assert.equal(cancelled.kind, 'cancelled');
});

test('agy 通过独立管道接收完整多行输入，进程参数仅包含选项，结束后移除 schema', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ai-runner-ok-'));
  const workDir = join(dir, 'work');
  try {
    const stub = writeStub(dir, `
      import { readFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      const schemaIdx = args.indexOf('--json-schema');
      const schemaPath = schemaIdx >= 0 ? args[schemaIdx + 1] : '';
      const schemaText = schemaPath ? readFileSync(schemaPath, 'utf8') : '';
      const settingsIdx = args.indexOf('--settings');
      const settingsVal = settingsIdx >= 0 ? args[settingsIdx + 1] : '';
      process.stdin.setEncoding('utf8');
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      const frames = input.trimEnd().split('\\n').map(line => JSON.parse(line));
      process.stdout.write(JSON.stringify({ event: 'init' }) + '\\n');
      process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { text_delta: 'ignore' } }) + '\\n');
      const result = {
        status: 'SUCCESS',
        conversation_id: 'conv-test-1',
        structured_output: {
          echoArgs: args,
          frames,
          settingsVal,
          hasSchema: schemaText.includes('"action"'),
          leakedSecret: process.env.SECRET_SHOULD_NOT_EXIST ?? null,
        },
      };
      process.stdout.write(JSON.stringify({ event: 'result', result }) + '\\n');
    `);
    const runner = createAgyCliRunner({
      bin: process.execPath,
      baseArgs: [stub],
      workDir,
      envSource: { ...process.env, SECRET_SHOULD_NOT_EXIST: 'top-secret' },
    });
    const multilinePrompt = '你是期权助手\n包含 "双引号" 与 \'单引号\' 以及 --flag 文本';
    const res = await runner.run({
      runId: 'run001',
      prompt: multilinePrompt,
      schema: { type: 'object', properties: { action: { type: 'string' } } },
      timeoutMs: 10_000,
      model: 'gemini-2.5-pro',
      effort: 'medium',
      signal: new AbortController().signal,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      const out = res.output as { echoArgs: string[]; frames: unknown[]; settingsVal: string; hasSchema: boolean; leakedSecret: string | null };
      assert.deepEqual(out.frames, [{ event: 'user', message: { content: multilinePrompt } }]);
      assert.ok(out.echoArgs.every(arg => !arg.includes('你是期权助手')));
      assert.ok(!out.echoArgs.includes('-p'));
      assert.equal(out.settingsVal, '{"toolPermission":"strict"}');
      for (const flag of ['--input-format', '--output-format']) {
        assert.equal(out.echoArgs[out.echoArgs.indexOf(flag) + 1], 'stream-json');
      }
      assert.ok(!out.echoArgs.includes('--disable-slash-commands'));
      assert.ok(out.echoArgs.includes('--mode') && out.echoArgs.includes('plan'));
      assert.ok(out.echoArgs.includes('--sandbox'));
      assert.ok(out.echoArgs.includes('--model') && out.echoArgs.includes('gemini-2.5-pro'));
      assert.ok(out.echoArgs.includes('--effort') && out.echoArgs.includes('medium'));
      assert.equal(out.hasSchema, true);
      assert.equal(out.leakedSecret, null, '父进程密钥不得传入子进程');
    }
    // Empty or oversized (>96 KiB) prompts are refused before spawning or creating temp schema files
    const emptyRes = await runner.run({ runId: 'run-empty', prompt: '   \n ', schema: {}, timeoutMs: 10_000, signal: new AbortController().signal });
    assert.equal(emptyRes.ok, false);
    if (!emptyRes.ok) assert.equal(emptyRes.kind, 'exec_error');
    const hugeRes = await runner.run({ runId: 'run-huge', prompt: '中'.repeat(40_000), schema: {}, timeoutMs: 10_000, signal: new AbortController().signal });
    assert.equal(hugeRes.ok, false);
    if (!hugeRes.ok) assert.equal(hugeRes.kind, 'exec_error');
    assert.equal(existsSync(join(workDir, 'schema-run001.json')), false, '临时 schema 文件须在结束后删除');
    assert.deepEqual(readdirSync(workDir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createAgyCliRunner：凭据过期、主动取消、stdout 超限、缺少二进制文件均按分类收尾', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ai-runner-err-'));
  const workDir = join(dir, 'work');
  try {
    // 1) auth_expired
    const authStub = writeStub(dir, `
      process.stderr.write('Authentication required: please sign in');
      process.exit(1);
    `);
    const authRunner = createAgyCliRunner({ bin: process.execPath, baseArgs: [authStub], workDir });
    const authRes = await authRunner.run({ runId: 'r-auth', prompt: 'x', schema: {}, timeoutMs: 10_000, signal: new AbortController().signal });
    assert.equal(authRes.ok, false);
    if (!authRes.ok) assert.equal(authRes.kind, 'auth_expired');

    // 2) abort cancellation kills hung child
    const hangStub = writeStub(dir, `
      setInterval(() => {}, 1000);
    `);
    const hangRunner = createAgyCliRunner({ bin: process.execPath, baseArgs: [hangStub], workDir });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 120);
    const cancelRes = await hangRunner.run({ runId: 'r-cancel', prompt: 'x', schema: {}, timeoutMs: 15_000, signal: controller.signal });
    assert.equal(cancelRes.ok, false);
    if (!cancelRes.ok) assert.equal(cancelRes.kind, 'cancelled');
    assert.equal(existsSync(join(workDir, 'schema-r-cancel.json')), false);

    // 3) stdout exceeds maxStdoutBytes -> output_limit
    const floodStub = writeStub(dir, `
      process.stdout.write('A'.repeat(4096));
    `);
    const floodRunner = createAgyCliRunner({ bin: process.execPath, baseArgs: [floodStub], workDir, maxStdoutBytes: 512 });
    const floodRes = await floodRunner.run({ runId: 'r-flood', prompt: 'x', schema: {}, timeoutMs: 10_000, signal: new AbortController().signal });
    assert.equal(floodRes.ok, false);
    if (!floodRes.ok) assert.equal(floodRes.kind, 'output_limit');

    // 4) timeout kills hung child
    const timeoutRunner = createAgyCliRunner({ bin: process.execPath, baseArgs: [hangStub], workDir, timeoutGraceMs: 20 });
    const timeoutRes = await timeoutRunner.run({ runId: 'r-timeout', prompt: 'x', schema: {}, timeoutMs: 120, signal: new AbortController().signal });
    assert.equal(timeoutRes.ok, false);
    if (!timeoutRes.ok) assert.equal(timeoutRes.kind, 'timeout');
    assert.equal(existsSync(join(workDir, 'schema-r-timeout.json')), false);

    // 5) missing binary -> not_found
    const missingRunner = createAgyCliRunner({ bin: join(dir, 'does-not-exist-agy-bin'), workDir });
    const missingRes = await missingRunner.run({ runId: 'r-miss', prompt: 'x', schema: {}, timeoutMs: 10_000, signal: new AbortController().signal });
    assert.equal(missingRes.ok, false);
    if (!missingRes.ok) assert.equal(missingRes.kind, 'not_found');

    const failedStub = writeStub(dir, `
      process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: { action: 'wait' } } }));
      process.exitCode = 1;
    `);
    const failedRunner = createAgyCliRunner({ bin: process.execPath, baseArgs: [failedStub], workDir });
    const failed = await failedRunner.run({ runId: 'r-exit', prompt: 'x', schema: {}, timeoutMs: 10_000, signal: new AbortController().signal });
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.equal(failed.kind, 'exec_error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

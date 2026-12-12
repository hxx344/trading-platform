import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './helpers/temp-dir.ts';
import { labRounds } from '../tools/varlighter/lab-rounds.ts';

function setup(t: TestContext, limit = 12) {
  const dir = makeTempDir('lab-rounds-', t);
  const owner = randomUUID(), automationId = randomUUID(), next = randomUUID(), newId = randomUUID();
  const state = join(dir, 'rotation.json');
  writeFileSync(state, JSON.stringify({ owner, automationId, limit, lastTo: 100, generation: 1,
    completed: 0, ids: [], running: null, pending: null, previous: null }));
  const act = (actor: string, ...args: string[]) => labRounds(dir, actor, args);
  const begin = () => act(owner, 'begin', automationId).running!;
  function evidence(run: string, from: number, override = {}) {
    const id = 'replay-' + run;
    const row = { id, owner, generation: 1, source: 'server', status: 'done', run, from, to: from + 1,
      file: id + '.json', version: 4, samples: 1, conclusion: '无配对', ...override };
    appendFileSync(join(dir, 'experiments.jsonl'), JSON.stringify(row) + '\n');
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ ...row, result: { signals: 0 } }));
    return id;
  }
  function complete(from: number) {
    const run = begin();
    evidence(run, from);
    return act(owner, 'finish', run);
  }
  return { owner, automationId, next, newId, act, begin, evidence, complete, state, dir };
}

test('只允许当前会话领一轮，失败恢复、重复、无证据、错代、旧窗口均不多计', t => {
  const { act, owner, next, automationId, newId, begin, evidence, complete, dir } = setup(t);
  assert.throws(() => act(next, 'begin', automationId));
  assert.throws(() => act(owner, 'begin', newId));
  const run = begin();
  assert.throws(begin);
  assert.throws(() => act(next, 'abort', run));
  assert.throws(() => act(owner, 'abort', randomUUID()));
  const id = evidence(run, 100);
  assert.equal(act(owner, 'finish', run).completed, 1);
  assert.throws(() => act(owner, 'finish', run));
  for (const bad of [{ owner: next }, { generation: 0 }, { status: 'failed' }, { source: 'local' },
    { samples: 0 }, { from: 100 }, { to: 101 }, { id, file: id + '.json' }]) {
    const token = begin();
    evidence(token, 101, bad);
    assert.throws(() => act(owner, 'finish', token));
    assert.equal(act(owner, 'abort', token).completed, 1);
  }
  const token = begin();
  const file = evidence(token, 101);
  writeFileSync(join(dir, file + '.json'), '{}');
  assert.throws(() => act(owner, 'finish', token), /明细/);
  evidence(token, 101);
  assert.throws(() => act(owner, 'finish', token), /唯一/);
  act(owner, 'abort', token);
  assert.equal(complete(101).completed, 2);
});

test('跨过八条展示历史，12 轮即封存，只有该候选能接班并继承窗口截止', t => {
  const { act, begin, complete, owner, automationId, next, newId } = setup(t);
  for (let i = 0; i < 11; i++) assert.equal(complete(100 + i).pending, null);
  const { pending, completed } = complete(111);
  assert.equal(completed, 12);
  assert.throws(begin);
  const ticket = pending!.ticket;
  assert.throws(() => act(next, 'bind', ticket, next));
  act(owner, 'bind', ticket, next);
  assert.throws(() => act(owner, 'bind', ticket, randomUUID()));
  assert.throws(() => act(next, 'accept', ticket, newId));
  assert.throws(() => act(next, 'stage', ticket, automationId));
  act(next, 'stage', ticket, newId);
  assert.throws(() => act(next, 'begin', newId));
  assert.throws(() => act(randomUUID(), 'accept', ticket, newId));
  assert.throws(() => act(next, 'accept', ticket, randomUUID()));
  const after = act(next, 'accept', ticket, newId);
  assert.equal(after.completed, 0);
  assert.equal(after.generation, 2);
  assert.equal(after.lastTo, 112);
  assert.deepEqual(after.previous, { owner, automationId });
  assert.throws(begin);
  assert.throws(() => act(owner, 'reset', ticket));
  assert.ok(act(next, 'begin', newId).running);
});

test('撤销失败交班后迟到请求无效，损坏的状态文件保持不变', t => {
  const { act, owner, next, newId, complete, state } = setup(t, 1);
  const ticket = complete(100).pending!.ticket;
  act(owner, 'bind', ticket, next);
  act(next, 'stage', ticket, newId);
  const retry = act(owner, 'reset', ticket);
  assert.notEqual(retry.pending!.ticket, ticket);
  assert.throws(() => act(next, 'accept', ticket, newId));
  const raw = JSON.stringify({ ...retry, pending: null });
  writeFileSync(state, raw);
  assert.throws(() => act(owner, 'begin', retry.automationId), /异常/);
  assert.equal(readFileSync(state, 'utf8'), raw);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_REBALANCE_CONFIG, PAIR_PRESETS, pairKey } from '../../src/crossex/pair.ts';
import { riskCommands } from '../src/crossex/risk-commands.ts';

test('CX-FRESH-REVOKE 过期关闭调仓只撤本组已存授权，不夹带编辑、不改组合、不开放新授权', async () => {
  const [pair, other] = PAIR_PRESETS;
  const config = { ...DEFAULT_REBALANCE_CONFIG, enabled: true, intervalMin: 15 };
  const state = {
    bindingVersion: 'bound', revision: 7, account: null, accountError: '账户现场已过期，请刷新',
    rebalance: { config, authorizedPair: pairKey(pair) },
  };
  const writes = [];
  const commands = {
    state, activePair: pair, unavailable: true, canDisableRebalance: true,
    perform: work => work(), tradeInvalid: () => false,
    write: async (operation, body) => { writes.push({ operation, body }); return 'submitted'; },
  };
  const changed = { ...config, intervalMin: 30 };
  const stop = { ...changed, enabled: false };
  assert.equal(await riskCommands(commands).saveRebalanceConfig(changed, pair), false);
  assert.equal(await riskCommands(commands).saveRebalanceConfig(stop, other), false);
  assert.equal(await riskCommands({ ...commands, canDisableRebalance: false }).saveRebalanceConfig(stop, pair), false);
  assert.deepEqual(writes, []);
  assert.equal(await riskCommands(commands).saveRebalanceConfig(stop, pair), true);
  assert.equal(writes.length, 1);
  const [{ operation, body }] = writes;
  assert.equal(operation, 'rebalance-config');
  assert.equal(body.activePair, undefined);
  assert.equal(body.bindingVersion, state.bindingVersion);
  assert.equal(body.revision, state.revision);
  assert.equal(body.config.enabled, false);
  assert.equal(body.config.intervalMin, 15);
});

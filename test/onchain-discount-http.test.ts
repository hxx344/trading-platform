import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import type { ModuleJsonReply, ModuleReply, ModuleRequest } from '../src/module-routes.ts';
import { createOnchainDiscountFeed } from '../src/onchain-discount/feed.ts';
import { onchainDiscountHttp } from '../src/onchain-discount/http.ts';
import { createRedactor } from '../src/read-redact.ts';

function asJson(reply: ModuleReply): ModuleJsonReply {
  assert.ok('status' in reply, 'expected JSON reply');
  return reply as ModuleJsonReply;
}

function makeReq(
  method: 'GET' | 'POST',
  path: string,
  access: 'session' | 'read-token' = 'session',
  body?: unknown,
): ModuleRequest {
  const base = {
    method,
    url: new URL(`http://127.0.0.1:4720${path}`),
    params: [],
    signal: new AbortController().signal,
    readJson: async () => body ?? {},
    guardReply: () => null,
  };
  if (access === 'read-token') {
    return { ...base, access: 'read-token' };
  }
  return { ...base, access: 'session', sessionId: 'sess-1' };
}

test('onchainDiscountHttp 覆盖全部只读/写路由校验、只读令牌投影零别名污染与 404 fallback', async () => {
  let now = 1_767_100_000_000;
  const feed = createOnchainDiscountFeed({
    dir: ':memory:',
    clock: () => now,
    alertRobotName: '行情告警机器人',
    alertOutboxAvailable: true,
    alertSendTest: async () => undefined,
    clients: {
      fetchTopMarkets: async () => ({ coins: [], updatedAt: now, fresh: true }),
      fetchSpotReferences: async () => new Map(),
      fetchDexSnapshots: async () => new Map(),
      fetchSupplySnapshots: async () => new Map(),
      scanEvmMintForensics: async () => ({
        summary: {
          status: 'ok', scannedFromBlock: 1, scannedToBlock: 2,
          mintEventCount1h: 0, mintAmount1h: 0, mintUsd1h: 0, burnAmount1h: 0, netMintAmount1h: 0,
          mintPctOfSupply1h: 0, mintToLiquidityRatio: 0, maxRecipientSoldRatio: null,
          topRecipients: [], scannedAt: now, error: null,
        },
        events: [],
      }),
      getSourceHealth: () => [],
      close: async () => undefined,
    },
  });

  const http = onchainDiscountHttp({
    state: () => feed.stateView(),
    detail: (id, range) => feed.detailView(id, range),
    refresh: (targetId, signal) => feed.refreshNow(targetId, signal),
    setSampling: enabled => feed.setSamplingEnabled(enabled),
    saveTarget: input => feed.saveTarget(input),
    deleteTarget: id => feed.deleteTarget(id),
    alertsView: () => feed.alertsView(),
    saveAlerts: body => feed.saveAlerts(body),
    testAlert: () => feed.testAlert(),
  });

  const route = (method: 'GET' | 'POST', path: string) =>
    http.routes.find(r => r.method === method && r.path === path)!;

  // 1. GET state (session & read-token 零别名污染)
  const stateSession = asJson(await route('GET', '/api/onchain-discount/state').handle(makeReq('GET', '/api/onchain-discount/state', 'session')));
  assert.equal(stateSession.status, 200);
  const stateReadToken = asJson(await route('GET', '/api/onchain-discount/state').handle(makeReq('GET', '/api/onchain-discount/state', 'read-token')));
  assert.equal(stateReadToken.status, 200);
  const aliases: Array<[string, string]> = [];
  const redactor = createRedactor(Buffer.alloc(32, 0x33), (alias, orig) => { aliases.push([alias, orig]); });
  const masked = JSON.stringify(redactor(stateReadToken.body));
  assert.equal(aliases.length, 0, `public read-token 投影不应写入全局别名表，实际：${JSON.stringify(aliases)}`);
  assert.doesNotMatch(masked, /0x[0-9a-fA-F]{40}/);

  // 2. GET detail 参数校验 + read-token 支持
  const badDetail = asJson(await route('GET', '/api/onchain-discount/detail').handle(makeReq('GET', '/api/onchain-discount/detail?id=curated:1:wtao&range=999d', 'session')));
  assert.equal(badDetail.status, 400);
  const okDetail = asJson(await route('GET', '/api/onchain-discount/detail').handle(makeReq('GET', '/api/onchain-discount/detail?id=curated:1:wtao&range=24h', 'read-token')));
  assert.equal(okDetail.status, 200);

  // 3. 只读令牌访问 /alerts 与所有 POST 写接口均被 403 拒绝
  for (const [m, p] of [
    ['GET', '/api/onchain-discount/alerts'],
    ['POST', '/api/onchain-discount/refresh'],
    ['POST', '/api/onchain-discount/sampling'],
    ['POST', '/api/onchain-discount/targets/save'],
    ['POST', '/api/onchain-discount/targets/delete'],
    ['POST', '/api/onchain-discount/alerts/config'],
    ['POST', '/api/onchain-discount/alerts/test'],
  ] as const) {
    await assert.rejects(
      async () => route(m, p).handle(makeReq(m, p, 'read-token', {})),
      err => err instanceof ContractError && err.status === 403,
      `${m} ${p} 应拒绝只读令牌`,
    );
  }

  // 4. session 增删自定义标的与保存告警配置
  const saved = asJson(await route('POST', '/api/onchain-discount/targets/save').handle(makeReq('POST', '/api/onchain-discount/targets/save', 'session', {
    anchorSymbol: 'NEAR',
    tokenSymbol: 'wNEAR',
    chainId: 1,
    tokenAddress: '0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4',
    decimals: 24,
    category: 'bridged',
    protocol: 'Rainbow Bridge',
  })));
  assert.equal(saved.status, 200);

  const samplingOff = asJson(await route('POST', '/api/onchain-discount/sampling').handle(makeReq('POST', '/api/onchain-discount/sampling', 'session', { enabled: false })));
  assert.equal(samplingOff.status, 200);
  assert.equal((samplingOff.body as { samplingEnabled: boolean }).samplingEnabled, false);

  const alertSaved = asJson(await route('POST', '/api/onchain-discount/alerts/config').handle(makeReq('POST', '/api/onchain-discount/alerts/config', 'session', {
    enabled: true,
    minDiscountPct: 4,
    recoverDiscountPct: 1.5,
    minLiquidityUsd: 100_000,
    overmintSupplyJumpPct: 5,
    alertVerdicts: ['overmint', 'mint_and_dump', 'dump'],
    cooldownMinutes: 20,
    includeStablecoins: false,
    notifyRecovery: true,
  })));
  assert.equal(alertSaved.status, 200);

  const alertTest = asJson(await route('POST', '/api/onchain-discount/alerts/test').handle(makeReq('POST', '/api/onchain-discount/alerts/test', 'session', {})));
  assert.equal(alertTest.status, 200);

  // 5. Fallback 返回 404
  const fb = asJson(await http.fallbacks![0]!.handle(makeReq('GET', '/api/onchain-discount/unknown', 'session')));
  assert.equal(fb.status, 404);

  feed.close();
});

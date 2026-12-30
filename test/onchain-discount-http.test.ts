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

test('P1-9 / P2-5: 写路由拒绝非数字 chainId 与无规格自定义 lst_exchange_rate，trim 删除 ID 校验 requestId，且 /detail 只读投影零别名污染', async () => {
  const now = 1_767_100_000_000;
  const leakAddr = '0x9999999999999999999999999999999999999999';
  const leakTx = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd';

  const feed = createOnchainDiscountFeed({
    dir: ':memory:',
    clock: () => now,
    alertRobotName: '行情告警机器人',
    alertOutboxAvailable: true,
    alertSendTest: async () => undefined,
    clients: {
      fetchTopMarkets: async () => ({ coins: [], updatedAt: now, fresh: true }),
      fetchSpotReferences: async () => new Map([
        ['TAO', { anchorSymbol: 'TAO', priceUsd: 160, quorum: 'multi_venue', venueCount: 2, dispersionPct: 0.2, venues: [], updatedAt: now }],
      ]),
      fetchDexSnapshots: async () => new Map([
        ['curated:1:wtao', {
          onchainPriceUsd: 100,
          totalLiquidityUsd: 1_000_000,
          poolCount: 1,
          primaryPool: null,
          volumeM5Usd: 200_000,
          volumeH1Usd: 1_500_000,
          volumeH24Usd: 3_000_000,
          buysM5: 5,
          sellsM5: 45,
          buysH1: 20,
          sellsH1: 180,
          sellPressureM5: 0.9,
          sellPressureH1: 0.9,
          volumeSpikeRatio: 12,
          volumeToLiquidity1h: 1.5,
          priceChangeM5Pct: -20,
          priceChangeH1Pct: -37.5,
          fetchedAt: now,
        }],
      ]),
      fetchSupplySnapshots: async () => new Map([
        ['curated:1:wtao', {
          totalSupplyRaw: '220000000000000',
          totalSupplyFormatted: 220_000,
          resolvedDecimals: 9,
          blockNumber: 21_500_000,
          blockTimestampMs: now - 5_000,
          fresh: true,
          onchainExchangeRate: null,
          paused: false,
          rpcLabel: 'eth-fake',
          error: null,
        }],
      ]),
      scanEvmMintForensics: async () => ({
        summary: {
          status: 'ok',
          scannedFromBlock: 21_499_701,
          scannedToBlock: 21_500_000,
          mintEventCount1h: 1,
          mintAmount1h: 20_000,
          mintUsd1h: 3_200_000,
          burnAmount1h: 0,
          netMintAmount1h: 20_000,
          mintPctOfSupply1h: 10,
          mintToLiquidityRatio: 3.2,
          maxRecipientSoldRatio: 0.9,
          topRecipients: [{ address: leakAddr, amountFormatted: 20_000, amountUsd: 3_200_000, transferredOutRatio: 0.9 }],
          scannedAt: now,
          error: null,
        },
        events: [{
          targetId: 'curated:1:wtao',
          chainId: 1,
          txHash: leakTx,
          logIndex: 1,
          blockNumber: 21_499_990,
          blockTimestampMs: now - 10_000,
          recipient: leakAddr,
          amountRaw: '20000000000000',
          amountFormatted: 20_000,
          amountUsd: 3_200_000,
          transferredOutRatio: 0.9,
          observedAt: now,
        }],
      }),
      getSourceHealth: () => [
        { key: 'evm_rpc', label: 'EVM RPC', ok: false, at: now, cooldownUntil: null, error: `rpc failed for ${leakAddr}` },
      ],
      close: async () => undefined,
    },
  });

  await feed.refreshNow('curated:1:wtao');

  const http = onchainDiscountHttp({
    state: () => feed.stateView(),
    detail: (id, range) => feed.detailView(id, range),
    alertsView: () => feed.alertsView(),
    refresh: (targetId, signal) => feed.refreshNow(targetId, signal),
    setSampling: enabled => feed.setSamplingEnabled(enabled),
    saveTarget: input => feed.saveTarget(input),
    deleteTarget: id => feed.deleteTarget(id),
    saveAlerts: body => feed.saveAlerts(body),
    testAlert: () => feed.testAlert(),
  });
  const route = (method: 'GET' | 'POST', path: string) => http.routes.find(r => r.method === method && r.path === path)!;

  // 1) chainId: true 必须被 400 拒绝（不经 Number(true) === 1 放行）
  await assert.rejects(
    async () => route('POST', '/api/onchain-discount/targets/save').handle(makeReq('POST', '/api/onchain-discount/targets/save', 'session', {
      anchorSymbol: 'TAO',
      tokenSymbol: 'xTAO',
      chainId: true,
      tokenAddress: '0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4',
      category: 'bridged',
    })),
    err => err instanceof ContractError && err.status === 400,
  );

  // 2) 自定义无规格 lst_exchange_rate 被 400 ContractError 拒绝
  await assert.rejects(
    async () => route('POST', '/api/onchain-discount/targets/save').handle(makeReq('POST', '/api/onchain-discount/targets/save', 'session', {
      anchorSymbol: 'ETH',
      tokenSymbol: 'xLST',
      chainId: 1,
      tokenAddress: '0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4',
      category: 'lst_exchange_rate',
    })),
    err => err instanceof ContractError && err.status === 400,
  );

  // 3) 保存并带首尾空格删除自定义标的（trim 后正常删除）；非法 requestId 被 400 拒绝
  const savedCustom = asJson(await route('POST', '/api/onchain-discount/targets/save').handle(makeReq('POST', '/api/onchain-discount/targets/save', 'session', {
    anchorSymbol: 'NEAR',
    tokenSymbol: 'wNEAR',
    chainId: 1,
    tokenAddress: '0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4',
    category: 'bridged',
  })));
  assert.equal(savedCustom.status, 200);
  const customId = ((savedCustom.body as { items: Array<{ target: { id: string; tokenSymbol: string } }> }).items.find(i => i.target.tokenSymbol === 'WNEAR')!).target.id;

  await assert.rejects(
    async () => route('POST', '/api/onchain-discount/targets/delete').handle(makeReq('POST', '/api/onchain-discount/targets/delete', 'session', {
      id: customId,
      requestId: 'bad id with spaces!',
    })),
    err => err instanceof ContractError && err.status === 400,
  );
  await assert.rejects(
    async () => route('POST', '/api/onchain-discount/alerts/test').handle(makeReq('POST', '/api/onchain-discount/alerts/test', 'session', {
      requestId: 'bad/req',
    })),
    err => err instanceof ContractError && err.status === 400,
  );

  const deletedTrimmed = asJson(await route('POST', '/api/onchain-discount/targets/delete').handle(makeReq('POST', '/api/onchain-discount/targets/delete', 'session', {
    id: `  ${customId}  `,
  })));
  assert.equal(deletedTrimmed.status, 200);
  assert.equal((deletedTrimmed.body as { items: Array<{ target: { id: string } }> }).items.some(i => i.target.id === customId), false);

  // 4) 带 mintEvents / sourceHealth.error 的 /state 与 /detail 只读投影零别名污染
  const aliases: Array<[string, string]> = [];
  const redactor = createRedactor(Buffer.alloc(32, 0x44), (alias, orig) => { aliases.push([alias, orig]); });
  const statePublic = asJson(await route('GET', '/api/onchain-discount/state').handle(makeReq('GET', '/api/onchain-discount/state', 'read-token')));
  const detailPublic = asJson(await route('GET', '/api/onchain-discount/detail').handle(makeReq('GET', '/api/onchain-discount/detail?id=curated:1:wtao&range=24h', 'read-token')));
  const combinedText = JSON.stringify(redactor({ state: statePublic.body, detail: detailPublic.body }));
  assert.equal(aliases.length, 0, `public read-token /state 与 /detail 投影均不得污染别名表: ${JSON.stringify(aliases)}`);
  assert.equal(combinedText.includes(leakAddr), false);
  assert.equal(combinedText.includes(leakTx), false);

  feed.close();
});

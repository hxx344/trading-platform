// 合成地址和账户，只经注入的匿名 HTTP 替身读取。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { formatAnalyticsExport } from '../src/service/analytics/export.ts';
import { ExternalArbStore } from '../src/service/analytics/external-arb/store.ts';
import { EXTERNAL_ARB_DB_FILE } from '../src/service/analytics/external-arb/types.ts';
import { openAnalytics } from '../src/service/analytics/wiring.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-20T10:00:00Z');
const wallet = '0x' + 'a'.repeat(40);
const other = '0x' + 'b'.repeat(40);
const current = { market_id: 4108, symbol: 'ANT', sign: -1, position: '0.1', realized_pnl: '9999', unrealized_pnl: '-999' };
const legacy = { market_id: 38, symbol: 'ANTHROPIC', sign: 1, position: '0.0000' };
const closed = {
  market_id: 4108, market_symbol: 'ANT', market_kind: 'perps', trade_id_str: '9007199254740993',
  ask_account_id: 80, bid_account_id: 77, is_maker_ask: true, size: '10', price: '100', usd_amount: '1000',
  taker_fee: 350, maker_fee: 120, bid_account_pnl: '20', ask_account_pnl: '-2000', timestamp: NOW - DAY,
};
const payment = { market_id: 4108, funding_id: 101, change: '-1.25', timestamp: (NOW - DAY) / 1_000 };
const account = { account_index: 77, l1_address: wallet, positions: [current] };

function fixture(t: TestContext, reply: (path: string, params: URLSearchParams) => unknown, asset = false) {
  let now = NOW;
  const dir = mkdtempSync(join(tmpdir(), 'tp-ant-rh-'));
  const calls: string[] = [];
  const runtime = openAnalytics({
    dataDir: dir, now: () => now, externalArbSpacingMs: 0,
    asset: {
      history: async () => ({}),
      readExternalArbSources: async () => ({
        evmWallets: [], hyperliquidAddresses: [], binance: null,
        lighterAddresses: asset ? [{ address: wallet, label: '资产 RH' }] : [],
      }),
    },
    externalArbFetcher: async (url, init) => {
      const u = new URL(String(url));
      calls.push(u.hostname + u.pathname);
      if (u.hostname === 'api.hyperliquid.xyz') return Response.json([]);
      assert.equal(init?.method, 'GET');
      assert.equal(init?.redirect, 'manual');
      assert.equal(init?.headers, undefined);
      if (u.hostname === 'mainnet.zklighter.elliot.ai') {
        assert.equal(u.pathname, '/api/v1/account');
        return Response.json({ code: 21100 });
      }
      assert.equal(u.hostname, 'api.rh.lighter.xyz');
      const result = reply(u.pathname.split('/').at(-1)!, u.searchParams);
      return result instanceof Response ? result : Response.json(result);
    },
  });
  t.after(async () => { await runtime.drainClose(); rmSync(dir, { recursive: true, force: true }); });
  const coord = runtime.externalArb!;
  const sync = async (days: 30 | 180 | 365 = 30, scope: 'ant-arb' | 'apyx-onchain-arb' = 'ant-arb') => {
    await coord.triggerSync({ lookbackDays: days, scope });
    await coord.waitForIdle!();
    now += 16_000;
  };
  return { runtime, coord, calls, sync, dir, advance: (ms: number) => { now += ms; } };
}

test('资产 Lighter RH 与手动地址去重，遍历子账户、旧合约和分页，按本侧盈亏、费率 tick 与资金费时间归因', async t => {
  const { runtime, coord, calls, sync } = fixture(t, (path, q) => {
    if (path === 'account') {
      assert.equal(q.get('active_only'), 'false');
      assert.equal(q.get('value'), wallet);
      return q.has('cursor')
        ? { code: 200, total: 2, accounts: [{ ...account, account_index: 78 }] }
        : { code: 200, total: 2, next_cursor: 'sub', accounts: [{ ...account, positions: [
          current, legacy, { symbol: 'ANT/USDG', market_id: 4109 }, { symbol: 'BTC', market_id: 1 },
        ] }] };
    }
    const sub = q.get('account_index') === '78';
    if (path === 'trades') {
      assert.equal(q.get('sort_dir'), 'desc');
      if (sub) return { code: 200, trades: [{ ...closed, bid_account_id: 78, bid_account_pnl: '5' }] };
      if (q.get('market_id') === '38') return { code: 200, trades: [{
        ...closed, market_id: 38, market_symbol: 'ANTHROPIC', bid_account_id: 88, ask_account_id: 77,
        ask_account_pnl: '-10', timestamp: NOW - 10 * DAY,
      }] };
      assert.equal(q.get('market_id'), '4108');
      if (!q.has('cursor')) return { code: 200, trades: [closed], next_cursor: 'older' };
      return { code: 200, trades: [closed, {
        ...closed, trade_id_str: '9007199254740992', timestamp: NOW - 2 * DAY,
        bid_account_pnl: undefined, taker_position_size_before: '0.000', taker_fee: undefined,
      }] };
    }
    assert.equal(path, 'positionFunding');
    return { code: 200, position_fundings: q.get('market_ids') === '4108'
      ? [sub ? { ...payment, change: '2' } : payment] : [] };
  }, true);
  const watch = coord.addWatchWallet({ address: wallet, label: '重复观察', scopes: ['lighter'] });
  await sync(365);
  assert.equal(calls.filter(s => s.endsWith('/account')).length, 3);
  assert.equal(calls.filter(s => s.endsWith('/trades')).length, 4);
  await coord.deleteWatchWallet({ id: watch.id });
  await sync(365);
  const before = calls.length;
  const { report, antRow } = await coord.readReport('30d');
  assert.equal(antRow.dataQuality, 'complete');
  assert.equal(antRow.tradeCount, 4);
  assert.equal(antRow.grossPnlUsd, 15);
  assert.equal(antRow.feesUsd, 0.82);
  assert.equal(antRow.fundingUsd, 0.75);
  assert.equal(antRow.netPnlUsd, 14.93);
  assert.equal(report.antArb.venues.length, 2);
  assert.equal(report.antArb.venues.find(v => v.symbol === 'ANT')?.buyQty, 30);
  assert.equal(report.antArb.venues.find(v => v.symbol === 'ANTHROPIC')?.sellQty, 10);
  assert.equal(report.antArb.snapshots.find(v => v.symbol === 'ANT')?.positionQty, '-0.1');
  assert.equal(report.apyxOnchainArb.summary.enabled, false);
  assert.equal((await coord.readReport('7d')).antRow.netPnlUsd, 25.05);
  const ov = await runtime.views.overview('30d', new AbortController().signal);
  assert.equal(ov.attribution.modules.find(v => v.module === 'ant-arb')?.netPnlUsd, 14.93);
  const exported = formatAnalyticsExport(ov, 'external-arb', 'json', { externalArb: report });
  const snapshots = JSON.parse(exported.body).rows.filter((v: { category: string }) => v.category === 'readonly_snapshot');
  assert.equal(snapshots.length, 3);
  assert.ok(snapshots.every((s: { net_pnl_usd: number | null }) => s.net_pnl_usd === null));
  const rows = JSON.parse(exported.body).rows.filter((v: { category: string }) => v.category === 'venue');
  assert.deepEqual(rows.map((v: { net_pnl_usd: number }) => v.net_pnl_usd).sort(), [-10.12, 25.05]);
  assert.ok(!JSON.stringify(report).includes(wallet) && !exported.body.includes(closed.trade_id_str));
  assert.equal(calls.length, before, '读取和导出均不触发外网请求');
});

test('RH 缺历史、拒读、后页停滞、扩大窗口、归属错配与撤销作用域均不产生完整假象', async t => {
  let phase = 'denied';
  const { coord, calls, sync, dir, advance } = fixture(t, path => {
    if (path === 'account') {
      if (phase === 'removed') return { code: 21100 };
      if (phase === 'wrong') return { code: 200, total: 1, accounts: [{ ...account, l1_address: other }] };
      if (phase === 'short') return { code: 200, total: 2, accounts: [account] };
      return { code: 200, total: 1, accounts: [account] };
    }
    if (phase === 'denied') return new Response(wallet, { status: 403 });
    if (path === 'positionFunding') return phase === 'stuck'
      ? { code: 200, position_fundings: [{ ...payment, market_id: 1 }] }
      : { code: 200, position_fundings: [payment] };
    if (phase === 'stuck') return { code: 200, trades: [closed], next_cursor: 'same' };
    if (phase === 'wrongSide') return { code: 200, trades: [{ ...closed, bid_account_id: 89 }] };
    if (phase === 'limit') return new Response('too many', { status: 429 });
    const old = { ...closed, trade_id_str: '5000', timestamp: NOW - 70 * DAY };
    return { code: 200, trades: [closed, old] };
  });
  const watch = coord.addWatchWallet({ address: wallet, label: '只读', scopes: ['lighter'] });
  await sync(30, 'apyx-onchain-arb');
  assert.ok(!calls.some(s => s.endsWith('/trades')));
  const snapshotOnly = (await coord.readReport('30d')).report.antArb;
  assert.equal(snapshotOnly.venues[0]?.regularFillCount, null);
  assert.equal(snapshotOnly.summary.netPnlUsd, null);
  assert.equal(snapshotOnly.summary.enabled, false);
  await sync();
  const denied = (await coord.readReport('30d')).report;
  assert.equal(denied.antArb.venues[0]?.grossPnlUsd, null);
  assert.equal(denied.syncState.hasTruncatedStreams, false, '读取失败不能误报页数上限');
  assert.match(denied.warnings.join(''), /读取失败/);
  phase = 'wrongSide';
  await sync();
  const missingTrades = (await coord.readReport('30d')).antRow;
  assert.equal(missingTrades.grossPnlUsd, null);
  assert.equal(missingTrades.tradeCount, null, '收到资金费但成交未核全时不能显示零笔');
  assert.equal(missingTrades.fundingUsd, -1.25);
  phase = 'stuck';
  await sync();
  const cut = (await coord.readReport('30d')).report;
  assert.equal(cut.syncState.hasTruncatedStreams, true);
  assert.equal(cut.antArb.summary.tradeCount, 1);
  assert.equal(cut.antArb.summary.dataQuality, 'partial');
  assert.equal(cut.antArb.venues[0]?.dataQuality, 'partial');
  assert.equal(cut.antArb.summary.fundingUsd, -1.25);
  assert.ok(cut.warnings.some(w => w.includes('Lighter RH')));
  assert.match(cut.warningsByStrategy['ant-arb'].join(''), /ANT 成交.*分页未前进/);
  assert.deepEqual(cut.warningsByStrategy['apyx-onchain-arb'], []);
  phase = 'good';
  await sync();
  assert.equal((await coord.readReport('30d')).antRow.dataQuality, 'complete');
  assert.equal((await coord.readReport('90d')).antRow.dataQuality, 'partial');
  assert.match((await coord.readReport('all')).report.warnings.join(''), /未覆盖「全部」历史/);
  await sync(365);
  assert.equal((await coord.readReport('90d')).antRow.tradeCount, 2);
  assert.equal((await coord.readReport('90d')).antRow.dataQuality, 'complete');
  for (phase of ['wrong', 'short', 'limit']) {
    await sync();
    const stale = (await coord.readReport('30d')).report;
    assert.equal(stale.antArb.summary.dataQuality, 'partial');
    assert.equal(stale.antArb.snapshots.length, 1);
    assert.equal(stale.syncState.hasRateLimited, phase === 'limit');
  }
  coord.updateWatchWallet({ id: watch.id, enabled: false });
  assert.equal((await coord.readReport('all')).report.antArb.venues.length, 0);
  coord.updateWatchWallet({ id: watch.id, enabled: true });
  assert.equal((await coord.readReport('all')).report.antArb.venues.length, 1);
  phase = 'removed';
  const beforeCooldown = calls.filter(c => c.startsWith('api.rh.')).length;
  await sync();
  assert.equal(calls.filter(c => c.startsWith('api.rh.')).length, beforeCooldown);
  advance(60_000);
  await sync();
  const removed = (await coord.readReport('all')).report;
  assert.equal(removed.antArb.venues.length, 0, '仅旧子账户有流水时不再计入');
  assert.equal(removed.syncState.hasTruncatedStreams, false);
  await coord.deleteWatchWallet({ id: watch.id });
  const db = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  try {
    assert.equal(db.queryVenueFills('ant-arb', null, NOW).length, 0);
    assert.equal(db.queryVenueFunding('ant-arb', null, NOW).length, 0);
    assert.equal(db.listCursors().length, 0);
  } finally { db.close(); }
});

test('RH ANTHROPIC 第 11 个满页后空读，换页长复核末笔或继续向前，不凭空页、错位或循环声称完整', async t => {
  for (const mode of ['end', 'more', 'missing', 'shift', 'loop', 'empty', 'conflict', 'timeConflict']) {
    const rows = Array.from({ length: 1100 }, (_, i) => ({
      ...closed, market_id: 38, market_symbol: 'ANTHROPIC', trade_id_str: String(1100 - i),
      timestamp: NOW - DAY - Math.floor(i / 8),
    }));
    const extra = { ...rows[1099]!, trade_id_str: '0', timestamp: NOW - 2 * DAY };
    const { coord, sync, calls } = fixture(t, (path, q) => {
      if (path === 'account') return { code: 200, total: 1, accounts: [{ ...account, positions: [legacy] }] };
      if (path === 'positionFunding') return { code: 200, position_fundings: Array.from({ length: 83 }, (_, i) =>
        ({ ...payment, funding_id: i, market_id: 38, timestamp: payment.timestamp - i * 3600 })) };
      const start = Number(q.get('cursor'));
      const limit = Number(q.get('limit'));
      const trades = rows.slice(start, start + limit);
      if (start === 1100 && mode === 'loop') return { code: 200, trades: rows.slice(-1), next_cursor: '1100' };
      if (start === 1099) {
        if (mode === 'empty') return { code: 200, trades: [] };
        if (mode === 'loop') return { code: 200, trades, next_cursor: '1099' };
        if (mode === 'conflict') trades[0]!.price = '105';
        if (mode === 'timeConflict') {
          trades[0]!.price = '105';
          trades[0]!.timestamp = NOW - 400 * DAY;
        }
        if (mode === 'more') trades.push(extra);
      }
      if (mode === 'shift' && limit !== 100) trades[0] = { ...trades[0]!, trade_id_str: '123456' };
      return { code: 200, trades, next_cursor: trades.length === limit && !(mode === 'missing' && start + limit === 1100)
        ? String(start + limit) : null };
    }, true);
    await sync(365);
    const { report, antRow } = await coord.readReport('30d');
    const complete = ['end', 'more', 'missing'].includes(mode);
    assert.equal(antRow.dataQuality, complete ? 'complete' : 'partial', mode);
    assert.equal(antRow.tradeCount, mode === 'more' ? 1101 : 1100, mode);
    assert.equal(report.antArb.venues[0]?.fundingCount, 83);
    assert.equal(antRow.grossPnlUsd, (mode === 'more' ? 1101 : 1100) * 20);
    assert.ok(calls.filter(p => p.endsWith('/trades')).length <= 14);
  }
});

test('RH 资金费复核同号记录时间跨出窗口时保留原金额并标记缺口', async t => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...payment, funding_id: 100 - i, timestamp: payment.timestamp - i }));
  const { coord, sync } = fixture(t, (path, q) => {
    if (path === 'account') return { code: 200, total: 1, accounts: [account] };
    if (path === 'trades') return { code: 200, trades: [closed] };
    if (q.has('cursor')) return { code: 200, position_fundings: [
      { ...rows.at(-1), timestamp: (NOW - 400 * DAY) / 1000, change: '1000' },
    ] };
    const limit = Number(q.get('limit'));
    return { code: 200, position_fundings: rows.slice(0, limit), next_cursor: limit === 99 ? 'tail' : null };
  }, true);
  await sync(365);
  const { antRow, report } = await coord.readReport('365d');
  assert.equal(antRow.dataQuality, 'partial');
  assert.equal(antRow.fundingUsd, -125);
  assert.equal(report.syncState.streams.find(s => s.streamKey.includes(':positionFunding:'))?.status, 'error');
});

test('RH 扩窗先遇账户限流，自动重试跨过 44 页预算仍能复核整页终点', async t => {
  let limited = true;
  let reads = 0;
  const { coord, sync, advance } = fixture(t, (path, q) => {
    if (path === 'account') return limited ? new Response('', { status: 429 }) : { code: 200, total: 1, accounts: [account] };
    if (path === 'positionFunding') return { code: 200, position_fundings: [payment] };
    reads++;
    const start = Number(q.get('cursor'));
    const end = Math.min(4400, start + Number(q.get('limit')));
    return { code: 200, trades: Array.from({ length: end - start }, (_, i) => ({
      ...closed, timestamp: NOW - 300 * DAY - start - i, trade_id_str: String(start + i),
    })), next_cursor: end - start === Number(q.get('limit')) ? String(end) : null };
  }, true);
  await sync(365);
  limited = false;
  advance(60_000);
  await sync(180);
  assert.ok(reads <= 44);
  assert.equal((await coord.readReport('365d')).antRow.dataQuality, 'partial');
  await sync(180);
  const { antRow } = await coord.readReport('365d');
  assert.equal(antRow.tradeCount, 4400);
  assert.equal(antRow.dataQuality, 'complete');
  assert.ok(reads < 52, '下轮从最后满页续读，未从头重扫');
});

test('RH 44 页耗尽后从落盘分页令牌续读，再补同步期间的新成交，令牌不外显', async t => {
  const pages: string[] = [];
  const { coord, sync, dir, advance } = fixture(t, (path, q) => {
    if (path === 'account') return { code: 200, total: 1, accounts: [account] };
    if (path === 'positionFunding') return { code: 200, position_fundings: [] };
    const cursor = q.get('cursor') ?? 'page0';
    const index = Number(cursor.slice(4));
    pages.push(cursor);
    const row = { ...closed, trade_id_str: String(10000 + index), timestamp: NOW - DAY - index * 1000 };
    if (index === 0 && pages.length > 1) return { code: 200, trades: [
      { ...row, trade_id_str: '99999', timestamp: NOW + 10_000 }, row,
    ], next_cursor: 'page1' };
    return { code: 200, trades: [row], next_cursor: index < 45 ? 'page' + (index + 1) : null };
  }, true);
  await sync();
  const first = (await coord.readReport('30d')).report;
  assert.equal(pages.length, 44);
  assert.equal(first.syncState.hasTruncatedStreams, true);
  assert.ok(!JSON.stringify(first).includes('page44'));
  const stream = first.syncState.streams.find(s => s.streamKey.includes(':trades:'))!;
  assert.equal(stream.rhBackfillFrontierMs, NOW - DAY - 43_000);
  assert.equal(first.warnings.length, 1, '分页与 RH 缺口合并提示');
  assert.match(first.warnings[0]!, /成交.*页数已用完.*资金费.*等待回补/);
  assert.deepEqual(first.warningsByStrategy['apyx-onchain-arb'], []);
  const db = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  try {
    assert.equal(db.historyResume(stream.streamKey)?.page, 'page44');
    advance(600_000);
    await sync();
    assert.deepEqual(pages.slice(44), ['page44', 'page45', 'page0']);
    assert.equal(db.historyResume(stream.streamKey), undefined);
    const second = (await coord.readReport('30d')).report;
    assert.equal(second.syncState.hasTruncatedStreams, false);
    assert.equal(second.antArb.summary.tradeCount, 47);
  } finally { db.close(); }
});

test('RH 扩窗首个请求失败、后页失败时保留 365 天目标和已前进的页，短窗自动重试可续读', async t => {
  let phase = 0;
  const pages: Array<string | null> = [];
  const { sync, coord } = fixture(t, (path, q) => {
    if (path === 'account') return { code: 200, total: 1, accounts: [account] };
    if (path === 'positionFunding') return { code: 200, position_fundings: [] };
    const cursor = q.get('cursor');
    pages.push(cursor);
    if (phase === 1 || (phase === 2 && cursor)) return new Response('failed', { status: 503 });
    const old = { ...closed, trade_id_str: '501', timestamp: NOW - 300 * DAY };
    if (cursor) return { code: 200, trades: [old] };
    return phase === 0 ? { code: 200, trades: [closed, old] }
      : { code: 200, trades: [closed], next_cursor: 'page2' };
  }, true);
  await sync(30);
  phase = 1;
  await sync(365);
  phase = 2;
  await sync(180);
  const partial = (await coord.readReport('90d')).report;
  assert.equal(partial.antArb.summary.dataQuality, 'partial');
  assert.equal(partial.syncState.streams.find(s => s.streamKey.includes(':trades:'))?.rhBackfillFrontierMs, NOW - DAY);
  phase = 3;
  await sync(180);
  assert.deepEqual(pages, [null, null, null, 'page2', 'page2', null]);
  assert.equal((await coord.readReport('all')).antRow.tradeCount, 2);
  assert.equal((await coord.readReport('90d')).antRow.dataQuality, 'complete');
});

test('RH 跨轮同毫秒边界的重复末页仍为缺口，不同成交号可证明前进', async t => {
  for (const duplicate of [true, false]) {
    let resumed = false;
    const { coord, sync } = fixture(t, (path, q) => {
      if (path === 'account') return { code: 200, total: 1, accounts: [account] };
      if (path === 'positionFunding') return { code: 200, position_fundings: [] };
      const page = Number(q.get('cursor') ?? '0');
      if (resumed && page === 0) return { code: 200, trades: [closed] };
      const row = { ...closed, trade_id_str: String(page === 44 && duplicate ? 43 : page) };
      if (page === 44) resumed = true;
      return { code: 200, trades: [row], next_cursor: page < 44 ? String(page + 1) : null };
    }, true);
    await sync();
    await sync();
    const { report } = await coord.readReport('30d');
    assert.equal(resumed, true);
    assert.equal(report.syncState.hasTruncatedStreams, duplicate);
    assert.equal(report.antArb.summary.tradeCount, duplicate ? 44 : 45);
  }
});

test('RH 23 个子账户共用 44 页，365 天扩窗保留排队目标，轮转不改写已核实进度', async t => {
  const accounts = new Set<string>();
  let updated = false;
  const { coord, sync } = fixture(t, (path, q) => {
    if (path === 'account') return {
      code: 200, total: 23, accounts: Array.from({ length: 23 }, (_, i) => ({ ...account, account_index: i + 1 })),
    };
    accounts.add(q.get('account_index')!);
    const index = Number(q.get('account_index'));
    return { code: 200, trades: [
      ...(updated && index === 22 ? [{ ...closed, trade_id_str: '3', bid_account_id: index, timestamp: NOW + 1000 }] : []),
      { ...closed, bid_account_id: index, trade_id_str: '2' },
      { ...closed, bid_account_id: index, timestamp: NOW - 300 * DAY },
      { ...closed, bid_account_id: index, trade_id_str: '1', timestamp: NOW - 400 * DAY },
    ], position_fundings: [] };
  }, true);
  await sync(365);
  assert.equal(accounts.size, 22);
  const first = (await coord.readReport('90d')).report;
  assert.equal(first.syncState.hasTruncatedStreams, true);
  assert.equal(first.syncState.streams.filter(s => s.truncated).length, 2);
  updated = true;
  await sync(180);
  assert.equal(accounts.size, 23);
  const second = (await coord.readReport('90d')).report;
  assert.equal(second.syncState.hasTruncatedStreams, false);
  const trades = second.syncState.streams.filter(s => s.streamKey.includes(':trades:'));
  assert.equal(trades.length, 23);
  assert.ok(trades.every(s => s.coveredFromMs === NOW - 365 * DAY));
  const delayed = trades.filter(s => s.lastAttemptAt === NOW);
  assert.equal(delayed.length, 1);
  assert.equal(delayed[0]!.status, 'partial');
  assert.equal(delayed[0]!.recordCount, 2);
  assert.equal(second.antArb.summary.dataQuality, 'partial');
  assert.equal(second.antArb.summary.tradeCount, 23);
  assert.match(second.warnings.join(''), /尚未读取增量/);
  const all = (await coord.readReport('all')).report;
  assert.equal(all.antArb.summary.tradeCount, 46);
  assert.equal(all.antArb.summary.dataQuality, 'partial', '365 天仍不能代表全部');
  await sync(180);
  const third = (await coord.readReport('90d')).report;
  assert.equal(third.antArb.summary.tradeCount, 24);
  assert.equal(third.syncState.streams.find(s => s.streamKey === delayed[0]!.streamKey)?.status, 'ok');
});

test('RH 首个成交流限流时同合约资金费也登记 365 天目标，冷却后自动续补', async t => {
  let limited = true;
  const { coord, sync, advance, calls } = fixture(t, path => {
    if (path === 'account') return { code: 200, total: 1, accounts: [account] };
    if (path === 'trades') return limited ? new Response('busy', { status: 429 }) : { code: 200, trades: [] };
    return { code: 200, position_fundings: [{ ...payment, timestamp: (NOW - 300 * DAY) / 1000 }] };
  }, true);
  await sync(365);
  const first = (await coord.readReport('all')).report;
  assert.equal(first.syncState.hasRateLimited, true);
  assert.equal(first.syncState.streams.find(s => s.streamKey.includes(':positionFunding:'))?.lastAttemptAt, 0);
  assert.ok(!calls.some(c => c.endsWith('/positionFunding')));
  limited = false;
  advance(60000);
  await sync(180);
  const recovered = (await coord.readReport('all')).report;
  assert.equal(recovered.antArb.summary.fundingUsd, -1.25);
  assert.equal(recovered.antArb.summary.dataQuality, 'complete');
});

test('RH 减仓缺盈亏、未知手续费与未返回资金费不能按零计入净额', async t => {
  const { coord, sync } = fixture(t, path => {
    if (path === 'account') return { code: 200, total: 1, accounts: [account] };
    if (path === 'trades') return { code: 200, trades: [{
      ...closed, bid_account_pnl: undefined, taker_position_size_before: '-10', taker_fee: 'invalid',
    }] };
    return { code: 200, position_fundings: [{ ...payment, change: null }] };
  }, true);
  await sync();
  const row = (await coord.readReport('7d')).report.antArb.venues[0]!;
  assert.equal(row.grossPnlUsd, null);
  assert.equal(row.feesUsd, null);
  assert.equal(row.fundingUsd, null);
  assert.equal(row.netPnlUsd, null);
  assert.equal(row.dataQuality, 'partial');
});

test('RH 资金费合约字段矛盾、同号金额冲突或成交跨页冲突时保留原证据并降级', async t => {
  let phase = 'symbol';
  // 后续同步只把最近 10 分钟当作重叠区，冲突记录必须落在重读区内。
  const recentFill = { ...closed, timestamp: NOW - 30_000 };
  const recentFunding = { ...payment, timestamp: NOW / 1000 - 30 };
  const { coord, sync } = fixture(t, (path, q) => {
    if (path === 'account') return { code: 200, total: 1, accounts: [account] };
    if (path === 'trades') {
      if (phase === 'crossPage') return q.has('cursor')
        ? { code: 200, trades: [{ ...recentFill, bid_account_pnl: '8888' }] }
        : { code: 200, trades: [recentFill], next_cursor: 'conflict' };
      return { code: 200, trades: [recentFill] };
    }
    const rows = phase === 'symbol' ? [{ ...payment, market_symbol: 'BTC' }]
      : phase === 'spot' ? [{ ...payment, market_kind: 'spot' }]
      : phase === 'samePage' ? [payment, { ...payment, change: '100' }]
      : phase === 'nextSync' ? [{ ...recentFunding, change: '123' }]
      : [recentFunding, recentFunding];
    return { code: 200, position_fundings: rows };
  }, true);
  for (phase of ['symbol', 'spot', 'samePage']) {
    await sync();
    const { antRow } = await coord.readReport('7d');
    assert.equal(antRow.dataQuality, 'partial');
    assert.equal(antRow.fundingUsd, null);
    assert.equal(antRow.netPnlUsd, null);
  }
  phase = 'ok';
  await sync();
  const known = (await coord.readReport('7d')).antRow;
  assert.equal(known.dataQuality, 'complete');
  assert.equal(known.fundingUsd, -1.25);
  for (phase of ['nextSync', 'crossPage']) {
    await sync();
    const { antRow } = await coord.readReport('7d');
    assert.equal(antRow.dataQuality, 'partial');
    assert.equal(antRow.fundingUsd, -1.25);
    assert.equal(antRow.grossPnlUsd, 20);
    assert.equal(antRow.tradeCount, 1);
  }
});

test('RH 同号成交重放忽略等值小数的格式变化，超出浮点精度的真实差异仍报冲突', async t => {
  let size: string | number = '10', price: string | number = '000.00000010';
  const { coord, sync } = fixture(t, path => {
    if (path === 'account') return { code: 200, total: 1, accounts: [account] };
    if (path === 'trades') return { code: 200, trades: [{ ...closed, timestamp: NOW - 30_000, size, price }] };
    return { code: 200, position_fundings: [payment] };
  }, true);
  for ([size, price] of [['10', '000.00000010'], ['010.00', 1e-7], [10, '0.0000001']] as const) {
    await sync();
    const { antRow } = await coord.readReport('7d');
    assert.equal(antRow.dataQuality, 'complete');
    assert.equal(antRow.tradeCount, 1);
  }
  size = '10.00000000000000001';
  await sync();
  const { antRow } = await coord.readReport('7d');
  assert.equal(antRow.dataQuality, 'partial');
  assert.equal(antRow.tradeCount, 1);
});

test('RH 账户或流水同步终点早于整个窗口时，其他场所的近期成交不能把 ANT 标成完整', async t => {
  const { coord, sync, advance, dir } = fixture(t, path => {
    if (path === 'account') return { code: 200, total: 1, accounts: [account] };
    if (path === 'trades') return { code: 200, trades: [closed] };
    return { code: 200, position_fundings: [payment] };
  }, true);
  await sync();
  advance(10 * DAY);
  const db = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  try {
    const source = db.queryVenueFills('ant-arb', null, NOW)[0]!;
    db.upsertVenueFills([{
      ...source, fillKey: 'hl:recent', venue: 'hyperliquid', symbol: 'io:ANTH', tsMs: NOW + 9 * DAY,
    }]);
  } finally { db.close(); }
  coord.addWatchWallet({ address: wallet, scopes: ['hyperliquid'], label: 'HL' });
  for (const refreshAccountOnly of [false, true]) {
    if (refreshAccountOnly) await sync(30, 'apyx-onchain-arb');
    const { antRow, report } = await coord.readReport('7d');
    assert.equal(antRow.tradeCount, 1);
    assert.equal(antRow.dataQuality, 'partial');
    assert.ok(report.warnings.some(w => w.includes('Lighter RH')));
    assert.equal(report.antArb.venues.find(v => v.venue === 'rh-lighter')?.regularFillCount, null);
  }
});

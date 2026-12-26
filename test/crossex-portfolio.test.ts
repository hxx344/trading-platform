import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createL205Arbiter, normalizeL205AccountKey, type L205ExecutorQuota } from '../src/service/l205-arbiter.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { legacyKoruPair, intentSymbol, pairKey } from '../src/crossex/pair.ts';
import { flat, openLedger } from '../src/crossex/ledger.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, LegSpec, Order, PairConfig, Plan } from '../src/crossex/types.ts';
import type { Quote } from '../src/crossex/market.ts';

const pair = (asset: string, venue: 'BINANCE' | 'OKX' = 'BINANCE'): PairConfig => ({
  id: 'custom', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', side: 'LONG', symbol: 'GATE_FUTURE_' + asset + '_USDT' },
  legB: { venue, side: 'SHORT', symbol: venue + '_FUTURE_' + asset + '_USDT' },
});
const btc = pair('BTC'), eth = pair('ETH'), koru = legacyKoruPair('BINANCE'), okx = legacyKoruPair('OKX');
const plan = (p: PairConfig, action: 'open' | 'close' = 'open'): Plan => ({
  pair: p, action, mode: 'fok', short: p.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
  qty: '10', slice: '10', intervalSec: 10, slippageBps: '5', spreadBps: '-50', capital: '10000',
  gateLeverage: '5', shortLeverage: '5', legALeverage: '5', legBLeverage: '5', feeBps: '5', dividend: '0',
});
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-portfolio-'));
  const a: Account = { uid: '12345', at: Date.now(), available: '10000', equity: '10000', initialMargin: '0',
    positions: flat(), positionsBySymbol: {}, openOrders: [], risks: {}, openBlocked: null,
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
    leverageBySymbol: Object.fromEntries([btc, eth, koru, okx].flatMap(p => [[p.legA.symbol,'5'],[p.legB.symbol,'5']])),
    assetPrices: { USDT: '1' }, assetCoins: ['USDT'] };
  const quote = ({ venue, symbol }: LegSpec): Quote => {
    const [bid, ask] = venue === 'GATE' ? ['9.99','10'] as const : ['10.01','10.02'] as const;
    return { venue, symbol, quoteCoin: 'USDT', at: a.at, bid, ask, bids: [[bid,'10000']], asks: [[ask,'10000']],
      mark: '10', markAt: a.at, capacity: null, capacityAt: a.at, capacityError: null, funding: '0', nextFunding: a.at + 90000,
      ruleAt: a.at, error: null, rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000',
        tick: '0.001', supportCross: true, defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] } };
  };
  const quotes = async (p: PairConfig) => ({ gate: quote(p.legA), short: quote(p.legB) });
  const orders: Order[] = [];
  const flags = { locked: false, calls: 0, lockCount: 0, before: undefined as undefined | ((symbol: string) => Promise<void>), lost: '' };
  const opts: ServiceOptions = {
    dir, now: () => a.at, assertWriter() {}, holdLocks: async () => {
      assert.equal(flags.locked, false); flags.lockCount++; flags.locked = true;
      return { release() { flags.locked = false; } };
    },
    pause: async ms => { a.at += ms; }, market: { read: async short => quotes(legacyKoruPair(short)), readPair: quotes },
    clientFactory: (_c, _f, guard) => ({
      account: async () => structuredClone(a), history: async () => ({ orders, trades: [] }),
      async place(intent) {
        guard!();
        const sym = intentSymbol(intent);
        assert.equal(flags.locked, true);
        flags.calls++;
        await flags.before?.(sym);
        const id = String(1 + orders.length);
        orders.push({ ...intent, id, at: a.at, terminal: true, status: 'FILLED', filled: intent.qty, average: intent.price || '10' });
        a.positionsBySymbol![sym] = String(Number(a.positionsBySymbol![sym] ?? 0) + (intent.side === 'BUY' ? 1 : -1) * Number(intent.qty));
        if (sym.includes('_KORU_')) a.positions[intent.venue as 'GATE' | 'BINANCE' | 'OKX'] = a.positionsBySymbol![sym]!;
        if (sym === flags.lost) throw new Error('lost');
        return id;
      },
      async lookup(intent) { return intentSymbol(intent) === flags.lost ? null : orders.find(o => o.text === intent.text) ?? null; },
      async proveMissing() { throw new Error('未获得完整查无证据'); },
      async setLeverage() { throw new Error('unexpected leverage'); },
    }),
  };
  let svc = openCrossEx(opts);
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  const subject = 'mock';
  const command = (op: Operation, data: object, requestId: string = randomUUID()) => svc.command(op, {confirm: true, requestId, ...data}, subject);
  await command('setup', {bindingVersion: svc.readonlyState().bindingVersion, credentials: {key:'fictional-key', secret:'fictional-secret'}});
  const launch = async (p: PairConfig, action: 'open' | 'close' = 'open', patch = {}) => {
    const {previewId} = await svc.preview({ ...plan(p, action), ...patch }, subject);
    return command('start', { previewId, portfolioKey: pairKey(p), mode:'fok' });
  };
  const state = (p: PairConfig) => svc.state('BINANCE', subject, {pair: p});
  const manage = (action: string, rest: object = {}) => {
    const s = svc.readonlyState();
    return command('portfolio', {action, bindingVersion:s.bindingVersion, version:s.portfolio!.version, ...rest});
  };
  return { dir, a, flags, orders, command, launch, state, manage, get svc() { return svc; },
    restart() { svc.close(); svc = openCrossEx(opts); } };
}

test('跨组合并发开仓使用一个 UID 锁，原号独立，两组可分别核仓和退出', async t => {
  const f = await fixture(t);
  const [v1, v2] = await Promise.all([btc, eth].map(p => f.svc.preview(plan(p), 'mock')));
  assert.ok(v1 && v2);
  const commands = [v1, v2].map(v => ({previewId:v.previewId, mode:'fok', portfolioKey:pairKey(v.plan.pair!)}));
  const starts = await Promise.all(commands.map((v,i) => f.command('start', v, 'start-' + i)));
  assert.notEqual(starts[0]?.jobId, starts[1]?.jobId);
  const first = new Set<string>();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.flags.before = async sym => {
    if (!sym.startsWith('GATE')) return;
    first.add(sym);
    if (first.size === 2) release();
    await barrier;
  };
  const tick = f.svc.tick();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await tick;
  assert.equal(first.size, 2, JSON.stringify(f.svc.readonlyState().portfolio));
  assert.equal(f.flags.lockCount, 1);
  for (const p of [btc, eth]) {
    const s = await f.state(p);
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(s.ownedBySymbol?.[p.legA.symbol], '10');
    assert.equal(s.account?.positionsBySymbol?.[p.legB.symbol], '-10');
  }
  assert.equal(f.svc.readonlyState().residualOwned, false);
  assert.equal(f.svc.readonlyState().portfolio?.reservedUsd, '0.00');
  assert.deepEqual(f.svc.l205Claims().symbols, ['BTCUSDT','ETHUSDT']);
  f.restart();
  assert.equal((await f.state(eth)).job?.id, starts[1]?.jobId);
  assert.deepEqual(await f.command('start',commands[1]!, 'start-1'), starts[1]);
  await assert.rejects(f.command('start',commands[0]!, 'start-1'), /请求编号/);
  await f.launch(btc, 'close');
  await f.svc.tick();
  assert.equal(f.a.positionsBySymbol![btc.legA.symbol], '0');
  assert.equal(f.a.positionsBySymbol![eth.legA.symbol], '10');
  assert.equal(f.orders.length, 6);
  assert.ok(f.orders.slice(4).every(o => o.reduceOnly));
});

test('先持有 BTC 再开旧 KORU，平 BTC 时 KORU 仍配平，重启不串组', async t => {
  const f = await fixture(t);
  for (const p of [btc, koru]) { await f.launch(p); await f.svc.tick(); }
  assert.equal(f.orders.length, 4);
  assert.equal(f.svc.readonlyState().residualOwned, false);
  f.restart();
  await f.launch(btc, 'close'); await f.svc.tick();
  assert.equal(f.a.positions.GATE, '10');
  assert.equal(f.a.positionsBySymbol![btc.legA.symbol], '0');
  assert.equal(f.svc.readonlyState().residualOwned, false);
  await assert.rejects(f.command('setup', { credentials:null, bindingVersion:f.svc.readonlyState().bindingVersion }));
  assert.equal(f.flags.locked, true);
});

test('共用 Gate 多仓分组持有，交集排队且只平本组，单向账户拒绝反向开仓', async t => {
  const f = await fixture(t);
  await f.launch(koru); await f.launch(okx);
  await f.svc.tick();
  assert.equal(f.orders.length, 2);
  await f.svc.tick();
  assert.equal(f.orders.length, 4, JSON.stringify(f.svc.readonlyState().portfolio));
  assert.equal(f.a.positions.GATE, '20');
  assert.equal((await f.state(okx)).account?.positions.GATE, '10');
  const reversed = { ...btc, legA: {...koru.legA,side:'SHORT' as const} };
  await assert.rejects(f.launch(reversed), /共享合约/);
  f.restart();
  await f.launch(okx, 'close'); await f.svc.tick();
  assert.deepEqual(f.a.positions, {GATE:'10',BINANCE:'-10',OKX:'0'});
  assert.equal((await f.state(koru)).account?.positions.GATE, '10');
  f.a.positions.GATE = '8'; f.a.positionsBySymbol![koru.legA.symbol] = '8';
  await assert.rejects(f.launch(koru,'close'));
});

test('保存、独立暂停、急停与限额持久化，过期全局命令和未知委托不能放行', async t => {
  const f = await fixture(t);
  const initial = f.svc.readonlyState();
  await f.manage('save', {pair: btc});
  await f.manage('limits', {limits: {concurrency: 1, maxTotalUsd:'100', maxPairUsd:'0'}});
  await assert.rejects(f.command('portfolio', {action:'remove',pair:btc,bindingVersion:initial.bindingVersion,version:0}));
  await f.launch(btc);
  await f.launch(eth);
  await f.svc.tick();
  assert.equal(f.orders.length, 0);
  assert.match((await f.state(btc)).job!.message, /限额/);
  await f.manage('pause-opens');
  assert.ok(f.svc.readonlyState().portfolio!.pairs.every(r => r.job?.status === 'paused'));
  await f.manage('halt');
  f.restart();
  const rows = f.svc.readonlyState().portfolio!;
  assert.notEqual(rows.version, initial.portfolio!.version);
  assert.equal(rows.limits.maxTotalUsd, '100');
  assert.equal(rows.pairs.filter(r => r.job?.status === 'stopped').length, 2);
  await f.manage('remove',{pair:btc});
  assert.equal(f.svc.readonlyState().portfolio!.pairs.find(r => r.key===pairKey(btc))?.saved ?? false, false);
});

test('并发增仓原子预留保证金，余额只能承载一组时另一组停在发单前', async t => {
  const f = await fixture(t);
  f.a.available = '60';
  await f.launch(btc);
  await f.launch(eth);
  await f.svc.tick();
  assert.equal(f.orders.length, 2, JSON.stringify(f.svc.readonlyState().portfolio));
  assert.equal(new Set(f.orders.map(o => o.symbol?.split('_')[2])).size,1);
  assert.ok(f.svc.readonlyState().portfolio!.pairs.some(r => r.job?.status === 'paused'));
});

test('旧版已混合的额外持仓不能由 KORU 开仓或平仓命令认领', async t => {
  const f = await fixture(t);
  await f.launch(koru); await f.svc.tick();
  f.svc.close();
  const ledger = openLedger(f.dir, () => {});
  ledger.update(s => { s.ownedBySymbol = { ...s.ownedBySymbol, [btc.legA.symbol]:'3' }; });
  ledger.close();
  f.a.positionsBySymbol![btc.legA.symbol] = '3';
  f.restart();
  await assert.rejects(f.launch(koru), /两腿持仓不匹配/);
  await assert.rejects(f.launch(koru,'close'), /两腿持仓不匹配/);
});

test('运行中的服务动态接入第二组，切换查看不终止任务，停机等待各组退出', async t => {
  const f = await fixture(t);
  const run = f.svc.run({ stopped: () => false, notReady: () => null, pause: () => new Promise(() => {}) });
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    await settle();
    await f.launch(btc);
    await settle();
    await f.launch(eth);
    await f.state(btc);
    for (let i = 0; i < 200 && f.svc.readonlyState().portfolio!.pairs.some(p => p.job?.status !== 'completed'); i++) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(f.orders.length, 4);
    assert.equal(f.flags.lockCount, 1);
    const rows = f.svc.readonlyState().portfolio!.pairs;
    assert.ok(rows.every(p => p.job?.status === 'completed'), JSON.stringify(rows.map(p => [p.job?.status, p.job?.message])));
  } finally { f.svc.beginStop(); await run; }
});

test('平台急停覆盖各组，拒绝过期预览、同号异参和过期全户指令，重启不再派发', async t => {
  const f = await fixture(t);
  const stale = f.svc.readonlyState();
  await f.launch(btc); await f.launch(eth);
  const wrong = {action:'pause-opens', bindingVersion:stale.bindingVersion, version:stale.portfolio!.version};
  await assert.rejects(f.command('portfolio', wrong, 'outdated'));
  assert.equal(f.svc.status('portfolio','outdated','mock').state, 'rejected');
  assert.throws(() => f.svc.haltPortfolio('outdated','mock'));
  const cached = await f.svc.preview(plan(koru), 'mock');
  assert.equal(f.svc.haltPortfolio('global-stop','mock'), 2);
  assert.equal(f.svc.haltPortfolio('global-stop','mock'), 0);
  await assert.rejects(f.command('start', {previewId:cached.previewId, mode:'fok', portfolioKey:pairKey(koru)}));
  f.restart(); await f.svc.tick();
  assert.equal(f.flags.calls, 0);
  assert.ok(f.svc.readonlyState().portfolio!.pairs.every(r => r.job?.status === 'stopped'));
  await f.command('setup', {credentials:null,bindingVersion:stale.bindingVersion});
  assert.equal(f.svc.readonlyState().portfolio?.pairs.length, 0);
  assert.equal(f.flags.locked, false);
});

test('回执丢失跨重启保留预留和原号，旧写者不能覆盖多组合账本或直接解绑', async t => {
  const f = await fixture(t);
  await f.manage('save',{pair:eth});
  f.flags.lost = btc.legA.symbol;
  await f.launch(btc); await f.svc.tick();
  const before = f.svc.readonlyState();
  assert.ok(before.job?.pending?.text);
  assert.ok(Number(before.portfolio!.reservedUsd) > 0);
  assert.equal(f.svc.pendingQuotas().length, 1);
  const db = new DatabaseSync(join(f.dir,'crossex-koru.sqlite'));
  try {
    for (const update of ["payload", "json_set(payload,'$.binding',null)"]) {
      assert.throws(() => db.exec('UPDATE ledger SET revision=revision+1, payload=' + update), /upgraded writer/);
    }
  } finally { db.close(); }
  f.restart(); f.a.at += 90_000;
  await f.svc.tick();
  const after = f.svc.readonlyState();
  assert.equal(after.job?.pending?.text, before.job.pending.text);
  assert.equal(after.portfolio!.reservedUsd, before.portfolio!.reservedUsd);
  assert.equal(f.svc.pendingQuotas().length, 1);
  assert.equal(f.flags.calls, 1);
});

test('平台额度以预留组原号去重，短期租约过期后未决批次仍按模块和账户占额', () => {
  let now = Date.now();
  const jobs: L205ExecutorQuota[] = [];
  const a = normalizeL205AccountKey('gate-crossex','12345');
  const arbiter = createL205Arbiter({dbPath:':memory:', now:() => now, readExecutorQuotas: () => jobs});
  try {
    arbiter.setQuota({module:'crossex',maxNotionalUsd:150});
    arbiter.setQuota({venue:'gate-crossex',accountKey:a,maxNotionalUsd:150});
    const input = {module:'crossex' as const, moduleNotionalUsd:100, reason:'test',
      legs:[{venue:'gate-crossex',accountKey:a,symbol:'BTCUSDT',notionalUsd:100}]};
    const hold = arbiter.reserveOrderQuota(input);
    assert.ok(hold.ok);
    jobs.push({module:'crossex',notionalUsd:100,accounts:new Set([a]),reservationId:hold.reservationId});
    for (const elapsed of [0,90_000]) {
      now += elapsed;
      const s = arbiter.snapshot();
      assert.equal(s.activeReservationCount, 1);
      assert.deepEqual(s.quotas.map(q => q.usedNotionalUsd),[100,100]);
      assert.equal(arbiter.reserveOrderQuota(input).ok,false);
    }
    jobs.length = 0;
    assert.equal(arbiter.snapshot().activeReservationCount,0);
  } finally { arbiter.close(); }
});

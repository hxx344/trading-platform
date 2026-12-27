// 油与海力士价差规则遇到熔断：等待，不计失败，不停用，解除后不补发旧单。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { RETRY_MS, type RuleExecutor, type RulePlan } from '../src/oil/rule-live.ts';
import { createOilRules, type BookRow } from '../src/oil/rules.ts';
import { withTempDir } from './helpers/temp-dir.ts';

type Books = [bz: [string, string], cl: [string, string]];
const OPEN: Books = [['74.10', '74.12'], ['70.00', '70.05']];
const CLOSE: Books = [['72.95', '73.00'], ['70.05', '70.10']];
type Intent = { action: 'open' | 'close'; legs: { symbol: string; barrels?: string; quantity?: string }[] };
interface View { id: string; revision: number; events: { message: string }[];
  live: { enabled: boolean; phase: string; pending: unknown; failures: number; retryAt: number | null; opensToday: number; held: unknown } }

async function rig(run: (c: {
  state: { block: ContractError | null; at: 'preview' | 'confirm' };
  previews: Intent[]; confirms: { previewId: string; requestId: string }[];
  view(): View; feed(books: Books, times?: number): Promise<void>; wait(): void; finish(): Promise<void>;
}) => Promise<void>): Promise<void> {
  await withTempDir('tp-breaker-oil-', async dir => {
    let now = Date.UTC(2026, 10, 13, 2), books: BookRow[] = [];
    const state: { block: ContractError | null; at: 'preview' | 'confirm' } = { block: null, at: 'preview' };
    const previews: Intent[] = [], confirms: { previewId: string; requestId: string }[] = [];
    const plans = new Map<string, Intent>(), jobs = new Map<string, { status: string; legs: { symbol: string; filledQuantity: string; filledBarrels: string }[] }>();
    const executor: RuleExecutor = {
      async preview(raw): Promise<RulePlan> {
        const intent = raw as Intent;
        previews.push(intent);
        if (intent.action === 'open' && state.block && state.at === 'preview') throw state.block;
        const id = randomUUID();
        plans.set(id, intent);
        return { id, notional: '144', barrels: '1', legs: intent.legs.map(leg => {
          const book = books.find(row => row.symbol === leg.symbol)!;
          return { symbol: leg.symbol, quantity: leg.barrels ?? leg.quantity!, accountKey: 'binance:sim-1', credentialVersion: 1,
            quote: { bid: book.bid!, ask: book.ask!, receivedAt: book.receivedAt! } };
        }) };
      },
      confirm(raw) {
        const body = raw as { previewId: string; requestId: string };
        confirms.push(body);
        if (plans.get(body.previewId)!.action === 'open' && state.block) throw state.block;
        const id = randomUUID();
        jobs.set(id, { status: 'running', legs: [] });
        return { duplicate: false, job: { id } };
      },
      confirmedJob: () => null,
      jobView: id => jobs.get(id)!,
    };
    const rules = createOilRules({ file: join(dir, 'oil-rules.sqlite'), venues: ['binance'], books: () => books, now: () => now, executor });
    const view = () => (rules.view() as unknown as { rules: View[] }).rules[0]!;
    const quote = (symbol: string, [bid, ask]: [string, string]): BookRow => ({ venue: 'binance', symbol, bid, ask, receivedAt: now, error: null });
    try {
      rules.create({ config: { name: '', venue: 'binance', direction: 'short', openThreshold: '4', closeThreshold: '3', barrels: '1', confirmSamples: 2, maxOpensPerDay: 3 } });
      rules.act(view().id, 'live', { revision: view().revision, confirmLive: true });
      await run({
        state, previews, confirms, view, wait() { now += RETRY_MS; },
        async feed([bz, cl], times = 1) {
          for (let i = 0; i < times; i++) { now += 3_000; books = [quote('BZUSDT', bz), quote('CLUSDT', cl)]; await rules.tick(); }
        },
        async finish() {
          const job = jobs.get([...jobs.keys()].at(-1)!)!;
          job.status = 'completed';
          job.legs = ['CLUSDT', 'BZUSDT'].map(symbol => ({ symbol, filledQuantity: '1', filledBarrels: '1' }));
          await rules.tick();
        },
      });
    } finally { rules.close(); }
  });
}

for (const at of ['preview', 'confirm'] as const) for (const code of ['loss_breaker_open', 'loss_breaker_unknown']) {
  test(`油规则在${at === 'preview' ? '预览' : '确认'}时连续被 ${code} 拦下：不停用、只记一条，解除后不补发`, () => rig(async c => {
    c.state.at = at;
    c.state.block = new ContractError(409, code, '当日亏损熔断已触发，已暂停新开仓');
    const messages = () => c.view().events.filter(item => item.message.includes('当日亏损熔断'));
    for (let i = 1; i <= 6; i++) {
      await c.feed(OPEN, 2);
      const { live } = c.view();
      assert.equal(c.previews.length, i);
      assert.deepEqual([live.enabled, live.phase, live.failures, live.pending, live.opensToday, live.retryAt !== null], [true, 'idle', 0, null, 0, true]);
      assert.equal(messages().length, 1, '同一原因只记一条');
      c.wait();
      // 确认前一刻触发只会发生一次，之后的重试都先在预览被拒。
      c.state.at = 'preview';
    }
    const blocked = c.confirms.map(body => body.requestId);
    assert.equal(blocked.length, at === 'confirm' ? 1 : 0);

    c.state.block = null;
    await c.feed(CLOSE, 3);
    assert.deepEqual([c.previews.length, c.confirms.length], [6, blocked.length], '解除时已不满足条件，不补发');
    await c.feed(OPEN);
    assert.equal(c.previews.length, 6, '重新累计确认次数');
    await c.feed(OPEN);
    assert.equal(c.confirms.length, blocked.length + 1);
    assert.ok(!blocked.includes(c.confirms.at(-1)!.requestId), '新信号使用新编号');
    assert.equal(c.view().live.phase, 'opening');
  }));
}

test('油规则持仓期间触发熔断，平仓条件满足时照常平仓', () => rig(async c => {
  await c.feed(OPEN, 2);
  await c.finish();
  assert.equal(c.view().live.phase, 'holding');
  c.state.block = new ContractError(409, 'loss_breaker_open', '当日亏损熔断已触发，已暂停新开仓');
  await c.feed(CLOSE, 2);
  assert.equal(c.previews.at(-1)!.action, 'close');
  await c.finish();
  assert.deepEqual([c.view().live.phase, c.view().live.held], ['idle', null]);
}));

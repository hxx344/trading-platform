import type { TestContext } from 'node:test';
import { createClient, projectAccountEvidence } from '../src/crossex/client.ts';
import { digest } from '../src/crossex/ledger.ts';
import { legacyKoruSymbol, ownedSymbolMap } from '../src/crossex/pair.ts';
import { LEGACY_VENUES, type Account, type LegacyVenue } from '../src/crossex/types.ts';

// 同一用例重复 mock Date.now 会在清理时恢复到前一个替身。每个上下文只安装一次。
const clocks = new WeakMap<TestContext, { now: () => number }>();
export function mockCrossExClock(t: TestContext, now: () => number) {
  const active = clocks.get(t);
  if (active) {
    active.now = now;
    return;
  }
  const clock = { now };
  t.mock.method(Date, 'now', () => clock.now());
  clocks.set(t, clock);
}

// 仅模拟替身实际成交过的仓位。读账户不创建身份，不推进更新时间，平完再开须换号。
export function koruPositionHistory() {
  const rows: Partial<Record<LegacyVenue, { id: string; created: number; updated: number }>> = {};
  let sequence = 100;
  return {
    rows,
    fill(venue: LegacyVenue, before: string, after: string, at: number) {
      if (before === after) return;
      if (after === '0') delete rows[venue];
      else if (before === '0') rows[venue] = { id: String(++sequence), created: at, updated: at };
      else if (rows[venue]) rows[venue].updated = at;
    },
    async read(account: Account) {
      const identities: Record<string, [string, string]> = {};
      const updates: Record<string, number> = {};
      for (const venue of LEGACY_VENUES) {
        const symbol = legacyKoruSymbol(venue), row = rows[venue];
        identities[symbol] = row ? [row.id, String(row.created)] : ['', ''];
        if (row) updates[symbol] = row.updated;
      }
      return withPositionEvidence(account, identities, updates);
    },
  };
}

// 在组合分仓前使用。只替换持仓来源，保留各场景自己的时钟、额度、风险与委托。
export async function withPositionEvidence(
  account: Account, identities: Record<string, [string, string]> = {},
  updates: Record<string, number> = {},
): Promise<Account> {
  const positions = ownedSymbolMap(account.positions, account.positionsBySymbol);
  const rows = Object.entries(positions).filter(([, qty]) => qty !== '0').map(([symbol, qty]) => {
    const [id, created] = identities[symbol] ?? [String(BigInt('0x' + digest(symbol).slice(0, 16))), '1600000000000'];
    return { symbol, position_qty: qty, user_id: account.uid, position_side: 'NONE', margin_mode: 'CROSS',
      position_id: id, create_time: created, update_time: String(updates[symbol] ?? account.at) };
  });
  const api = createClient({ key: 'fixture', secret: 'fixture' }, async url => {
    const path = new URL(String(url)).pathname.split('crossex/')[1];
    if (path === 'positions') return Response.json(rows);
    if (path === 'positions/leverage') return Response.json(Object.fromEntries(Object.keys(positions).map(s => [s, '5'])));
    if (path === 'accounts') return Response.json({ user_id: account.uid, account_mode: 'CROSS_EXCHANGE',
      position_mode: 'SINGLE', exchange_type: 'CROSSEX', initial_margin: '0', maintenance_margin: '0',
      maintenance_margin_rate: '0', initial_margin_rate: '0', available_margin: account.available, margin_balance: account.equity });
    return Response.json([]);
  }, undefined, account.uid, undefined, () => Object.keys(positions));
  const result = { ...account };
  projectAccountEvidence(await api.account(), result);
  return result;
}

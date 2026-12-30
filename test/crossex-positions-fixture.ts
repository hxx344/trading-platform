import { createClient, projectAccountEvidence } from '../src/crossex/client.ts';
import { digest } from '../src/crossex/ledger.ts';
import { ownedSymbolMap } from '../src/crossex/pair.ts';
import type { Account } from '../src/crossex/types.ts';

// 在组合分仓前使用。只替换持仓来源，保留各场景自己的时钟、额度、风险与委托。
export async function withPositionEvidence(
  account: Account, identities: Record<string, [string, string]> = {},
): Promise<Account> {
  const positions = ownedSymbolMap(account.positions, account.positionsBySymbol);
  const rows = Object.entries(positions).filter(([, qty]) => qty !== '0').map(([symbol, qty]) => {
    const [id, created] = identities[symbol] ?? [String(BigInt('0x' + digest(symbol).slice(0, 16))), '1600000000000'];
    return { symbol, position_qty: qty, user_id: account.uid, position_side: 'NONE', margin_mode: 'CROSS',
      position_id: id, create_time: created, update_time: String(account.at) };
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

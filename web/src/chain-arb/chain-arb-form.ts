import { parseChainArb, type Chain, type ChainArbView, type ChainArbVenue } from '../../../src/chain-arb/model.ts';

export const chainNames: Record<Chain, string> = {
  ethereum: 'Ethereum', arbitrum: 'Arbitrum One', bsc: 'BNB Smart Chain',
};

export const initialChainArbForm = {
  chain: 'arbitrum', symbol: 'ARB',
  // Arbitrum DAO's Arb One deployment: https://docs.arbitrum.foundation/deployment-addresses
  address: '0x912CE59144191C1204E64559FE8253a0e49E6548',
  amount: '1000', spotFeeBps: '10', perpFeeBps: '5', spotCosts: '', perpCosts: '',
};
export type ChainArbForm = typeof initialChainArbForm & { source?: 'scan'; venue?: ChainArbVenue };

export function chainArbQuery(form: ChainArbForm, autoGas = false) {
  const fields = Object.fromEntries(Object.entries(form).map(([name, value]) => [name, value.trim()]));
  if (/^[A-Za-z0-9]+$/.test(fields.symbol)) fields.symbol = fields.symbol.toUpperCase();
  if (autoGas) fields.swapGas = 'auto';
  const input = parseChainArb(fields);
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(input)) {
    if (value !== null) params.set(name, String(value));
  }
  return { input, path: '/api/monitor/perpetual/chain-arb?' + params };
}

/** Charge the whole round trip against the server's remaining lifetime, on the browser's monotonic clock. */
export async function readTimedChainArb(read: () => Promise<ChainArbView>, now = () => performance.now()) {
  const startedAt = now();
  const view = await read();
  return { view, deadline: startedAt + (view.expiresAt - view.asOf) };
}

/** A quote shown at render may expire before the effect can arm its timer. */
export function quoteExpiryDelay(deadline: number, visible: boolean, now: number): number | null {
  return visible && Number.isFinite(deadline) ? Math.max(1, Math.ceil(deadline - now)) : null;
}

const CHAIN_ARB_TEXT_KEYS = ['chain', 'symbol', 'address', 'amount', 'spotFeeBps', 'perpFeeBps', 'spotCosts', 'perpCosts'] as const;

/** Whether the single-token estimate draft differs from the parameters backing the currently shown quote. */
export function isChainArbFormDirty(
  form: ChainArbForm,
  autoGas: boolean,
  active: { form: ChainArbForm; autoGas: boolean } | null,
): boolean {
  if (!active) return false;
  if (autoGas !== active.autoGas) return true;
  if ((form.venue ?? 'gate') !== (active.form.venue ?? 'gate')) return true;
  if (form.source !== active.form.source) return true;
  return CHAIN_ARB_TEXT_KEYS.some(key => form[key] !== active.form[key]);
}

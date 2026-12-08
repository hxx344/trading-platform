// The page's views live in the address hash (#/pair/<pair>, #/status, #/logs, #/feishu-alerts, #/settings, #/daily-report, #/oil, #/hynix, #/goldoil, #/options[/positions|/orders|/performance|/rfq|/iv|/ai], #/monitor, #/asset, #/positions, #/news, #/varlighter[/arb|/detail[/<场所:代码|场所:代码[@乘数]>]|/accounts|/ready|/lead|/order-bench], #/mev[/opportunities|/transactions|/pools|/settings|/deploy], #/fundingbook[/plan|/paper|/settings]), so a reload or a shared
// link opens the same view. Kept free of the DOM so the server-side tests can import it.
import type { NativePair } from '../../src/native-contracts.ts';
import type { AsterWickTab } from './aster-wick-form.ts';
import type { ApyxTab } from './apyx-exec-form.ts';
import { nativePair } from './native-spread-form.ts';
export type Route = { page: 'native-spread'; pair: NativePair | null } | { page: 'overview' } | { page: 'pair'; pairId: string | null } | { page: 'status' } | { page: 'logs' } | { page: 'feishu-alerts' } | { page: 'settings' } | { page: 'daily-report' } | { page: 'oil' } | { page: 'hynix' } | { page: 'goldoil' } | { page: 'options'; tab: 'desk' | 'positions' | 'orders' | 'performance' | 'rfq' | 'iv' | 'ai' } | { page: 'monitor' } | { page: 'asset' } | { page: 'positions' } | { page: 'news' } | { page: 'var-screener' } | { page: 'varlighter'; tab: VarLighterTab; symbol: string | null } | { page: 'mev'; tab: MevTab } | { page: 'chain-arb' } | { page: 'apyx'; tab: ApyxTab } | { page: 'fundingbook'; tab: FundingBookTab } | { page: 'aster-wick'; tab: AsterWickTab };
const ASTER_WICK_ROUTE_TABS: readonly AsterWickTab[] = ['universe', 'settings', 'history'];
const APYX_ROUTE_TABS: readonly ApyxTab[] = ['trade', 'wallet', 'history', 'flash-loop'];
export type FundingBookTab = 'overview' | 'plan' | 'paper' | 'settings';
const FUNDINGBOOK_TABS: readonly FundingBookTab[] = ['plan', 'paper', 'settings'];
export type MevTab = 'overview' | 'opportunities' | 'transactions' | 'pools' | 'settings' | 'deploy';
const MEV_TABS: readonly MevTab[] = ['opportunities', 'transactions', 'pools', 'settings', 'deploy'];
export type VarLighterTab = 'overview' | 'arb' | 'scalp' | 'maker' | 'detail' | 'accounts' | 'ready' | 'lead' | 'order-bench';
const PAIR_ID = /^[0-9A-Za-z_-]{1,64}$/;

export function parseRoute(hash: string): Route {
  if (hash === '#/status') return { page: 'status' };
  if (hash === '#/logs') return { page: 'logs' };
  if (hash === '#/feishu-alerts') return { page: 'feishu-alerts' };
  if (hash === '#/settings') return { page: 'settings' };
  if (hash === '#/daily-report') return { page: 'daily-report' };
  if (hash === '#/oil') return { page: 'oil' };
  if (hash === '#/hynix') return { page: 'hynix' };
  if (hash === '#/goldoil') return { page: 'goldoil' };
  if (hash === '#/monitor') return { page: 'monitor' };
  if (hash === '#/asset') return { page: 'asset' };
  if (hash === '#/positions') return { page: 'positions' };
  if (hash === '#/options') return { page: 'options', tab: 'desk' };
  if (hash === '#/options/positions') return { page: 'options', tab: 'positions' };
  if (hash === '#/options/orders') return { page: 'options', tab: 'orders' };
  if (hash === '#/options/performance') return { page: 'options', tab: 'performance' };
  if (hash === '#/options/rfq') return { page: 'options', tab: 'rfq' };
  if (hash === '#/options/iv') return { page: 'options', tab: 'iv' };
  if (hash === '#/options/ai') return { page: 'options', tab: 'ai' };
  if (hash === '#/news') return { page: 'news' };
  if (hash === '#/var-screener') return { page: 'var-screener' };
  if (hash === '#/varlighter') return { page: 'varlighter', tab: 'overview', symbol: null };
  if (hash.startsWith('#/varlighter?')) {
    const tab = new URLSearchParams(hash.slice('#/varlighter?'.length)).get('tab');
    if (tab === 'maker') return { page: 'varlighter', tab: 'maker', symbol: null };
    if (tab === 'scalp' || tab === 'arb' || tab === 'accounts' || tab === 'ready' || tab === 'lead' || tab === 'order-bench' || tab === 'detail') {
      return { page: 'varlighter', tab, symbol: null };
    }
    return { page: 'varlighter', tab: 'overview', symbol: null };
  }
  // v0.112.0 去掉了模拟盘页签，旧链接回到总览。
  if (hash === '#/varlighter/paper') return { page: 'varlighter', tab: 'overview', symbol: null };
  if (hash === '#/varlighter/arb') return { page: 'varlighter', tab: 'arb', symbol: null };
  if (hash === '#/varlighter/scalp') return { page: 'varlighter', tab: 'scalp', symbol: null };
  if (hash === '#/varlighter/maker') return { page: 'varlighter', tab: 'maker', symbol: null };
  if (hash === '#/varlighter/accounts') return { page: 'varlighter', tab: 'accounts', symbol: null };
  if (hash === '#/varlighter/ready') return { page: 'varlighter', tab: 'ready', symbol: null };
  if (hash === '#/varlighter/lead') return { page: 'varlighter', tab: 'lead', symbol: null };
  if (hash === '#/varlighter/order-bench') return { page: 'varlighter', tab: 'order-bench', symbol: null };
  if (hash === '#/varlighter/detail') return { page: 'varlighter', tab: 'detail', symbol: null };
  if (hash.startsWith('#/varlighter/detail/')) {
    let symbol = hash.slice('#/varlighter/detail/'.length);
    try { symbol = decodeURIComponent(symbol); } catch { symbol = ''; }
    // v0.88.0 以前的链接是「rh:AAPL」，即 Var 对该场所的配对。
    const legacy = /^(rh|lighter):([A-Z0-9]{1,20})$/.exec(symbol);
    if (legacy) symbol = `var:${legacy[2]}|${legacy[1]}:${legacy[2]}`;
    return { page: 'varlighter', tab: 'detail', symbol: /^(var|rh|lighter|entropy|xyz):[A-Za-z0-9._-]{1,24}\|(var|rh|lighter|entropy|xyz):[A-Za-z0-9._-]{1,24}(@\d{1,7}(\.\d{1,10})?)?$/.test(symbol) ? symbol : null };
  }
  if (hash === '#/mev') return { page: 'mev', tab: 'overview' };
  if (hash === '#/native-spread') return { page: 'native-spread', pair: null };
  const native = /^#\/native-spread\/([A-Z0-9]+)\/([a-z]+)\/([a-z]+)$/.exec(hash);
  if (native) {
    const pair = nativePair(native[1]!, native[2]!, native[3]!);
    if (pair) return { page: 'native-spread', pair };
  }
  if (hash === '#/chain-arb') return { page: 'chain-arb' };
  if (hash === '#/aster-wick') return { page: 'aster-wick', tab: 'overview' };
  if (hash.startsWith('#/aster-wick/')) { const tab = ASTER_WICK_ROUTE_TABS.find(item => hash === `#/aster-wick/${item}`); if (tab) return { page: 'aster-wick', tab }; }
  if (hash === '#/apyx') return { page: 'apyx', tab: 'monitor' };
  if (hash.startsWith('#/apyx/')) { const tab = APYX_ROUTE_TABS.find(item => hash === `#/apyx/${item}`); if (tab) return { page: 'apyx', tab }; }
  if (hash === '#/fundingbook') return { page: 'fundingbook', tab: 'overview' };
  if (hash.startsWith('#/fundingbook/')) { const tab = FUNDINGBOOK_TABS.find(item => hash === `#/fundingbook/${item}`); if (tab) return { page: 'fundingbook', tab }; }
  if (hash.startsWith('#/mev/')) { const tab = MEV_TABS.find(item => hash === `#/mev/${item}`); if (tab) return { page: 'mev', tab }; }
  if (hash === '#/pair' || hash === '#/pair/') return { page: 'pair', pairId: null };
  if (hash.startsWith('#/pair/')) {
    let id: string;
    try { id = decodeURIComponent(hash.slice(7)); } catch { return { page: 'pair', pairId: null }; }
    return { page: 'pair', pairId: PAIR_ID.test(id) ? id : null };
  }
  return { page: 'overview' };
}
export const pairHref = (pairId: string): string => `#/pair/${encodeURIComponent(pairId)}`;

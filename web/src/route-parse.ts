// The page's views live in the address hash (#/overview, #/status, #/logs, #/crowdsec, #/feishu-alerts, #/settings, #/daily-report, #/oil, #/hynix, #/goldoil, #/options[/positions|/orders|/performance|/rfq|/iv|/ai], #/monitor, #/perpetual, #/asset, #/positions, #/news, #/varlighter[/ready|/settings|/arb|/maker|/order-bench|/accounts], #/mev[/opportunities|/transactions|/pools|/settings|/deploy], #/cap-yt[/hedge|/market|/dump|/alerts], #/fundingbook[/plan|/paper|/settings]), so a reload or a shared
// link opens the same view. The default page is 总览驾驶舱: `#/`, an empty hash and any unknown address (including the
// retired ASTER pairs' `#/pair/<id>`, docs/pair-removal.md) open #/overview. Kept free of the DOM so the server-side tests can import it.
import { VENUES, type Venue } from '../../src/core/venues.ts';
import type { NativePair } from '../../src/native-contracts.ts';
import type { ApyxTab } from './apyx-exec-form.ts';
import type { CapYtTab } from './cap-yt/cap-yt-form.ts';
import type { ExDivTab } from './exdiv-arb/exdiv-arb-form.ts';
import { nativePair } from './native-pair-route.ts';
export type Route = { page: 'overview' } | { page: 'analytics' } | { page: 'native-spread'; pair: NativePair | null } | { page: 'native-accounts'; venue: Venue | null } | { page: 'status' } | { page: 'logs' } | { page: 'crowdsec' } | { page: 'audit' } | { page: 'replay' } | { page: 'feishu-alerts' } | { page: 'settings' } | { page: 'daily-report' } | { page: 'oil' } | { page: 'hynix' } | { page: 'goldoil' } | { page: 'options'; tab: 'desk' | 'positions' | 'orders' | 'performance' | 'rfq' | 'iv' | 'ai' } | { page: 'monitor' } | { page: 'perpetual' } | { page: 'asset'; tab?: AssetSubTab } | { page: 'positions' } | { page: 'news' } | { page: 'var-screener' } | { page: 'token-regime'; tokenId: string | null } | { page: 'varlighter'; tab: VarLighterTab } | { page: 'mev'; tab: MevTab } | { page: 'chain-arb' } | { page: 'onchain-discount'; targetId: string | null } | { page: 'apyx'; tab: ApyxTab } | { page: 'cap-yt'; tab: CapYtTab } | { page: 'fundingbook'; tab: FundingBookTab } | { page: 'funding-arb'; assetKey: string | null } | { page: 'crossex'; contracts?: string } | { page: 'exdiv-arb'; tab: ExDivTab };
const EXDIV_ROUTE_TABS: readonly ExDivTab[] = ['desk', 'positions', 'settings', 'bitget-koru'];
const APYX_ROUTE_TABS: readonly ApyxTab[] = ['trade', 'wallet', 'history', 'flash-loop'];
const CAP_YT_ROUTE_TABS: readonly CapYtTab[] = ['hedge', 'market', 'dump', 'alerts'];
/** 资产账本五个子视图（#/asset 为资产总览，#/asset/<tab> 为四个子视图），刷新或分享链接时保持同一页签。 */
export type AssetTab = 'overview' | 'history' | 'withdrawals' | 'shield' | 'connections';
export type AssetSubTab = Exclude<AssetTab, 'overview'>;
const ASSET_ROUTE_TABS: readonly AssetSubTab[] = ['history', 'withdrawals', 'shield', 'connections'];
export type FundingBookTab = 'overview' | 'plan' | 'paper' | 'settings';
const FUNDINGBOOK_TABS: readonly FundingBookTab[] = ['plan', 'paper', 'settings'];
export type MevTab = 'overview' | 'opportunities' | 'transactions' | 'pools' | 'settings' | 'deploy';
const MEV_TABS: readonly MevTab[] = ['opportunities', 'transactions', 'pools', 'settings', 'deploy'];
export type VarLighterTab = 'overview' | 'ready' | 'settings' | 'arb' | 'maker' | 'order-bench' | 'accounts';

export function parseRoute(hash: string): Route {
  if (hash === '#/overview' || hash === '#/overview/') return { page: 'overview' };
  if (hash === '#/analytics' || hash === '#/analytics/') return { page: 'analytics' };
  if (hash === '#/status') return { page: 'status' };
  if (hash === '#/replay' || hash === '#/replay/') return { page: 'replay' };
  if (hash === '#/crowdsec') return { page: 'crowdsec' };
  if (hash === '#/audit') return { page: 'audit' };
  if (hash === '#/logs') return { page: 'logs' };
  if (hash === '#/feishu-alerts') return { page: 'feishu-alerts' };
  if (hash === '#/settings') return { page: 'settings' };
  if (hash === '#/daily-report') return { page: 'daily-report' };
  if (hash === '#/oil') return { page: 'oil' };
  if (hash === '#/hynix') return { page: 'hynix' };
  if (hash === '#/goldoil') return { page: 'goldoil' };
  if (hash === '#/monitor') return { page: 'monitor' };
  if (hash === '#/perpetual' || hash === '#/perpetual/') return { page: 'perpetual' };
  if (hash === '#/asset' || hash === '#/asset/' || hash === '#/asset/overview') return { page: 'asset' };
  if (hash.startsWith('#/asset/')) { const tab = ASSET_ROUTE_TABS.find(item => hash === `#/asset/${item}`); if (tab) return { page: 'asset', tab }; }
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
  if (hash === '#/token-regime' || hash === '#/token-regime/') return { page: 'token-regime', tokenId: null };
  const tokenRegimeMatch = /^#\/token-regime\/([a-zA-Z0-9_-]{1,64})$/.exec(hash);
  if (tokenRegimeMatch) return { page: 'token-regime', tokenId: tokenRegimeMatch[1]! };
  // DEX 价差七个页签：总览、实盘、设置、自适应套利（v0.237.0 精简）、预测挂单与下单测速（v0.238.0 加回）、资产（v0.249.0，原账户资产地址）；其余已去掉的子页（剥头皮、标的详情、领先测速、模拟盘）与未知 ?tab= 旧链接都回到总览。
  if (hash === '#/varlighter' || hash.startsWith('#/varlighter/') || hash.startsWith('#/varlighter?')) {
    const tab = hash.startsWith('#/varlighter?') ? new URLSearchParams(hash.slice('#/varlighter?'.length)).get('tab') : hash.slice('#/varlighter/'.length);
    return { page: 'varlighter', tab: tab === 'arb' || tab === 'ready' || tab === 'settings' || tab === 'maker' || tab === 'order-bench' || tab === 'accounts' ? tab : 'overview' };
  }
  if (hash === '#/mev') return { page: 'mev', tab: 'overview' };
  if (hash === '#/native-spread') return { page: 'native-spread', pair: null };
  const native = /^#\/native-spread\/([A-Z0-9]+)\/([a-z-]+)\/([a-z-]+)$/.exec(hash);
  if (native) {
    const pair = nativePair(native[1]!, native[2]!, native[3]!);
    if (pair) return { page: 'native-spread', pair };
  }
  if (hash === '#/native-accounts' || hash === '#/native-accounts/') return { page: 'native-accounts', venue: null };
  const nativeAccount = /^#\/native-accounts\/([a-z-]+)$/.exec(hash);
  if (nativeAccount && (VENUES as readonly string[]).includes(nativeAccount[1]!)) {
    return { page: 'native-accounts', venue: nativeAccount[1] as Venue };
  }
  if (hash === '#/chain-arb') return { page: 'chain-arb' };
  if (hash === '#/onchain-discount' || hash === '#/onchain-discount/') return { page: 'onchain-discount', targetId: null };
  const odMatch = /^#\/onchain-discount\/([^/?#]{2,120})$/.exec(hash);
  if (odMatch) {
    try {
      const decoded = decodeURIComponent(odMatch[1]!);
      if (/^[a-zA-Z0-9_.:-]{2,96}$/.test(decoded)) return { page: 'onchain-discount', targetId: decoded };
    } catch { /* fallback to overview */ }
  }
  // 旧书签与默认入口使用同一工作台。
  if (hash === '#/crossex' || hash === '#/crossex/detail') return { page: 'crossex' };
  const crossEx = /^#\/crossex\/([A-Z]{2,16}_FUTURE_[A-Z0-9]{1,30}_USD[CT]?\/[A-Z]{2,16}_FUTURE_[A-Z0-9]{1,30}_USD[CT]?)$/.exec(hash);
  if (crossEx) return { page: 'crossex', contracts: crossEx[1] };
  if (hash === '#/exdiv-arb') return { page: 'exdiv-arb', tab: 'opportunities' };
  if (hash.startsWith('#/exdiv-arb/')) { const tab = EXDIV_ROUTE_TABS.find(item => hash === `#/exdiv-arb/${item}`); if (tab) return { page: 'exdiv-arb', tab }; }
  if (hash === '#/apyx') return { page: 'apyx', tab: 'monitor' };
  if (hash.startsWith('#/apyx/')) { const tab = APYX_ROUTE_TABS.find(item => hash === `#/apyx/${item}`); if (tab) return { page: 'apyx', tab }; }
  if (hash === '#/cap-yt' || hash === '#/cap-yt/') return { page: 'cap-yt', tab: 'overview' };
  if (hash.startsWith('#/cap-yt/')) { const tab = CAP_YT_ROUTE_TABS.find(item => hash === `#/cap-yt/${item}`); if (tab) return { page: 'cap-yt', tab }; }
  if (hash === '#/fundingbook') return { page: 'fundingbook', tab: 'overview' };
  if (hash.startsWith('#/fundingbook/')) { const tab = FUNDINGBOOK_TABS.find(item => hash === `#/fundingbook/${item}`); if (tab) return { page: 'fundingbook', tab }; }
  if (hash === '#/funding-arb' || hash === '#/funding-arb/') return { page: 'funding-arb', assetKey: null };
  const fundingArbMatch = /^#\/funding-arb\/(crypto|equity)\/([A-Za-z0-9._-]{1,32})$/.exec(hash);
  if (fundingArbMatch) return { page: 'funding-arb', assetKey: `${fundingArbMatch[1]!.toLowerCase()}:${fundingArbMatch[2]!.toUpperCase()}` };
  if (hash.startsWith('#/mev/')) { const tab = MEV_TABS.find(item => hash === `#/mev/${item}`); if (tab) return { page: 'mev', tab }; }
  return { page: 'overview' };
}

/** 将旧书签或深链 `?monitor=perpetual...#/monitor`（含 `#/monitor?monitor=perpetual...`）无痕规范到 `#/perpetual`。 */
export function legacyPerpetualRedirect(href: string): string | null {
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  if (url.hash === '#/perpetual' || url.hash === '#/perpetual/') {
    if (url.searchParams.get('monitor') !== 'perpetual') return null;
    url.searchParams.delete('monitor');
    return url.href;
  }
  if (url.hash === '#/monitor' || url.hash === '#/monitor/') {
    if (url.searchParams.get('monitor') !== 'perpetual') return null;
    url.searchParams.delete('monitor');
    url.hash = '#/perpetual';
    return url.href;
  }
  if (url.hash.startsWith('#/monitor?')) {
    const hashParams = new URLSearchParams(url.hash.slice('#/monitor?'.length));
    if (hashParams.get('monitor') !== 'perpetual' && url.searchParams.get('monitor') !== 'perpetual') return null;
    url.searchParams.delete('monitor');
    for (const [key, value] of hashParams.entries()) {
      if (key !== 'monitor') url.searchParams.append(key, value);
    }
    url.hash = '#/perpetual';
    return url.href;
  }
  return null;
}

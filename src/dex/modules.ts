import { bindOwnedModuleCapabilities, isModuleCallback, type ModuleHost, type OwnedCapabilityDeclaration } from '../module-capabilities.ts';
import { openVarLighter, routeDexTrade, routePage, varLighterLoop, varLighterViews, type VarLighterHolder, type VarLighterOptions } from './host.ts';
import { DEX_TOKEN_LEASE_MS, tokenDigest, type DexTokenPush } from './protocol.ts';
import type { DexHandlers } from './server.ts';

const WAITING = '等待执行服务推送 Var token';
const EXPIRED = '超过 1 分钟没收到执行服务推送的 Var token，已暂停询价';

const checks = { page: isModuleCallback, trade: isModuleCallback, token: isModuleCallback,
  tokenDigest: isModuleCallback, alerts: isModuleCallback, accounts: isModuleCallback, run: isModuleCallback };

export const DEX_VARLIGHTER_MODULE = {
  key: 'dex.varLighter', owner: 'dex',
  capabilities: {
    page: 'required', trade: 'required', token: 'required', tokenDigest: 'required', alerts: 'required', accounts: 'required', run: 'required',
  },
} as const satisfies OwnedCapabilityDeclaration<keyof typeof checks> & { key: string };

/** The DEX process owns this module's token lease, signers, state and loop. */
export function createVarLighterModule(host: ModuleHost, stateDir: string, options: VarLighterOptions, log: (line: string) => void, now: () => number) {
  let token: DexTokenPush | null = null, receivedAt = 0;
  const current = (): DexTokenPush | null => token && now() - receivedAt <= DEX_TOKEN_LEASE_MS ? token : null;
  const tokenSource = () => {
    const live = current();
    if (live) return { token: live.token, problem: live.problem };
    return { token: '', problem: token ? EXPIRED : WAITING };
  };
  const holder: VarLighterHolder = { engine: null, error: null };
  const views = varLighterViews(holder);
  const bindings = {
    page: request => routePage(views, request, log),
    trade: request => routeDexTrade(views, request, log),
    // 空 token 立即生效。租约内只收更新序号，过期后允许执行服务用新的序列重连。
    token: push => {
      const live = current();
      if (live && push.seq <= live.seq) return false;
      token = push; receivedAt = now();
      return true;
    },
    tokenDigest: () => { const live = current(); return live ? tokenDigest(live) : null; },
    alerts: () => holder.engine?.liveAlerts() ?? [],
    accounts: () => holder.engine ? holder.engine.accounts() : { accounts: {}, problem: holder.error ? 'DEX 价差模块不可用' : null },
    run: (context: Parameters<typeof varLighterLoop>[1]) => varLighterLoop(holder, context),
  } satisfies Omit<DexHandlers, 'crash'> & { run: (context: Parameters<typeof varLighterLoop>[1]) => Promise<void> };
  const { run, ...handlers } = bindOwnedModuleCapabilities(host, DEX_VARLIGHTER_MODULE.key, checks, DEX_VARLIGHTER_MODULE, bindings);
  // Complete structural checks before acquiring the DEX module's database and engine.
  Object.assign(holder, openVarLighter(stateDir, { ...options, tokenSource }, log));
  return { handlers, run };
}

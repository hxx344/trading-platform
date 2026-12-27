import { bindOwnedModuleCapabilities, isModuleCallback, type ModuleHost, type OwnedCapabilityDeclaration } from '../module-capabilities.ts';
import { openVarLighter, routeDexTrade, routePage, varLighterLoop, varLighterViews, type VarLighterHolder, type VarLighterOptions } from './host.ts';
import { DEX_TOKEN_LEASE_MS, tokenDigest, type DexTokenPush } from './protocol.ts';
import type { DexHandlers } from './server.ts';
import { createLossGateLease } from '../shared/loss-gate-lease.ts';

const WAITING = '等待执行服务推送 Var token';
const EXPIRED = '超过 1 分钟没收到执行服务推送的 Var token，已暂停询价';

const checks = { page: isModuleCallback, trade: isModuleCallback, token: isModuleCallback,
  tokenDigest: isModuleCallback, alerts: isModuleCallback, accounts: isModuleCallback, lossGate: isModuleCallback, lossGateView: isModuleCallback, run: isModuleCallback };

export const DEX_VARLIGHTER_MODULE = {
  key: 'dex.varLighter', owner: 'dex',
  capabilities: {
    page: 'required', trade: 'required', token: 'required', tokenDigest: 'required', alerts: 'required', accounts: 'required', lossGate: 'required', lossGateView: 'required', run: 'required',
  },
} as const satisfies OwnedCapabilityDeclaration<keyof typeof checks> & { key: string };

/** The DEX process owns this module's token lease, signers, state and loop. */
export function createVarLighterModule(host: ModuleHost, stateDir: string, options: VarLighterOptions, log: (line: string) => void, now: () => number) {
  const leaseNow = options.monoNow ?? (now === Date.now ? () => performance.now() : now);
  let token: DexTokenPush | null = null, receivedMonoAt = 0, receivedWallAt = 0;
  const current = (): DexTokenPush | null => {
    if (!token) return null;
    const monoElapsed = leaseNow() - receivedMonoAt;
    const wallElapsed = now() - receivedWallAt;
    // 租约基于单调时钟严格校验 [0, DEX_TOKEN_LEASE_MS]；若墙钟回拨（wallElapsed < 0），
    // 执行面重启后新序号可能小于旧 live.seq，立即 fail-closed 失效租约以放行新推送与吊销推送。
    if (!(monoElapsed >= 0 && monoElapsed <= DEX_TOKEN_LEASE_MS) || !(wallElapsed >= 0)) return null;
    return token;
  };
  const tokenSource = () => {
    const live = current();
    if (live) return { token: live.token, problem: live.problem };
    return { token: '', problem: token ? EXPIRED : WAITING };
  };
  const holder: VarLighterHolder = { engine: null, error: null };
  const views = varLighterViews(holder);
  const gate = createLossGateLease({ dir: stateDir, monoNow: leaseNow, log });
  const bindings = {
    page: request => routePage(views, request, log),
    trade: request => routeDexTrade(views, request, log),
    // 空 token 立即生效。租约内只收更新序号，过期或时钟回拨后允许执行服务用新的序列重连/吊销。
    token: push => {
      const live = current();
      if (live && push.seq <= live.seq) return false;
      token = push; receivedMonoAt = leaseNow(); receivedWallAt = now();
      return true;
    },
    tokenDigest: () => { const live = current(); return live ? tokenDigest(live) : null; },
    lossGate: push => gate.receive(push),
    lossGateView: () => gate.view(),
    alerts: () => holder.engine?.liveAlerts() ?? [],
    accounts: () => holder.engine ? holder.engine.accounts() : { accounts: {}, problem: holder.error ? 'DEX 价差模块不可用' : null },
    run: (context: Parameters<typeof varLighterLoop>[1]) => varLighterLoop(holder, context),
  } satisfies Omit<DexHandlers, 'crash'> & { run: (context: Parameters<typeof varLighterLoop>[1]) => Promise<void> };
  const { run, ...handlers } = bindOwnedModuleCapabilities(host, DEX_VARLIGHTER_MODULE.key, checks, DEX_VARLIGHTER_MODULE, bindings);
  // Complete structural checks before acquiring the DEX module's database and engine.
  Object.assign(holder, openVarLighter(stateDir, { ...options, tokenSource, openGate: gate.openBlock }, log));
  return { handlers, run };
}

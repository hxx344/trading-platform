import { bindOwnedModuleCapabilities, isModuleCallback, type ModuleHost, type OwnedCapabilityDeclaration } from '../module-capabilities.ts';

const checks = {
  open: isModuleCallback,
  flash: isModuleCallback,
  moves: isModuleCallback,
  view: isModuleCallback,
  watch: isModuleCallback,
  directory: isModuleCallback,
  fundingStats: isModuleCallback,
  fundingHistory: isModuleCallback,
  run: isModuleCallback,
  beginStop: isModuleCallback,
  listingDetail: isModuleCallback,
  nativeBases: isModuleCallback,
};

type ObserverDescriptor = OwnedCapabilityDeclaration<keyof typeof checks> & { name: 'news' | 'varScreener' };

export const observerDescriptors = {
  newsMarket: { name: 'news', owner: 'market', capabilities: { open: 'required', flash: 'required', moves: 'required' } },
  varMarket: {
    name: 'varScreener', owner: 'market',
    capabilities: { open: 'required', view: 'required', watch: 'required', directory: 'required', fundingStats: 'required', fundingHistory: 'required' },
  },
  newsExecutor: { name: 'news', owner: 'executor', capabilities: { flash: 'required', moves: 'required', run: 'required', beginStop: 'required' } },
  varExecutor: {
    name: 'varScreener', owner: 'executor',
    capabilities: { view: 'required', watch: 'required', fundingStats: 'required', fundingHistory: 'required', listingDetail: 'required', nativeBases: 'required', run: 'required', beginStop: 'required' },
  },
} as const satisfies Record<string, ObserverDescriptor>;

export function bindObserverCapabilities<T extends object>(host: ModuleHost, descriptor: ObserverDescriptor, bindings: T): T {
  return bindOwnedModuleCapabilities(host, host + '/' + descriptor.name, checks, descriptor, bindings);
}

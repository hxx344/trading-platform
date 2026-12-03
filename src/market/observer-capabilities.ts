import { bindModuleCapabilities, isModuleCallback, type CapabilityDeclaration } from '../module-capabilities.ts';

const checks = {
  open: isModuleCallback,
  flash: isModuleCallback,
  moves: isModuleCallback,
  view: isModuleCallback,
  watch: isModuleCallback,
  directory: isModuleCallback,
  run: isModuleCallback,
  beginStop: isModuleCallback,
  listingDetail: isModuleCallback,
  nativeBases: isModuleCallback,
};

interface ObserverDescriptor {
  name: 'news' | 'varScreener';
  host: 'executor' | 'market';
  capabilities: CapabilityDeclaration<keyof typeof checks>;
}

export const observerDescriptors = {
  newsMarket: { name: 'news', host: 'market', capabilities: { open: 'required', flash: 'required', moves: 'required' } },
  varMarket: { name: 'varScreener', host: 'market', capabilities: { open: 'required', view: 'required', watch: 'required', directory: 'required' } },
  newsExecutor: { name: 'news', host: 'executor', capabilities: { flash: 'required', moves: 'required', run: 'required', beginStop: 'required' } },
  varExecutor: {
    name: 'varScreener', host: 'executor',
    capabilities: { view: 'required', watch: 'required', listingDetail: 'required', nativeBases: 'required', run: 'required', beginStop: 'required' },
  },
} as const satisfies Record<string, ObserverDescriptor>;

export function bindObserverCapabilities<T extends object>(host: string, descriptor: ObserverDescriptor, bindings: T): T {
  if (host !== descriptor.host) throw new Error(descriptor.name + ' 不能装配到 ' + host);
  return bindModuleCapabilities(host + '/' + descriptor.name, checks, descriptor.capabilities, bindings);
}

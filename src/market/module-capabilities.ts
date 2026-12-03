import { bindModuleCapabilities, isModuleCallback, type CapabilityDeclaration } from '../module-capabilities.ts';
import type { MarketOperations } from './protocol.ts';

const checks = {
  call: isModuleCallback,
  stream: isModuleCallback,
  close: isModuleCallback,
} satisfies Record<keyof MarketOperations, (value: unknown) => boolean>;

/** The operation group supplies its actual public callbacks and retains ownership of cleanup. */
export function bindMarketOperations<Operations extends MarketOperations>(
  name: string,
  declaration: CapabilityDeclaration<keyof MarketOperations>,
  operations: Operations,
): Operations {
  return bindModuleCapabilities(`market.${name}`, checks, declaration, operations);
}

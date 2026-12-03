import { bindOwnedModuleCapabilities, isModuleCallback, type OwnedCapabilityDeclaration } from '../module-capabilities.ts';
import type { MarketOperations } from './protocol.ts';

const checks = {
  call: isModuleCallback,
  stream: isModuleCallback,
  close: isModuleCallback,
} satisfies Record<keyof MarketOperations, (value: unknown) => boolean>;

/** The market host checks the capabilities returned by each public operation group. */
export function bindMarketOperations<Operations extends MarketOperations>(
  name: string,
  declaration: OwnedCapabilityDeclaration<keyof MarketOperations>,
  operations: Operations,
): Operations {
  return bindOwnedModuleCapabilities('market', `market.${name}`, checks, declaration, operations);
}

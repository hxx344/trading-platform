import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, formatDexCommandId, isPureDexReduction, type DexOperation } from '../src/dex/trade-commands.ts';

export function dexCommandFixtureId(operation: DexOperation, input: Record<string, unknown>, nonce = randomUUID()): string {
  const fingerprint = createHash('sha256').update(canonicalJson(input)).digest('base64url');
  return formatDexCommandId(operation, isPureDexReduction(operation, input) ? 'stop' : 'write', nonce, fingerprint);
}

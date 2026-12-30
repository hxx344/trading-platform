import { BITGET_DEPOSIT_TTL } from '../chain-arb/bitget-deposit-proof.ts';
import type { Unseal } from './positions-service.ts';
import { BitgetReadThrottle, bitgetDepositUnavailable, readBitgetAddress, readBitgetNetworks, type BitgetAuthCredential } from './sources/bitget-deposit.ts';
import { parseConnection } from './validation.ts';
import { createWalletDepositSource, type WalletConnection } from './wallet-deposit-source.ts';

export function createBitgetDepositSource(
  connection: () => WalletConnection<BitgetAuthCredential> | null,
  unseal: Unseal,
  fetcher: typeof fetch,
  now: () => number,
) {
  const source = createWalletDepositSource<BitgetAuthCredential>({
    name: 'bitget', ttl: BITGET_DEPOSIT_TTL, invalid: bitgetDepositUnavailable,
    parse(raw) {
      const c = parseConnection(raw);
      if (c.exchange !== 'bitget') throw bitgetDepositUnavailable();
      return c;
    },
    sameKey: (a, b) => a.apiKey === b.apiKey && a.apiSecret === b.apiSecret && a.passphrase === b.passphrase,
    throttleDelay: e => e instanceof BitgetReadThrottle ? e.delay : 0,
    networks: readBitgetNetworks, address: readBitgetAddress,
  }, connection, unseal, fetcher, now);
  return {
    bitgetDepositConnected: source.connected,
    bitgetDepositProof: source.proof,
    bitgetDepositCurrent: source.current,
    bitgetDepositRecipient: source.recipient,
    throttleRemaining: source.throttleRemaining,
    recordThrottle: source.recordThrottle,
    revocationTime: source.revocationTime,
    watchReconnect: source.watchReconnect,
    reset: source.reset,
    close: source.close,
  };
}

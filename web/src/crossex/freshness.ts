import type { Opportunity, State } from './types.ts';
import type { LiveView } from './live-types.ts';

export const STATE_POLL_MS = 2000;
const expired = (at: number | null | undefined, now: number) => !Number.isFinite(at) || !at || now - at > 10000 || at > now + 1000;

/** Use server time plus monotonic elapsed time, independent of the user's clock.
 * Charging the entire request duration is conservative: slow responses never
 * make the data appear younger than it was when the server returned it. */
export function createServerClock(monotonic = () => performance.now()) {
  let serverAt = 0, sampledAt = monotonic();
  return {
    sample(now: number, requestStartedAt: number) {
      sampledAt = monotonic();
      serverAt = now + Math.max(0, sampledAt - requestStartedAt);
    },
    now: () => serverAt + Math.max(0, monotonic() - sampledAt),
  };
}

export function sourceIsStale(source: State['source'] | undefined, now: number, online: boolean) {
  return !online || !source || !['live', 'partial'].includes(source.state) || expired(source.updatedAt, now) || expired(source.generatedAt ?? source.updatedAt, now);
}

/** The account part of a snapshot may still be current while a separate order is being reconciled. */
export function verifiedAccountSnapshot(live: LiveView | undefined, now: number): live is LiveView {
  if (!live) return false;
  const { connection, asOf, account } = live;
  return connection.configured && connection.connected && connection.status === 'connected' && !connection.error &&
    !!connection.accountId && ['verified', 'allowed'].includes(connection.permissions.read) && !!account &&
    (account.user_id == null || String(account.user_id) === connection.accountId) &&
    ['DUAL', 'SINGLE'].includes(String(account.position_mode)) && account.position_mode === connection.positionMode &&
    ['CROSS_EXCHANGE', 'ISOLATED_EXCHANGE'].includes(String(account.account_mode)) &&
    !live.stale && !!asOf && Number.isFinite(asOf) && Number.isFinite(now) && now - asOf <= 15_000 && asOf <= now + 1000;
}

/** A still-live source must not keep an individual signal or its evidence alive. */
export function opportunityStaleReason(row: Opportunity, now: number) {
  if (row.transfer?.state === 'verified' && (!Number.isFinite(row.transfer.expiresAt) || now >= row.transfer.expiresAt!)) return '现货与充提证据已到期，等待重新核验';
  if (!Number.isFinite(row.expiresAt) || now >= row.expiresAt) return '机会已到期，等待新信号';
  return '';
}

import { reject, type Venue } from '../contracts.ts';
import type { ExecutionEntryContext, ExecutionEntryModule } from '../execution-entry-contracts.ts';
import { notionalPairPolicy } from '../legs/pair-policy.ts';
import type { RebalanceHeldLeg } from '../legs/rebalance-policy.ts';
import { hynixRebalancePolicy } from './execution-policy.ts';

export interface HynixExecutionOptions {
  /** Checks rule-owned and cross-venue positions on the bound account synchronously, including inside the confirm transaction and before sending. */
  checkHynixRebalance?: (venue: Venue, accountKey: string, held?: readonly RebalanceHeldLeg[]) => void;
}

export function createHynixExecution(
  { environment }: Pick<ExecutionEntryContext, 'environment'>,
  { checkHynixRebalance }: HynixExecutionOptions,
) {
  // A standalone live executor can share an account while using a different data directory from the rule owner.
  const requireAuthority = checkHynixRebalance ?? (() => {
    if (environment === 'mainnet') reject('rebalance_service_required', '手动调平需要核对实盘规则持仓，请使用正式服务的海力士页面', 409);
  });
  return {
    pair: notionalPairPolicy,
    rebalance: { policy: hynixRebalancePolicy, requireAuthority },
  } satisfies ExecutionEntryModule;
}

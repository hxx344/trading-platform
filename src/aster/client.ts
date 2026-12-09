// The ASTER futures v3 transport (request budget, signing, answer classification) lives in `src/live/aster-client.ts`
// so the native-spread connector can share it; re-exported here for the ASTER modules.
export {
  ASTER_REST, AsterClient, CANCEL_UNKNOWN_ORDER_CODE, IP_CEILING, MIN_NOTIONAL_REJECT_CODE, NOT_FOUND_CODE, ORDER_REJECTIONS,
  POST_ONLY_REJECT_CODE, REDUCE_ONLY_REJECT_CODE, RequestBudget, TRANSFER_REJECTIONS, UNWIND_ORDER_REJECTIONS, classify,
  parseAsterCredentials, venueText,
} from '../live/aster-client.ts';
export type { AsterClientOptions, AsterCredentials, AsterRequestBudget, BudgetOptions, Failure, Lane, Priority, RequestBudgetState, SignedRequest } from '../live/aster-client.ts';

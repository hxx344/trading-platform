import { parseUpdateRequest as parseBaseRequest } from './update-handoff.ts';
import { isVersion } from './update-legacy.ts';
import type { UpdateRequest } from './update-types.ts';

// Only the control service and the root helper use this extension. The executor uses
// update-handoff.ts for version comparisons, and need not restart for a preview change.
export function parseUpdateRequest(raw: unknown): UpdateRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, 'from')) return parseBaseRequest(raw);
  const { from, ...base } = raw as Record<string, unknown>;
  const request = parseBaseRequest(base);
  if (!isVersion(from)) throw new Error('起始版本无效');
  return { ...request, from };
}

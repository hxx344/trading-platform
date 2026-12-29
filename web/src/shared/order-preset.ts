export type TemplateValues = { slippage: string; batch?: string; interval?: string };
export type Scope = { desk: 'native' | 'crossex'; pair: string; action: string; unit: string; timed: boolean; sizing?: 'amount' | 'quantity' };

export function presetKey(scope: Scope, slot: number) {
  const { desk, pair, action, unit, timed } = scope;
  return 'trading.order-parameters.v1.' + JSON.stringify([desk, pair, action, unit, timed, scope.sizing, slot]);
}

// The only persisted fields are numeric inputs. Never restore a plan, account or authorization.
export function orderParameters(scope: Scope, value: unknown): TemplateValues | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { slippage, batch, interval } = value as Record<string, unknown>;
  const native = scope.desk === 'native';
  if (typeof slippage !== 'string' || !(native ? /^\d{1,4}$/ : /^\d{1,3}(?:\.\d{1,8})?$/).test(slippage) ||
    +slippage < (native ? 1 : 0) || +slippage > (native ? 1000 : 500)) return null;
  if (!scope.timed) return { slippage };
  if (typeof batch !== 'string' || !/^\d{1,18}(?:\.\d{1,24})?$/.test(batch) || !(+batch > 0) ||
      typeof interval !== 'string' || !/^\d{1,5}$/.test(interval) || +interval < 1 || +interval > 86400) return null;
  return { slippage, batch, interval };
}

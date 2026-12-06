/** The UTC trading day changes when the daily M50 signal becomes due. Used by the engine and the desk. */
export const M50_SIGNAL_HOUR_UTC = 8;
export const M50_SIGNAL_MINUTE_UTC = 15;
export function m50SignalDay(at: number): string {
  return new Date(at - (M50_SIGNAL_HOUR_UTC * 60 + M50_SIGNAL_MINUTE_UTC) * 60_000).toISOString().slice(0, 10);
}

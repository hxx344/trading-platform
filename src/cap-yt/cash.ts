export const CAP_CASH_TTL = 180_000;
export type CapCash = {
  at: number; from: number; fundingUsd: number; feesUsd: number; realizedUsd: number; netUsd: number;
  trades: number; fundingEvents: number; bnbEstimated: boolean;
};
export type CapCashRead = { cash: CapCash; issue: null } | { cash: null; issue: string };
export const pendingCash = (issue = '正在核对 Binance CAPUSDT 历史流水'): CapCashRead => ({ cash: null, issue });

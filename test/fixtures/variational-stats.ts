// 同一批公开目录供筛选采集器、跨所详情和实盘连接器的替身 REST 使用。
export const varStatsReceivedAt = Date.parse('2026-12-02T07:00:00Z');

export const varStatsFixture = {
  listings: [
    {
      ticker: 'KAITO-PERP', contract_type: 'perpetual', name: 'Kaito', mark_price: '2.051',
      volume_24h: '1250000', open_interest: { long_open_interest: '150000.124', short_open_interest: '140000.124' },
      funding: { interval_seconds: 28800, next: { annualized_rate: '0.1752' } },
      base_spread_bps: '6.125',
      quotes: {
        updated_at: '2026-12-02T14:59:50+08:00',
        base: { bid: '2.0490', ask: '2.0530' },
        size_1k: { bid: '2.048', ask: '2.054' },
        size_100k: { bid: '2.040', ask: '2.062' },
      },
    },
    { ticker: 'KAITO-SWAP', contract_type: 'swap', mark_price: '70', quotes: { base: { bid: '69', ask: '71' } } },
    {
      ticker: 'XNY-PERP', mark_price: '1', open_interest: { long_open_interest: '0' },
      funding: { interval_seconds: 3599, next: { annualized_rate: '100' } },
      quotes: {
        updated_at: '2026-12-02T07:01:00.001Z',
        base: { bid: '0.994', ask: '1.006' },
        size_1k: { bid: '2', ask: '1' },
        size_100k: { bid: '-1', ask: '2' },
      },
    },
  ],
};

// CEX 接针（Gate + Bitget -> Binance 同步对冲）各懒加载页签共用的常量、类型与逐笔订单明细面板。
import { useState } from 'react';
import type { WickLegRoleTotal, WickOrderDetailRow, WickPositionOrdersView } from '../../../src/cex-wick/order-detail.ts';
import type { CatchVenueId, WickMode, WickPositionRecord } from '../../../src/cex-wick/types.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { Badge, Metric, stampMsText, stampText, useWrite } from '../varlighter/parts.tsx';
import {
  catchVenueLabel,
  fmtFeeRatePct,
  fmtNum,
  fmtUsd,
  type CexWickTab,
} from '../cex-wick-form.ts';

export type WriteHandle = ReturnType<typeof useWrite>;

export const STATE_PATH = '/api/cex-wick/state';
export const UNIVERSE_PATH = '/api/cex-wick/universe';

export const TABS: { id: CexWickTab; label: string }[] = [
  { id: 'overview', label: '总览' },
  { id: 'universe', label: '选币与挂单网' },
  { id: 'settings', label: '参数与风控' },
  { id: 'history', label: '历史与录制' },
];

export const TAB_LABELS = Object.fromEntries(TABS.map(item => [item.id, item.label])) as Record<CexWickTab, string>;

export const STATUS_DOT: Record<'ok' | 'warn' | 'err' | 'info' | 'muted', string> = {
  ok: 'ok',
  warn: 'warn',
  err: 'bad',
  info: 'info',
  muted: '',
};

export const BADGE_MAP: Record<'ok' | 'warn' | 'err' | 'info' | 'muted', 'ok' | 'warn' | 'bad' | 'info' | ''> = {
  ok: 'ok',
  warn: 'warn',
  err: 'bad',
  info: 'info',
  muted: '',
};

export const VENUE_IDS: readonly CatchVenueId[] = ['gate', 'bitget'];

export interface HistoryPayload {
  items: WickPositionRecord[];
  hasMore: boolean;
  mode: WickMode | 'all';
  venue: CatchVenueId | 'all';
  nextBefore: string | null;
}

export function PositionOrdersPanel({
  position,
  onClose,
  onExpired,
}: {
  position: WickPositionRecord;
  onClose: () => void;
  onExpired: () => void;
}) {
  const [leg, setLeg] = useState<'catch' | 'binance'>('catch');
  const url = `/api/cex-wick/positions/${encodeURIComponent(position.id)}/orders?leg=${leg}&limit=30&mode=${position.mode}`;
  const res = useLiveResource<WickPositionOrdersView>(url, { intervalMs: 15_000, timeoutMs: 10_000, onExpired });
  const view = res.data;

  return <section className="panel" data-cex-wick-order-detail>
    <div className="section-head">
      <div>
        <h2>仓位逐笔订单证据：{catchVenueLabel(position.venue)} · {position.symbol}</h2>
        <span className="small-note cw-mono">
          仓位 {position.id} · 接针费率 Maker {fmtFeeRatePct(position.catchMakerFeeRate)} / Taker {fmtFeeRatePct(position.catchTakerFeeRate)} · Binance Taker{' '}
          {fmtFeeRatePct(position.binanceTakerFeeRate)}
        </span>
      </div>
      <div className="cw-actions">
        <div className="cw-seg" role="group" aria-label="按腿筛选">
          <button
            type="button"
            className={`table-toggle${leg === 'catch' ? ' active' : ''}`}
            aria-pressed={leg === 'catch'}
            onClick={() => setLeg('catch')}
          >
            {catchVenueLabel(position.venue)} 接针腿
          </button>
          <button
            type="button"
            className={`table-toggle${leg === 'binance' ? ' active' : ''}`}
            aria-pressed={leg === 'binance'}
            onClick={() => setLeg('binance')}
          >
            Binance 对冲腿
          </button>
        </div>
        <button type="button" className="button secondary" onClick={onClose}>
          关闭明细
        </button>
      </div>
    </div>

    <div className="panel-body cw-stack">
      {!view ? (
        <StatePanel kind={res.status === 'error' ? 'error' : 'loading'} title={res.status === 'error' ? '加载订单证据失败' : '加载订单证据…'} detail={res.error?.message} />
      ) : (
        <>
          {view.gaps.length > 0 ? (
            <Callout tone="warning">
              <ul>{view.gaps.map(g => <li key={g}>{g}</li>)}</ul>
            </Callout>
          ) : null}

          {view.totals.length > 0 ? (
            <div className="cw-kpi-grid">
              {view.totals.map((t: WickLegRoleTotal) => (
                <Metric
                  key={t.role}
                  label={`${t.role} (${t.count} 笔)`}
                  value={`成交 ${fmtNum(t.filledQty)}`}
                  foot={`仓位记账 ${fmtNum(t.positionQty)} · ${t.matches ? '账实一致' : '存在差额'}`}
                  tone={t.matches ? 'ok' : 'bad'}
                />
              ))}
            </div>
          ) : null}

          {view.items.length === 0 ? (
            <TableEmpty>本腿暂无订单记录</TableEmpty>
          ) : <div className="table-wrap">
            <table className="data cw-table">
              <thead>
                <tr>
                  <th>场所 / 角色</th>
                  <th>本地单号 / 交易所单号</th>
                  <th>方向 / 类型</th>
                  <th>委托价 × 量</th>
                  <th>成交量 × 均价</th>
                  <th>手续费</th>
                  <th>状态</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {view.items.map((row: WickOrderDetailRow) => (
                  <tr key={row.clientOrderId}>
                    <td>{catchVenueLabel(row.venue)} · {row.role}</td>
                    <td className="cw-mono">{row.clientOrderId} / {row.venueOrderId ?? '—'}</td>
                    <td>{row.side} · {row.orderType ?? '—'}</td>
                    <td className="cw-mono">{row.price ?? '市价'} × {row.qty}</td>
                    <td className="cw-mono">{row.filledQty} × {row.avgPrice ?? '—'}</td>
                    <td className="cw-mono">{fmtUsd(row.feeUsd, 4)} ({row.feeSource})</td>
                    <td><Badge tone={row.terminal ? 'ok' : 'warn'}>{row.status}</Badge></td>
                    <td className="cw-mono">{stampText(row.placedAt)} / {row.closedAt ? stampMsText(row.closedAt) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </>
      )}
    </div>
  </section>;
}

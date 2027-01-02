// 改写自 project-aggregation 工作台 modules/monitor/app/perpetual-execution.tsx（提交 c84ba27）。改动：地址改为本服务的
// /api/monitor/perpetual/depth，请求走 api.ts（带页面请求标记；401 转登录，失败给服务的原因）；lib 从 src/vendor 引入。
import { memo, useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../api.ts";
import type { PerpetualQuote } from "../../../src/vendor/perpetual-types.ts";
import { depthEstimateExpired, type PerpetualDepthEstimate } from "../../../src/vendor/perpetual-execution.ts";
import type { FundingPayback } from "./perpetual-funding-payback.ts";
import { formatBreakEvenHours, paybackLabel, routeLabel } from "./perpetual-scanner.ts";
import "./perpetual-execution.css";

type Props = {
  long: Pick<PerpetualQuote, "exchange" | "symbol" | "base" | "displayBase">;
  short: Pick<PerpetualQuote, "exchange" | "symbol">;
  active: boolean;
  now: number;
  defaultNotional?: number;
  payback?: FundingPayback;
  takerOverrides?: Record<string, number>;
  initialEstimate?: PerpetualDepthEstimate | null;
  onExpired: () => void;
};
const number = (value: number | null, digits = 5) => value === null || !Number.isFinite(value) ? "—" : value.toLocaleString("zh-CN", { maximumFractionDigits: digits });
const percent = (value: number | null) => value === null || !Number.isFinite(value) ? "—" : `${value >= 0 ? "+" : ""}${value.toFixed(3)}%`;

function ExecutionInspector({ long, short, active, now, payback, defaultNotional = 20_000, takerOverrides, initialEstimate = null, onExpired }: Props) {
  const [amount, setAmount] = useState(() => String(defaultNotional));
  const [result, setResult] = useState<PerpetualDepthEstimate | null>(() => initialEstimate);
  const [fromAutoCache, setFromAutoCache] = useState(() => Boolean(initialEstimate));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null), id = useId();
  useEffect(() => {
    if (!active) pending.current?.abort();
    const visibility = () => { if (document.hidden) pending.current?.abort(); };
    document.addEventListener("visibilitychange", visibility);
    return () => { pending.current?.abort(); document.removeEventListener("visibilitychange", visibility); };
  }, [active]);

  async function inspect() {
    if (!active || document.hidden || busy) return;
    const notional = Number(amount);
    if (!Number.isFinite(notional) || notional <= 0 || notional > 10_000_000) { setError("金额需大于 0 且不超过 10,000,000 USDT"); return; }
    pending.current?.abort();
    const controller = new AbortController(); pending.current = controller;
    setBusy(true); setError(null); setResult(null); setFromAutoCache(false);
    try {
      const body: Record<string, unknown> = {
        long: { exchange: long.exchange, symbol: long.symbol },
        short: { exchange: short.exchange, symbol: short.symbol },
        notional,
        ...(takerOverrides && Object.keys(takerOverrides).length ? { takerOverrides } : {}),
      };
      const data = await api<Partial<PerpetualDepthEstimate> | null>("/api/monitor/perpetual/depth", { body, signal: controller.signal, timeoutMs: 30_000 });
      if (!data || !Array.isArray(data.reasons) || typeof data.complete !== "boolean" || !Number.isFinite(data.generatedAt)) throw new Error("盘口校验返回格式不正确");
      if (!controller.signal.aborted && pending.current === controller) setResult(data as PerpetualDepthEstimate);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      if (!controller.signal.aborted && pending.current === controller) setError(cause instanceof ApiError ? cause.message : cause instanceof Error && cause.name === "TimeoutError" ? "盘口查询超时，请重试" : cause instanceof Error && cause.message === "盘口校验返回格式不正确" ? cause.message : "盘口查询失败，请重试");
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }
  const expired = result ? depthEstimateExpired(result, now) : false;
  const changed = result !== null && Number(amount) !== result.notional;
  const rt = result?.roundTrip ?? null;
  return <section className="perp-execution" aria-labelledby={`${id}-title`}>
    {payback ? <div className="perp-execution-payback">
      <h4>分批回本 · 开平各一挂一吃</h4>
      {payback.best ? <>
        <div className="perp-execution-legs">{[payback.best, payback.alternative].map((route, index) => {
          const [maker, taker] = route.maker === 'long' ? [long, short] : [short, long];
          return <div key={route.maker}>
            <h5>{routeLabel(route)} · {paybackLabel(route.breakEvenHours)}{index === 0 ? '（列表）' : ''}</h5>
            <p>{maker.exchange} 挂单 {number(route.makerPercent)}% · {taker.exchange} 吃单 {number(route.takerPercent)}%</p>
            <dl>
              <div><dt>往返手续费</dt><dd>{number(route.feePct, 4)}%</dd></div>
              <div><dt>一档点差与换汇</dt><dd>{number(route.bookCostPct, 4)}%</dd></div>
              <div><dt>分批总成本</dt><dd>{number(route.totalCostPct, 4)}%</dd></div>
              <div><dt>24h 净估算</dt><dd>{percent(route.net24hPct)}</dd></div>
            </dl>
          </div>;
        })}</div>
        <p>按当前 8h 费差 {percent(payback.spread8hPct)} 折算，列表取成本较低的组合。假设一档可补量，不计挂单点差收益、等待时间或额外冲击。挂单费率为假设，可在手续费设置里修改。</p>
      </> : <p className="perp-execution-warning">{payback.reason}，暂不估算分批回本。</p>}
    </div> : null}
    <div className="perp-execution-heading"><div><h4 id={`${id}-title`}>按金额校验盘口</h4><p>双腿整笔吃单并立即平仓，单独核验容量和滑点。{payback ? "修改金额不影响分批回本。" : "列表保持暂停。"}</p></div><span className="perp-execution-tag">{fromAutoCache && result ? "后台自动核验缓存" : "按需查询 · 无历史存储"}</span></div>
    <form className="perp-execution-form" onSubmit={event => { event.preventDefault(); void inspect(); }}>
      <label htmlFor={`${id}-amount`}>做多腿目标金额</label><div><input id={`${id}-amount`} type="number" inputMode="decimal" min="0.01" max="10000000" step="any" value={amount} onChange={event => setAmount(event.target.value)} disabled={busy} /><span>USDT</span></div>
      <button type="submit" disabled={busy || !active}>{busy ? "正在校验…" : result ? "重新校验" : "校验盘口"}</button>
    </form>
    {error ? <p className="perp-execution-warning" role="alert">{error}</p> : null}
    {result ? <div className="perp-execution-result" aria-live="polite">
      <p className={!result.complete || expired || changed ? "perp-execution-warning" : "perp-execution-status"}>{changed ? `金额已修改，下方保留 ${number(result.notional, 2)} USDT 的结果` : expired ? "当前盘口快照已过期，请重新校验" : result.complete ? "两腿公开盘口可覆盖目标开平数量" : "盘口校验未通过"} · {new Date(result.generatedAt).toLocaleTimeString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" })} 北京时间</p>
      <div className="perp-execution-metrics"><div><span>开仓盘口价差</span><strong>{percent(result.estimatedSpreadPct)}</strong><small>已计入开仓深度影响，未扣手续费</small></div><div><span>开仓价差损耗</span><strong>{result.entrySlippagePct === null ? "—" : `${number(result.entrySlippagePct, 3)} 个百分点`}</strong><small>相对两腿买卖一档</small></div><div><span>两腿目标标的数量</span><strong>{number(result.quantity)}</strong><small>{long.displayBase || long.base}{!result.long?.complete ? " · 做多盘口可见部分" : ""}</small></div></div>
      {rt ? <div className="perp-execution-metrics perp-execution-roundtrip">
        <div><span>立即平仓价差</span><strong>{percent(rt.exitSpreadPct)}</strong><small>{rt.exitSlippagePct === null ? "同快照反向平仓估算" : `平仓深度损耗 ${number(rt.exitSlippagePct, 3)} 个百分点`}</small></div>
        <div><span>往返总摩擦成本</span><strong>{rt.totalCostPct === null ? "—" : `${number(rt.totalCostPct, 3)}%`}</strong><small>{rt.bookCostPct !== null && rt.roundTripFeePct !== null ? `盘口 ${number(rt.bookCostPct, 3)}% + 费 ${number(rt.roundTripFeePct, 3)}%` : "含开平深度与双腿 taker 费"}</small></div>
        {payback ? <div><span>整笔盘口损耗</span><strong>{rt.bookCostPct === null ? "—" : `${number(rt.bookCostPct, 3)}%`}</strong><small>同一快照双腿开平</small></div>
          : <div><span>资金费回本 / 24h 净估算</span><strong>{rt.fundingBreakEvenHours === null ? "—" : `${formatBreakEvenHours(rt.fundingBreakEvenHours)} 回本`}</strong><small>{rt.net24hAfterRoundTripPct === null ? (rt.fundingSpread8hPct === null ? "当前 8h 费差非正或缺失" : `当前 8h 费差 ${percent(rt.fundingSpread8hPct)}`) : `24h 扣往返 ${percent(rt.net24hAfterRoundTripPct)}`}</small></div>}
      </div> : null}
      <div className="perp-execution-legs">{([['做多 / 买入', result.long], ['做空 / 卖出', result.short]] as const).map(([title, leg]) => leg ? <div key={title}><h5>{title} · {leg.exchange}</h5><p>{leg.symbol} · {leg.levels} 档 · {leg.transport.toUpperCase()}</p><dl><div><dt>{leg.complete ? "成交均价" : "部分成交均价"}</dt><dd>{number(leg.vwap)} USDT</dd></div><div><dt>盘口可覆盖金额</dt><dd>{number(leg.filledNotional, 2)} USDT</dd></div><div><dt>该侧公开档位总额</dt><dd>{number(leg.capacityNotional, 2)} USDT</dd></div></dl></div> : null)}</div>
      {rt?.reasons.length ? <ul className="perp-execution-warning">{rt.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul> : null}
      {result.reasons.length ? <ul className="perp-execution-warning">{result.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul> : null}
    </div> : null}
    <p className="perp-execution-footnote">金额指名义仓位，非保证金。整笔往返估算基于同一次 50 档公开快照，不包含下单步长、最小金额、价格保护与未来盘口变化；跨计价币使用现货买卖一档换算，未校验换汇深度。</p>
  </section>;
}

/** Reset results on a direction/contract change, even within the same coin. */
export const PerpetualExecution = memo(function PerpetualExecution(props: Props) {
  return <ExecutionInspector key={`${props.long.exchange}:${props.long.symbol}|${props.short.exchange}:${props.short.symbol}:${props.defaultNotional ?? 20_000}`} {...props} />;
});

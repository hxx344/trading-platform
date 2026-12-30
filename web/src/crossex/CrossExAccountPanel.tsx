import { useMemo, useState } from 'react';
import { isTradingVenue, type LegacyVenue, type State, type Venue } from '../../../src/crossex/types.ts';
import {
  accountLevFor, accountPosFor, isLegacyVenue, legacyKoruSymbol, ownedSymbolMap, parseSymbolInfo,
} from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { stamp } from '../labels.ts';
import { credentialsInputError, leverageDraft, num, sizeLabel, VENUE } from './crossex-form.ts';
import { Metric } from './CrossExMarket.tsx';
import { PairLeverage } from './PairLeverage.tsx';
import type { CrossExVM } from './use-crossex.ts';

const VENUES: LegacyVenue[] = ['GATE', 'BINANCE', 'OKX'];
const hasOwned = (state: State) => Object.values(ownedSymbolMap(state.owned, state.ownedBySymbol)).some(q => !new Decimal(q).isZero());

function CredentialsForm({ vm, version }: { vm: CrossExVM; version: string }) {
  const [inputError, setInputError] = useState<string | null>(null);
  return <>
    <form noValidate autoComplete="off" className="cx-config" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const key = String(fields.get('key') ?? '').trim();
      const secret = String(fields.get('secret') ?? '').trim();
      const error = credentialsInputError(key, secret);
      if (error) {
        setInputError(error);
        return;
      }
      setInputError(null);
      event.currentTarget.reset();
      void vm.setup({ key, secret }, version);
    }}>
      <label>Gate API Key<input name="key" required type="password" maxLength={256} autoComplete="new-password" onChange={() => setInputError(null)} /></label>
      <label>Gate API Secret<input name="secret" required type="password" maxLength={256} autoComplete="new-password" onChange={() => setInputError(null)} /></label>
      <button type="submit" className="button primary" disabled={vm.busy || vm.unavailable || vm.anyRunning}>{vm.state?.configured ? '验证并更换' : '验证并连接'}</button>
    </form>
    {inputError && <p className="err" role="alert">{inputError}</p>}
  </>;
}

export function CrossExAccountPanel({ vm, state }: { vm: CrossExVM; state: State }) {
  const { leverageInput, setLeverageInput } = vm;
  const selectedSymbol = leverageInput?.symbol ?? 'GATE_FUTURE_KORU_USDT';
  const { account } = state;
  // The parent mounts a fresh editor on each binding revision, including same-UID key rotation.
  const [version] = useState(state.bindingVersion);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const levOptions = useMemo(() => {
    if (vm.switchingShort) return [];
    const syms = new Set<string>([
      ...VENUES.map(legacyKoruSymbol),
      ...[vm.activePair.legA, vm.activePair.legB].filter(leg => isTradingVenue(leg.venue)).map(leg => leg.symbol),
      ...Object.entries(ownedMap).filter(([, q]) => !new Decimal(q).isZero()).map(([s]) => s),
      ...Object.entries(account?.positionsBySymbol ?? {}).filter(([, q]) => !new Decimal(q).isZero()).map(([s]) => s),
    ]);
    return [...syms].filter(s => parseSymbolInfo(s) !== null);
  }, [vm.switchingShort, vm.activePair, ownedMap, account?.positionsBySymbol]);
  const effectiveSym = levOptions.includes(selectedSymbol) ? selectedSymbol : levOptions[0] ?? 'GATE_FUTURE_KORU_USDT';
  const value = leverageInput?.symbol === effectiveSym ? leverageInput.value : '';
  const info = parseSymbolInfo(effectiveSym);
  const unit = sizeLabel(info?.base ?? '标的单位');
  const venue: Venue = info?.venue ?? 'GATE';
  const removeLocked = vm.anyOccupied || vm.busy || vm.unavailable || hasOwned(state) || !!state.pendingLeverage;
  const exposure = account && (account.openOrders.length > 0 ||
    VENUES.some(v => !new Decimal(account.positions[v]).isZero()) ||
    Object.values(account.positionsBySymbol ?? {}).some(q => !new Decimal(q).isZero()));
  const change = leverageDraft(state, venue, value, vm.now, effectiveSym);
  const blocked = vm.unavailable ? '等待服务刷新' : vm.busy ? '正在处理操作，请稍候' : change.error;
  const unavailableConflicts = !account && !vm.marketOnly && !vm.switchingShort && state.leverageConflicts
    ? [...new Set(['*', effectiveSym, vm.activePair.legA.symbol, vm.activePair.legB.symbol])]
      .flatMap(sym => state.leverageConflicts?.[sym] ?? []) : [];
  if (!state.configured) return <section className="panel cx-setup">
    <div className="panel-heading"><h2>连接专用 Gate CrossEx 账户</h2></div>
    <div className="panel-body">
      <p>使用跨所全仓、单向持仓的专用 Gate API Key。无需原生其他所密钥。</p>
      <CredentialsForm vm={vm} version={version} />
    </div>
  </section>;
  return <section className="panel cx-setup">
    <div className="panel-heading"><h2>Gate CrossEx · UID {vm.switchingShort ? '待核实' : account?.uid ?? '待核实'}</h2>
      <button type="button" className="button secondary" disabled={removeLocked || !!exposure} onClick={() => void vm.setup(null, version)}>移除连接</button>
    </div>
    <div className="panel-body">
      {unavailableConflicts.length > 0 && <div className="cx-line cx-warn" role="status">{unavailableConflicts.join('；')}</div>}
      {account && <>
        {!vm.switchingShort && <div className="cx-line">
          <span>账户净值 <b>{num(account.equity, 2)} {vm.isLegacyPair ? 'USDT' : 'USD'}</b></span>
          <span>初始保证金 <b>{num(account.initialMargin, 2)} {vm.isLegacyPair ? 'USDT' : 'USD'}</b></span>
          <span>可用保证金 <b>{num(account.available, 2)} {vm.isLegacyPair ? 'USDT' : 'USD'}</b></span>
          <span>读取于 {stamp(account.at)}</span>
        </div>}
        {!vm.switchingShort && <div className="cx-positions">
          {levOptions.slice(0, 6).map(sym => {
            const p = parseSymbolInfo(sym);
            const pos = accountPosFor(account, sym);
            const own = ownedMap[sym] ?? '0';
            const lev = accountLevFor(account, sym) ?? '—';
            const isLegSym = Boolean(p && isLegacyVenue(p.venue) && sym === legacyKoruSymbol(p.venue));
            const name = p ? VENUE[p.venue] + (isLegSym ? '' : ' ' + p.base) : sym;
            const label = `${name} · ${lev}× · 实仓 / 本模块（${sizeLabel(p?.base ?? '标的单位')}）`;
            return <Metric key={sym} name={label} value={`${pos} / ${own}`} />;
          })}
        </div>}
        {!vm.switchingShort && <PairLeverage vm={vm} state={state} />}
        {!vm.marketOnly && <><form className="cx-config" onSubmit={async event => {
          event.preventDefault();
          if (blocked || !change.request) return;
          if (await vm.leverage(venue, value, effectiveSym)) {
            setLeverageInput(cur => cur === leverageInput ? undefined : cur);
          }
        }}>
          <label>调整实盘杠杆<select disabled={vm.busy || vm.switchingShort} value={isLegacyVenue(venue) && effectiveSym === legacyKoruSymbol(venue) ? venue : effectiveSym} onChange={e => {
            const raw = e.target.value;
            setLeverageInput({ symbol: isLegacyVenue(raw) ? legacyKoruSymbol(raw) : raw, value: '' });
          }}>
            {vm.switchingShort ? <option>核对组合中…</option> : levOptions.map(sym => {
              const p = parseSymbolInfo(sym);
              const optVal = p && isLegacyVenue(p.venue) && sym === legacyKoruSymbol(p.venue) ? p.venue : sym;
              return <option key={sym} value={optVal} disabled={!isTradingVenue(p?.venue)}>{p ? `${VENUE[p.venue]} ${p.base}/${p.quote}` : sym}</option>;
            })}
          </select></label>
          <label>目标倍数<input disabled={vm.busy} required inputMode="numeric" value={value}
            onChange={e => setLeverageInput({ symbol: effectiveSym, value: e.target.value })} maxLength={3} /></label>
          <button type="submit" className="button secondary" disabled={!!blocked || !change.request}>修改杠杆</button>
        </form>
        <div className="cx-line" role="status">
          {!vm.switchingShort && change.detail && <span>{change.detail}</span>}
          <span className={blocked && value ? 'cx-warn' : 'muted'}>{blocked || `只调整所选合约，不改变持仓数量（${unit}）。`}</span>
        </div></>}
      </>}
      <details>
        <summary>更换密钥 · 只允许同一 UID 重新验证，原任务和归属不变</summary>
        {vm.anyRunning ? <small>更换密钥前请先暂停任务。</small> : <CredentialsForm vm={vm} version={version} />}
      </details>
    </div>
  </section>;
}

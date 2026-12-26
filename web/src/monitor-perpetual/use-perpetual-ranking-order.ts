import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import { keepPositions, rankingKey } from './perpetual-ranking-order.ts';
import { groupScannerRows, SCANNER_GROUP_PAGE_SIZE, SCANNER_ROW_BUDGET } from './perpetual-scanner.ts';
import type { shortlistOpportunities } from './perpetual-shortlist.ts';

export const RANKING_INTERVAL_SECONDS = 15;

interface ReadingOrder {
  round: object;
  rows: string[];
  bases: string[];
  cards: Map<string, string>;
}

/** A batch of quotes, a scanner backfill and a depth result can all change
 * rank independently. Give them one clock, independent of their arrival rate. */
export function usePerpetualRankingOrder(
  current: PerpetualSpread[], grouped: boolean, page: number, scope: object | null, paused: boolean,
  selectCards: (displayed?: ReadonlyMap<string, string>) => ReturnType<typeof shortlistOpportunities>,
) {
  const [fixed, setFixed] = useState(false);
  const [revision, reorder] = useReducer(value => value + 1, 0);
  const round = useMemo(() => ({}), [scope, revision]);
  const active = !paused && scope !== null && current.length > 0;
  useEffect(() => {
    if (!active || fixed) return;
    const timer = window.setTimeout(reorder, RANKING_INTERVAL_SECONDS * 1000);
    return () => window.clearTimeout(timer);
  }, [active, fixed, round]);

  const committed = useRef<ReadingOrder | null>(null);
  const result = useMemo(() => {
    const prior = active && committed.current?.round === round ? committed.current : null;
    const ranking = prior ? keepPositions(current, prior.rows, rankingKey, grouped ? 0 : page * SCANNER_ROW_BUDGET) : current;
    const liveGroups = grouped ? groupScannerRows(ranking) : null;
    const groups = liveGroups && prior ? keepPositions(liveGroups, prior.bases, group => group.base, page * SCANNER_GROUP_PAGE_SIZE) : liveGroups;
    const shortlist = selectCards(prior?.cards);
    return { ranking, groups, shortlist };
  }, [current, grouped, page, active, round, selectCards]);
  // A deferred render that React discarded must never set the next reading order.
  useLayoutEffect(() => {
    // Inspection may pin a card on page one. Never replace a manually fixed
    // order with that temporary arrangement. On return only live matches apply.
    if (paused && fixed) return;
    committed.current = active ? {
      round,
      rows: result.ranking.map(rankingKey),
      bases: result.groups?.map(group => group.base) ?? [],
      cards: new Map(result.shortlist.leaders.map(({ row }) => [row.base, rankingKey(row)])),
    } : null;
  }, [active, round, result, paused, fixed]);

  function changeFixed(next: boolean) {
    setFixed(next);
    if (!next) reorder();
  }
  return { ...result, fixed, changeFixed, reorder };
}

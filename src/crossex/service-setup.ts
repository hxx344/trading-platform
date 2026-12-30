import { randomUUID } from 'node:crypto';
import { disarmAdl } from './adl.ts';
import { nyseMarketCloseInfo } from '../market/nyse-calendar.ts';
import { saveCredentials, validateCredentials } from './credentials.ts';
import type { Runtime } from './execution.ts';
import { active } from './guards.ts';
import { conflict, type Ledger, type Book } from './ledger.ts';
import { collectRequiredSymbols } from './pair.ts';
import { emptyRebalanceState } from './rebalance.ts';
import type { Credentials, PairConfig } from './types.ts';
import type { Accept } from './service-command.ts';
import { fingerprint } from './service-access.ts';

interface BindingOptions {
  book: Book;
  dir: string;
  now: () => number;
  acquire(uid: string): Promise<void>;
  release(): void;
  assertActive(): void;
  clearHistoryCache(): void;
  clearAccount(): void;
}

export function createBindingCommands({ book, now, dir, acquire, release, assertActive, clearHistoryCache, clearAccount }: BindingOptions) {
  // 解绑不重置当日预算，其他 UID 的计数仅留在私有账本。
  function switchRebalanceOwner(draft: Ledger, uid?: string) {
    const reb = draft.rebalance;
    if (!reb) return;
    if (uid && uid === draft.binding?.uid) {
      // 同 UID 换凭据仍需保留原单证据和所有冷却计数。
      reb.config.enabled = false;
      delete reb.authorization;
      return;
    }
    if (reb.pending) throw conflict('存在待核调仓委托，请先核对调仓');
    const date = nyseMarketCloseInfo(now()).nyDate;
    const days = Object.fromEntries(Object.entries(reb.dailyByUid ?? {}).filter(([, d]) => d.date === date));
    if (draft.binding && reb.daily?.date === date) days[draft.binding.uid] = reb.daily;
    draft.rebalance = { ...emptyRebalanceState(), config: { ...reb.config, enabled: false },
      dailyByUid: days, daily: uid ? days[uid] : undefined };
  }

  // Commit intent, generation and receipt together before changing the credential file.
  // A crash in the gap leaves a fingerprint mismatch, never an active unrecorded key.
  async function bind(uid: string, credentials: Credentials, accept: Accept) {
    await acquire(uid);
    clearHistoryCache();
    clearAccount();
    const receipt = accept({ message: '已核实账户并受理连接变更，请以最新账户读数为准' }, draft => {
      draft.bindingVersion = randomUUID();
      if (draft.job) delete draft.job.autoResume;
      disarmAdl(draft, '连接已变化，请人工核查 ADL');
      switchRebalanceOwner(draft, uid);
      draft.binding = { uid, fingerprint: fingerprint(credentials) };
      if (!draft.leverage) draft.notice = null;
    });
    try {
      assertActive();
      saveCredentials(dir, credentials);
    } catch {
      const message = '凭据写入未确认，请核对账户并使用同一 UID 重新验证连接';
      try { book.update(draft => { draft.notice = message; }); } catch { /* ignore */ }
      return { message };
    }
    return receipt;
  }

  function unbind(accept: Accept) {
    clearAccount();
    clearHistoryCache();
    const receipt = accept({ message: '已停用专用连接' }, draft => {
      draft.bindingVersion = randomUUID();
      delete draft.adl;
      switchRebalanceOwner(draft);
      draft.binding = null; draft.job = null; draft.notice = null;
    });
    release();
    try {
      assertActive();
      saveCredentials(dir, null);
    } catch {
      const message = '连接已停用，未能确认原凭据文件已删除，请核查';
      try { book.update(draft => { draft.notice = message; }); } catch { /* ignore */ }
      return { message };
    }
    return receipt;
  }
  return { bind, unbind };
}

export function prepareRotation(
  { book }: Pick<Runtime, 'book'>, s: Ledger, credentialsInput: unknown, currentActivePair: () => PairConfig,
) {
  if (s.job?.status === 'running') throw conflict('请先暂停计划');
  const credentials = validateCredentials(credentialsInput);
  const trackedRotate = () => collectRequiredSymbols(currentActivePair(), book.state.owned, book.state.ownedBySymbol, [
    ...(book.state.leverage?.symbol ? [book.state.leverage.symbol] : []),
    ...(book.state.rebalance?.pending ? [book.state.rebalance.pending.pair.legA.symbol, book.state.rebalance.pending.pair.legB.symbol] : []),
  ]);
  return { credentials, trackedRotate };
}

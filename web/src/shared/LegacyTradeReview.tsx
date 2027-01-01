import { useRef, useState } from 'react';
import { api } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout } from '../StateViews.tsx';
import { loginReviewKey, legacyReviewed, tradeSession } from './trade-session.ts';
import { readTradeRequest } from './trade-request-client.ts';
import { RequestIds } from './request-ids.ts';
import { DOMAIN_VERIFY_GUIDES } from './pending-trade-labels.ts';
import type { TradeRequestKey } from '../../../src/trade-request.ts';

const domains = { options: '期权', apyx: 'Apyx', 'exdiv-arb': '除息套利', mev: 'MEV',
  dex: 'DEX', execution: '双腿执行', 'oil-rules': '双腿规则' };
type Original = TradeRequestKey & { domain: keyof typeof domains; previous: boolean };

// Only examine this application's pending records. No prior-login identifier,
// business reference or request content is rendered in a different login.
function originals() {
  const pending: Original[] = [];
  const login = tradeSession();
  if (!login) return pending;
  const collect = (key: string, fallback?: keyof typeof domains, previous = false) => {
    let parsed;
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) return;
      parsed = JSON.parse(raw);
    } catch { return; } // A damaged key must not hide another module's handoff.
    for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
      const domain = fallback ?? row?.domain;
      const operation = row?.operation ?? (row?.kind === 'auto' ? 'native-start' : 'confirm');
      if (typeof domain !== 'string' || !Object.hasOwn(domains, domain)
        || typeof operation !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(operation)
        || typeof row?.requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(row.requestId) || row.sessionScope === login
        || legacyReviewed(sessionStorage, login, row.requestId)) continue;
      pending.push({ domain: domain as Original['domain'], operation, requestId: row.requestId, previous: previous || !!row.sessionScope });
    }
  };
  try {
    for (const domain of ['apyx', 'options', 'mev', 'exdiv-arb'] as const)
      collect(`tp:pending-trade:v1:${location.pathname}:${domain}`, domain);
    for (const [key, domain] of [['trading-platform:trade-requests:v1', undefined], ['trading-platform:dex-commands:v1', 'dex'],
      ['trading-platform:native-spread:confirm:v1:' + location.pathname, 'execution']] as const) {
      collect(key, domain);
      for (let i = 0; i < sessionStorage.length; i++) {
        const name = sessionStorage.key(i);
        if (name?.startsWith(key + ':login:') && name !== key + ':login:' + login) collect(name, domain, true);
      }
    }
  } catch { /* The owning request tracker handles unavailable or invalid storage. */ }
  return pending;
}

export function LegacyTradeReview() {
  const [rows] = useState(originals);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const ids = useRef(new RequestIds());
  const dialog = useDialogGuard();
  const [index, setIndex] = useState(0);
  const row = rows[index];
  if (!row) return null;
  async function review(entry: Original) {
    setBusy(true);
    setMessage('');
    try {
      const { domain, operation, requestId: original, previous } = entry;
      const scope = tradeSession();
      if (!scope) return;
      let result = '另一登录的回执只能由原会话查看。';
      if (!previous) {
        const status = await readTradeRequest(domain, operation, original).catch(() => ({ state: 'unavailable' as const }));
        if (status.state === 'unavailable') throw new Error('原回执暂不可读，请恢复连接后再次核对');
        result = status.state === 'accepted' ? '当前登录已核实受理，业务编号 ' + status.receipt.reference.id
          : status.state === 'rejected' ? '当前登录已核实原请求被拒绝。' : '无法确认原请求是否受理。';
      }
      if (!dialog.isAlive() || !await dialog.confirm([result,
        previous ? '请由原登录核实原始编号及执行进度，本页不能代查。' : '原号 ' + original,
        ...(previous ? [] : [DOMAIN_VERIFY_GUIDES[domain][0]]),
        '请核实当前账户的在途委托、完整成交和实际仓位。确认后仅登记本次人工交接，当前登录将独立操作。原号保留，不解除业务冻结，不重发。'].join('\n'),
        { title: domains[domain] + '旧请求交接', confirmLabel: '已核实，登记交接', tone: 'danger' })) return;
      const reply = await ids.current.run(original, operation, async requestId => {
        const answer = await api<{ requestId: string; recorded: boolean }>('/api/jobs/review-login', {
          body: { requestId, operation, original, domain, confirm: true },
        });
        if (answer.recorded !== true || answer.requestId !== requestId || scope !== tradeSession())
          throw new Error('交接登记未核实，请按原号重试');
        return answer;
      }, () => false);
      sessionStorage.setItem(loginReviewKey(scope, original), reply.requestId);
      location.reload();
    } catch (e) { setMessage(e instanceof Error ? e.message : '无法登记交接，保留原号'); }
    finally { setBusy(false); }
  }
  return <Callout tone="warning">
    {domains[row.domain]} 有旧登录或升级前的待核记录（共 {rows.length} 条）。请先核对业务状态，避免重复操作。
    {rows.length > 1 && <select aria-label="选择旧请求" disabled={busy} value={index}
      onChange={e => { setIndex(Number(e.target.value)); setMessage(''); }}>
      {rows.map((item, i) => <option key={i} value={i}>{i + 1} · {domains[item.domain]} · {item.operation}</option>)}
    </select>}
    <button className="button secondary" type="button" disabled={busy} onClick={() => void review(row)}>核对旧请求</button>
    {message && <span role="status">{message}</span>}
  </Callout>;
}

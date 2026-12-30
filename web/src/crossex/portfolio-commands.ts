import type { Credentials, State } from '../../../src/crossex/types.ts';
import { formatPairLabel, pairKey, samePair } from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { api } from '../api.ts';
import { validSessionScope, scopedStopQuestion } from '../domain-trade-requests.ts';
import { handoffVersion, heldRows, portfolioOccupied, sameHandoff, showAccountHandoff, type PortfolioChange,
} from './portfolio-form.ts';
import type { CrossExCommands } from './use-crossex-session.ts';

export function portfolioCommands(commands: CrossExCommands) {
  const {
    perform, state, unavailable, anyRunning, anyOccupied, dialog, latest, accountId, write, sessionScope,
    marketOnly, activePair, activeKey,
  } = commands;

  const setup = (credentials: Credentials | null, bindingVersion: string) => perform(async () => {
    if (!state || unavailable || anyRunning || ((anyOccupied || state.pendingLeverage) && !credentials)) return;
    if (!bindingVersion || bindingVersion !== state.bindingVersion) throw new Error('连接已变化，请重新填写并确认');
    const save = !!credentials;
    const rotating = save && state.configured;
    const question = save
      ? (rotating ? '只允许同一 UID 重新验证，原任务和归属不变。' : '') +
        '将专用 API Key 和 Secret 保存到此服务的执行目录，用于读取账户及执行后续确认的实盘委托。请确保没有其他终端操作该专户。'
      : '移除此服务保存的 CrossEx 连接。不会撤销交易所 API Key，也不会平仓。';
    if (!await dialog.confirm(question, { title: rotating ? '更换 CrossEx 密钥' : save ? '连接 Gate CrossEx' : '移除 CrossEx 连接', confirmLabel: rotating ? '确认更换' : save ? '确认连接' : '确认移除', tone: 'danger' })) return;
    const current = latest.current.state;
    if (latest.current.unavailable || current?.bindingVersion !== bindingVersion || current.configured !== state.configured ||
        current.account?.uid !== accountId || current.portfolio?.pairs.some(row => row.job?.status === 'running') ||
        (!credentials && (current.pendingLeverage || current.portfolio?.pairs.some(portfolioOccupied)))) throw new Error('账户状态已变化，请重新核对');
    await write('setup', { credentials, bindingVersion });
  });

  const changePortfolio = (change: PortfolioChange) => perform(async () => {
    const portfolio = state?.portfolio;
    if (!state?.configured || !portfolio || !validSessionScope(sessionScope)) return;
    const { action } = change;
    const { bindingVersion } = state;
    const { version } = portfolio;
    const identity = 'CrossEx 专户' + (accountId ? ' ' + accountId : '');
    const same = (current: State | null) => dialog.isAlive() && current?.configured === true &&
      current.sessionScope === sessionScope && current.bindingVersion === bindingVersion &&
      current.portfolio?.version === version;
    const body = { ...change, version: action === 'handoff-flat' ? handoffVersion(state) : version, bindingVersion };
    if (action === 'pause-opens' || action === 'halt') {
      const halt = action === 'halt';
      const label = halt ? '全部急停' : '暂停全部开仓';
      const what = halt
        ? '停止全部组合的开仓与平仓计划，关闭自动调仓和 ADL 自动只减。'
        : '暂停全部组合当前的开仓任务。平仓计划和自动调仓设置不变。';
      const question = [identity, what, '服务将停止追加相应批次并尝试撤销余单。已成交部分仍可能触发对冲，未决委托保留原号待核。已有持仓不会自动平仓。'].join('\n');
      await write('portfolio', body, {
        target: action + '/' + bindingVersion, confirmFirst: true,
        visible: () => same(latest.current.state),
        current: async () => same(await api<State>(latest.current.path)),
        confirm: original => dialog.confirm(scopedStopQuestion(original, question), {
          title: 'CrossEx · ' + label, confirmLabel: '确认' + label, tone: 'danger',
        }),
      });
      return;
    }
    if (unavailable) return;
    if (change.action === 'handoff-flat') {
      if (!showAccountHandoff(state)) return;
      const question = [identity + ' · 整户交接',
        ...heldRows(state).map(r => formatPairLabel(r.pair) + ' · 本组 A / B ' + r.ownedA + ' / ' + r.ownedB),
        '仅在已人工平掉整户所有仓位、撤清所有挂单且任务停稳满 10 秒后确认。若只平了其中一组，请在该组任务中交接。',
        '服务将间隔 3 秒核对两次全户实仓。全户均为空仓后才会清除所有持仓归属并终止对应计划。不会下单。',
      ].join('\n');
      if (!await dialog.confirm(question, { title: '整户外部全平交接', confirmLabel: '确认整户全平并交接', tone: 'danger' })) return;
      const current = latest.current.state;
      if (!current || !sameHandoff(state, current) || !showAccountHandoff(current)) throw new Error('组合或账户已变化，请重新核对');
    } else if (change.action === 'limits') {
      const { limits } = change;
      const amount = (v: string) => new Decimal(v).isZero() ? '未另设' : v + ' USD';
      const question = [
        identity + ' · 所有组合',
        '同时发单组数 ' + portfolio.limits.concurrency + ' → ' + limits.concurrency,
        '全户名义限额 ' + amount(portfolio.limits.maxTotalUsd) + ' → ' + amount(limits.maxTotalUsd),
        '单组名义限额 ' + amount(portfolio.limits.maxPairUsd) + ' → ' + amount(limits.maxPairUsd),
        '名义按两腿绝对值之和计算。修改限额不会自动平仓。',
      ].join('\n');
      if (!await dialog.confirm(question, { title: '确认修改组合限额', confirmLabel: '确认保存限额', tone: 'danger' })) return;
    } else if (change.action === 'remove') {
      const row = portfolio.pairs.find(r => r.key === pairKey(change.pair));
      if (!row || portfolioOccupied(row)) throw new Error('请先核清任务与持仓，关闭自动调仓和 ADL 保护');
      if (!await dialog.confirm([identity, formatPairLabel(change.pair), '只移除空仓且空闲的组合，不会下单或平仓。'].join('\n'),
        { title: '移除组合', confirmLabel: '确认移除组合' })) return;
    } else if (change.action !== 'save' || marketOnly || !samePair(change.pair, activePair)) return;
    if (!same(latest.current.state) || latest.current.unavailable || latest.current.activeKey !== activeKey) {
      throw new Error('组合或账户已变化，请重新核对');
    }
    await write('portfolio', body);
  }, change.action === 'pause-opens' || change.action === 'halt');


  return { setup, changePortfolio };
}

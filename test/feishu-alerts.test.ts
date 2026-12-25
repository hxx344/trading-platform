// The Feishu alert switches (src/service/feishu-alerts.ts, docs/feishu-alerts.md): the registry, how finished texts are
// sorted into categories, the store beside the outbox, the notifier leaving out what is switched off, and the page's logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../src/contracts.ts';
import {
  ALERT_CATEGORIES,
  ALERT_GROUPS,
  capYtCategory,
  crossexCategory,
  crowdsecCategory,
  fundingArbCategory,
  fundingbookCategory,
  healthCategory,
  mevCategory,
  openAlertSettings,
  optionsCategory,
  tokenRegimeCategory,
  type AlertCategory,
  type AlertGroup,
} from '../src/service/feishu-alerts.ts';
import { EVENT_CATEGORIES, createNotifier, describeEvent, type EventRow, type JobSummary } from '../src/service/feishu.ts';
import { resolveAlertSeverity } from '../src/service/alert-policy.ts';
import { STATUS_NAMES } from '../src/options/engine.ts';
import { hedgeText, type Hedge } from '../src/options/hedge.ts';
import {
  ackAllBody,
  ackAllConfirm,
  ackSingleBody,
  groupSummary,
  mutedCount,
  parseFallbackTriggerDraft,
  parsePolicyDraft,
  parseTelegramDraft,
  parseWebhookDraft,
  policyDraftFromConfig,
  quietPresetBody,
  switchBody,
  switchConfirm,
  type AlertSettingsView as PageView,
} from '../web/src/settings/feishu-alerts-form.ts';

const ALL = new Set(Object.keys(ALERT_GROUPS) as AlertGroup[]);
/** The ASTER pair categories before docs/pair-removal.md; notify.sqlite may still hold their switches. */
const LEGACY_PAIR_CATEGORIES = ['transfer-fault', 'transfer-audit', 'margin', 'adl-fault', 'adl-done', 'unwind-fault', 'unwind-progress'] as const;
const temp = () => mkdtempSync(join(tmpdir(), 'tp-feishu-alerts-'));
const refused = (run: () => unknown, status: number, code: string) => assert.throws(run, (error: unknown) => error instanceof ContractError && error.status === status && error.code === code);

test('类别表：编号不重复，每组都有类别，事件表只指向已登记的类别并覆盖全部会发消息的事件；ASTER 配对的组、类别与事件已下线', () => {
  const ids = ALERT_CATEGORIES.map(item => item.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const group of ALL) assert.ok(ALERT_CATEGORIES.some(item => item.group === group), group);
  for (const [type, category] of Object.entries(EVENT_CATEGORIES)) assert.ok(ids.includes(category), type);
  const source = readFileSync(new URL('../src/service/feishu.ts', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function eventMessage('), source.indexOf('export const feishuSign'));
  const cases = [...body.matchAll(/case '([a-z-]+)':/g)].map(match => match[1]!);
  assert.ok(cases.length >= 7);
  for (const type of cases) assert.ok(type in EVENT_CATEGORIES, `事件 ${type} 没有登记告警类别`);
  // docs/pair-removal.md: the pair group and its seven categories are gone, and so are the transfer and ADL events.
  assert.ok(!('aster' in ALERT_GROUPS));
  for (const legacy of LEGACY_PAIR_CATEGORIES) assert.ok(!(ids as readonly string[]).includes(legacy), legacy);
  assert.deepEqual(Object.keys(EVENT_CATEGORIES).filter(type => /^(?:transfer|adl)-/.test(type)), []);
});

test('按标题归类：进度与恢复单列，其余（含没见过的标题）都归到异常', () => {
  assert.equal(healthCategory('【行情服务不可用】行情进程：连不上，已持续约 30 秒'), 'health-outage');
  assert.equal(healthCategory('【行情服务不可用仍未恢复】行情进程：连不上'), 'health-outage');
  assert.equal(healthCategory('【永续行情断流】binance：断流'), 'health-outage');
  assert.equal(healthCategory('【行情服务不可用恢复】行情进程，异常共约 2 分钟'), 'health-recovery');
  assert.equal(healthCategory('【永续行情断流（已恢复）】binance：断流'), 'health-recovery');
  assert.equal(healthCategory('【DEX 价差服务已重启】DEX 价差进程换了新实例'), 'health-recovery');
  for (const title of ['', '开始实盘', '日汇总', '日汇总更新']) assert.equal(mevCategory(`【MEV 套利${title}】x`), 'mev-info', title);
  assert.equal(mevCategory('【MEV 套利已停止实盘】连续回滚'), 'mev-fault');
  assert.equal(STATUS_NAMES.completed, '已完成', '期权归类按这个状态名匹配');
  for (const text of ['期权开仓任务 ab12 已确认：BTC-C、BTC-P', '期权定时开仓任务 ab12 结束：已完成', '期权开仓任务 ab12 结束：已完成；BTC 永续（期权数量的 50%）：买入开多 0.1 BTCUSDT 已成交，均价 90000', '期权询价开仓已成交（做市商）：BTC-C', '期权 M50（2026-12-03）：指数 90000，MA50 88000，建议开仓卖 PUT，请到期权页面确认', '期权 AI 提案：建议开仓（跨期看涨对角，Sell 0.1 BTC-15NOV26-102000-C）— 请到期权「AI 提案」页核对并手动确认', '【期权已启动】重试后通过启动检查，开始轮询账户']) assert.equal(optionsCategory(text), 'options-progress', text);
  const hedged = (status: Hedge['status'], extra: Partial<Hedge> = {}) => `期权开仓任务 ab12 结束：已完成；${hedgeText({ symbol: 'BTCUSDT', side: 'Buy', ratioPct: 50, orderQty: '0.1', filledQty: '0.04', avgPrice: null, status, message: null, ...extra } as unknown as Hedge)}`;
  assert.equal(optionsCategory(hedged('filled', { avgPrice: '90000' })), 'options-progress');
  for (const status of ['partial', 'unfilled', 'not_sent', 'skipped', 'pending', 'sending', 'unknown'] as const) assert.equal(optionsCategory(hedged(status)), 'options-fault', status);
  assert.equal(optionsCategory(hedged('filled', { message: '数量按步长取整' })), 'options-fault', '带说明的对冲结果不算进度');
  assert.equal(optionsCategory('期权平仓任务 ab12 结束：已完成；开仓时买入的 0.1 BTC 永续不会自动平仓，请手动处理'), 'options-fault');
  assert.equal(optionsCategory('期权开仓任务 ab12 结束：已完成（x）'), 'options-fault');
  for (const text of ['期权开仓任务 ab12 结束：失败（x）', '期权开仓任务 ab12 结束：部分成交', '期权平仓任务 ab12 结束：已停止', '期权开仓任务 ab12 有订单状态未确认，已停止自动重试', '期权询价 1 选中的报价没有成交：已过期', '期权定时开仓未执行（2026-W49）：原因未知',
    '期权 M50（2026-12-03）：08:15 后一小时仍没读到均线信号', '期权 AI 异常：agy 登录凭据已过期或未登录，定时分析已自动暂停', '【期权未启动】账户检查没有通过']) assert.equal(optionsCategory(text), 'options-fault', text);
});

test('事件归类：任务的确认与正常结束按品种，转人工、失败与读不到详情归异常；旧日志里的划转与 ADL 事件不再出消息', () => {
  const row = (type: string, detail: object, jobId: string | null = 'job-1'): EventRow => ({ seq: 1, at: 0, type, json: JSON.stringify(detail), jobId });
  const leg = { venue: 'binance', symbol: 'SKHYUSDT', side: 'long' as const, orderSide: 'buy' as const, plannedBarrels: '1', filledBarrels: '1', averagePrice: '10', previewQuote: { bid: '9', ask: '10' } };
  const job = (market: JobSummary['market'], preset: JobSummary['preset']) => (): JobSummary => ({ id: 'job-1', preset, action: 'open', status: 'x', reason: null, ...(market ? { market } : {}), legs: preset === 'rebalance' ? [leg] : [leg, { ...leg, symbol: 'SKHYNIXUSDT', side: 'short', orderSide: 'sell' }] });
  const category = (type: string, detail: object, read?: () => JobSummary | null) => describeEvent(row(type, detail), read)?.category;
  assert.equal(category('job-accepted', {}, job('hynix', 'rebalance')), 'job-hynix-rebalance');
  assert.equal(category('job-finished', { status: 'completed' }, job('hynix', 'rebalance')), 'job-hynix-rebalance');
  assert.equal(category('job-finished', { status: 'stopped' }, job('hynix', 'same-exchange')), 'job-hynix');
  assert.equal(category('job-accepted', {}, job('goldoil', 'same-exchange')), 'job-goldoil');
  assert.equal(category('job-accepted', {}, job('native', 'cross-exchange')), 'job-native');
  assert.equal(category('job-accepted', {}, job('oil', 'same-exchange')), 'job-oil');
  assert.equal(category('job-accepted', {}, job(undefined, 'same-exchange')), 'job-oil', '没有品种的旧任务是原油');
  for (const status of ['failed', 'attention', 'whatever']) assert.equal(category('job-finished', { status }, job('hynix', 'rebalance')), 'job-fault', status);
  assert.equal(category('job-accepted', {}, () => null), 'job-fault', '读不到任务详情');
  assert.equal(category('job-accepted', {}, () => { throw new Error('x'); }), 'job-fault');
  for (const [type, detail] of [['adl-incident-completed', { incident: 'i', unknown: 2 }], ['adl-incident-opened', { pair: 'p', incident: 'i', symbols: ['XAUUSD1'] }], ['adl-tick-failed', { reason: 'x' }],
    ['transfer-pair-config', { pair: 'p', before: {}, after: {} }], ['transfer-sent', { pair: 'p', transfer: 't', state: 'unknown' }], ['transfer-settle-failed', { pair: 'p', transfer: 't', failures: 3, reason: 'x' }]] as const) {
    assert.equal(describeEvent(row(type, detail, null)), null, type);
  }
  assert.equal(category('four-leg-halted', { by: 'j', reason: 'r' }), 'job-fault');
});

test('原生跨所零成交的暂时性失败只算进度（P2），有成交、拒单原因不明或非 IOC 撤单仍是 P0', () => {
  const row: EventRow = { seq: 1, at: 0, type: 'job-finished', json: JSON.stringify({ status: 'failed', reason: 'Variational MUUSDT 盘口 814.35 已越过价格保护界限 814.32，未发送' }), jobId: 'job-1' };
  const leg = (filled: string) => ({ venue: 'binance', symbol: 'MUUSDT', side: 'long' as const, orderSide: 'sell' as const, plannedBarrels: '3', filledBarrels: filled, plannedQuantity: '3', filledQuantity: filled, averagePrice: null, previewQuote: { bid: '814', ask: '815' } });
  const native = (endCode: string | null, filled = '0', market: JobSummary['market'] = 'native') => (): JobSummary => ({
    id: 'job-1', preset: 'cross-exchange', action: 'close', status: 'failed', reason: null, market, endCode,
    legs: [leg(filled), { ...leg('0'), venue: 'variational', side: 'short', orderSide: 'buy' }],
  });
  for (const code of ['price_moved', 'lead_unfilled', 'native_price_rejected', 'native_quote', 'native_pre_send', 'native_budget']) {
    const message = describeEvent(row, native(code))!;
    assert.equal(message.category, 'job-native', code);
    assert.match(message.text, /^【原生跨所任务零成交结束】MUUSDT 平仓/, code);
    assert.equal(resolveAlertSeverity(message.text, message.category), 'P2', code);
  }
  for (const [code, filled, market] of [[null, '0', 'native'], ['native_non_ioc', '0', 'native'], ['native_not_created', '0', 'native'], ['price_moved', '1', 'native'], ['price_moved', '', 'native'], ['price_moved', '.', 'native'], ['price_moved', '0', 'oil']] as const) {
    const message = describeEvent(row, native(code, filled, market))!;
    assert.equal(message.category, 'job-fault', `${code} ${filled} ${market}`);
    assert.equal(resolveAlertSeverity(message.text, message.category), 'P0', `${code} ${filled} ${market}`);
  }
  for (const automatic of [true, false]) {
    const message = describeEvent(row, () => ({ ...native('lead_unfilled')(), nativeLead: { automatic } }))!;
    assert.match(message.text, automatic ? /查看规则状态/ : /不会自动重试/);
    assert.equal(resolveAlertSeverity(message.text, message.category), 'P2');
  }
  assert.doesNotMatch(describeEvent(row, native('lead_unfilled'))!.text, /再次触发|自动重试/);
  const emptyLegs = describeEvent(row, () => ({ id: 'job-1', preset: 'cross-exchange', action: 'close', status: 'failed', reason: null, market: 'native', endCode: 'price_moved', legs: [] }))!;
  assert.equal(emptyLegs.category, 'job-fault', '缺少两腿明细不得降级为 P2');
  assert.equal(resolveAlertSeverity(emptyLegs.text, emptyLegs.category), 'P0');
});

test('设置库：默认全开；关闭后立即生效并在重开后保留；同值不重写；非法请求被拒；只列出已接入模块的分组', () => {
  const dir = temp();
  try {
    const file = join(dir, 'notify.sqlite'), told: string[] = [];
    let clock = 1_000;
    const open = (groups: ReadonlySet<AlertGroup> = ALL) => openAlertSettings(file, { robot: true, groups: () => groups, onChange: text => { told.push(text); }, now: () => clock, log: () => {} });
    let settings = open();
    assert.ok(ALERT_CATEGORIES.every(item => settings.enabled(item.id)));
    assert.deepEqual(settings.view().groups.map(group => group.id), Object.keys(ALERT_GROUPS));
    const view = settings.save({ category: 'job-hynix-rebalance', enabled: false });
    assert.equal(settings.enabled('job-hynix-rebalance'), false);
    assert.deepEqual(view.groups.find(group => group.id === 'trading')!.categories.find(item => item.id === 'job-hynix-rebalance'), { id: 'job-hynix-rebalance', name: '海力士调平任务进度', detail: '海力士调平任务已确认、完成、已停止', critical: false, enabled: false, updatedAt: 1_000 });
    assert.deepEqual(told, ['【飞书告警设置】已关闭「双腿交易（原油、海力士、金油、原生跨所） · 海力士调平任务进度」的飞书通知；关闭期间这类消息只写入日志']);
    clock = 2_000;
    settings.save({ category: 'job-hynix-rebalance', enabled: false });
    assert.equal(told.length, 1, '同值不通知也不改时间');
    assert.equal(settings.view().groups.flatMap(group => group.categories).find(item => item.id === 'job-hynix-rebalance')!.updatedAt, 1_000);
    settings.save({ category: 'hynix-balance', enabled: false });
    assert.match(told[1]!, /海力士两腿失衡.*属于资金与安全相关告警/);
    refused(() => settings.save({ category: 'nope', enabled: false }), 400, 'alert_category');
    refused(() => settings.save({ category: 'job-fault', enabled: 'no' }), 400, 'alert_enabled');
    assert.throws(() => settings.save({ category: 'job-fault' }), ContractError);
    assert.throws(() => settings.save({ category: 'job-fault', enabled: false, extra: 1 }), ContractError);
    assert.throws(() => settings.save(null), ContractError);
    assert.equal(settings.enabled('job-fault'), true);
    settings.close();
    // Rows left by a newer or removed version (e.g. legacy 'ondo-risk') are kept and ignored.
    const raw = new DatabaseSync(file);
    raw.prepare('INSERT INTO alert_switches (category, enabled, updated_at) VALUES (?, 0, 1)').run('from-the-future');
    raw.prepare('INSERT INTO alert_switches (category, enabled, updated_at) VALUES (?, 0, 1)').run('ondo-risk');
    raw.close();
    settings = open(new Set<AlertGroup>(['system', 'crossex', 'mev']));
    assert.deepEqual([settings.enabled('job-hynix-rebalance'), settings.enabled('hynix-balance'), settings.enabled('job-hynix')], [false, false, true]);
    assert.deepEqual(settings.view().groups.map(group => group.id), ['system', 'crossex', 'mev']);
    refused(() => settings.save({ category: 'ondo-risk', enabled: false }), 400, 'alert_category');
    settings.save({ category: 'job-hynix-rebalance', enabled: true });
    assert.equal(settings.enabled('job-hynix-rebalance'), true);
    assert.match(told.at(-1)!, /^【飞书告警设置】已开启「.*海力士调平任务进度」的飞书通知$/);
    // The notice failing to queue does not undo the save.
    const failing = openAlertSettings(file, { robot: false, groups: () => ALL, onChange: () => { throw new Error('队列已满'); }, log: () => {} });
    assert.equal(failing.save({ category: 'read-token', enabled: false }).robot, false);
    assert.equal(failing.enabled('read-token'), false);
    failing.close(); settings.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('设置库打不开：所有类别照常发送，页面看到原因，保存答 503', () => {
  const dir = temp();
  try {
    const file = join(dir, 'notify.sqlite'), lines: string[] = [];
    mkdirSync(file);
    const settings = openAlertSettings(file, { robot: true, groups: () => ALL, log: line => { lines.push(line); } });
    assert.ok(ALERT_CATEGORIES.every(item => settings.enabled(item.id)));
    const view = settings.view();
    assert.equal(view.available, false);
    assert.match(view.error!, /飞书告警设置无法打开，所有告警照常发送/);
    assert.equal(lines.length, 1);
    refused(() => settings.save({ category: 'job-fault', enabled: false }), 503, 'settings_unavailable');
    refused(() => settings.save({ category: 'nope', enabled: false }), 400, 'alert_category');
    settings.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('通知器：关闭的类别只写日志不入队，去重键与事件游标照常推进；没有类别的消息不受开关影响', () => {
  const dir = temp();
  try {
    const off = new Set<AlertCategory>(['job-hynix-rebalance', 'service-lifecycle']);
    const lines: string[] = [], rows: EventRow[] = [];
    const leg = { venue: 'binance', symbol: 'SKHYUSDT', side: 'long' as const, orderSide: 'buy' as const, plannedBarrels: '1', filledBarrels: '1', plannedQuantity: '1', filledQuantity: '1', averagePrice: '10', previewQuote: { bid: '9', ask: '10' } };
    const notifier = createNotifier({
      file: join(dir, 'notify.sqlite'), feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook', secret: null }, alertEnabled: category => !off.has(category),
      events: after => rows.filter(row => row.seq > after), latestSeq: () => 0, log: line => { lines.push(line); },
      job: id => ({ id, preset: 'rebalance', rebalance: { method: 'reduce' }, action: 'close', status: 'x', reason: null, market: 'hynix', legs: [leg] }),
    });
    const texts = () => notifier.status().recent.map(row => row.text).reverse();
    try {
    assert.equal(notifier.notify('【服务启动】x', 'service-lifecycle'), null);
    assert.equal(notifier.pending(), 0);
    assert.deepEqual(lines, ['告警：【服务启动】x（「系统与服务 · 服务启动与停止」的飞书通知已关闭，未发送）']);
    assert.equal(typeof notifier.notify('【服务异常停止】y', 'service-fault'), 'number');
    assert.equal(typeof notifier.notify('【行情监控】没有类别'), 'number');
    assert.equal(notifier.notifyOnce('k', '【服务启动】z', 'service-lifecycle'), true, '关闭时仍记下去重键');
    off.delete('service-lifecycle');
    assert.equal(notifier.notifyOnce('k', '【服务启动】z', 'service-lifecycle'), false);
    assert.equal(typeof notifier.notify('【服务启动】再开', 'service-lifecycle'), 'number', '重新开启后立即生效');
    rows.push({ seq: 1, at: 0, type: 'job-accepted', json: '{}', jobId: 'job-aaaa' }, { seq: 2, at: 0, type: 'job-finished', json: JSON.stringify({ status: 'completed' }), jobId: 'job-aaaa' },
      { seq: 3, at: 0, type: 'job-finished', json: JSON.stringify({ status: 'failed', reason: '盘口过期' }), jobId: 'job-bbbb' });
    notifier.poll();
    assert.deepEqual(texts().map(text => text.slice(0, 11)), ['【服务异常停止】y', '【行情监控】没有类别', '【服务启动】再开', '【海力士调平任务失败】'], '调平的确认与完成不入队，失败照发');
    assert.equal(lines.filter(line => /海力士调平任务(已确认|完成).*飞书通知已关闭，未发送/.test(line)).length, 2);
    rows.push({ seq: 4, at: 0, type: 'job-accepted', json: '{}', jobId: 'job-cccc' });
    off.delete('job-hynix-rebalance');
    notifier.poll();
    assert.equal(texts().length, 5, '游标已越过关闭期间的事件，重新开启后不补发，只发新的');
    assert.match(texts().at(-1)!, /^【海力士调平任务已确认】/);
    } finally { notifier.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#234 enqueue 幂等键：同事务写 outbox+once、失败回滚不占键、开关关闭记录 once 不重试、无机器人返回 accepted=false', () => {
  const dir = temp();
  try {
    const file = join(dir, 'notify-monitor.sqlite');
    let categoryOn = true;
    const notifier = createNotifier({
      file,
      feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook', secret: null },
      alertEnabled: () => categoryOn,
      events: () => [],
      latestSeq: () => 0,
      log: () => {},
    });
    const raw = new DatabaseSync(file);
    const outboxCount = () => (raw.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n;
    const onceKeys = () => (raw.prepare('SELECT key FROM once ORDER BY key').all() as { key: string }[]).map(r => r.key);
    try {
      // 1) 首次入队写入 1 条 outbox 并记录 once；同键重试直接去重不重复写 outbox
      const first = notifier.enqueue('【跨所资金费套利机会】CAP', { category: 'funding-arb-progress', onceKeys: ['fa:k1'] });
      assert.equal(first.accepted, true);
      assert.equal(typeof first.outboxId, 'number');
      assert.equal(outboxCount(), 1);
      assert.deepEqual(onceKeys(), ['fa:k1']);

      const dup = notifier.enqueue('【跨所资金费套利机会】CAP', { category: 'funding-arb-progress', onceKey: 'fa:k1' });
      assert.equal(dup.accepted, true);
      assert.equal(dup.outboxId, null);
      assert.equal(dup.deduplicated, true);
      assert.equal(outboxCount(), 1);

      // 2) 多键合并：全部已见时去重；含未见新键时只入队一次并补齐新键
      const batch = notifier.enqueue('【合并】A+B', { category: 'funding-arb-progress', onceKeys: ['fa:b1', 'fa:b2'] });
      assert.equal(batch.accepted, true);
      assert.equal(outboxCount(), 2);
      const batchDup = notifier.enqueue('【合并】A+B', { category: 'funding-arb-progress', onceKeys: ['fa:b1', 'fa:b2'] });
      assert.equal(batchDup.deduplicated, true);
      assert.equal(outboxCount(), 2);
      assert.throws(() => notifier.enqueue('【合并】B+C', {
        category: 'funding-arb-progress', onceKeys: ['fa:b2', 'fa:b3'],
        renderPending: keys => {
          assert.deepEqual([...keys], ['fa:b3']);
          throw new Error('重组失败');
        },
      }), /重组失败/);
      assert.equal(outboxCount(), 2);
      assert.equal(onceKeys().includes('fa:b3'), false);
      const batchWithNew = notifier.enqueue('【合并】B+C', { category: 'funding-arb-progress', onceKeys: ['fa:b2', 'fa:b3'] });
      assert.equal(batchWithNew.accepted, true);
      assert.equal(typeof batchWithNew.outboxId, 'number');
      assert.equal(outboxCount(), 3);
      assert.deepEqual(onceKeys(), ['fa:b1', 'fa:b2', 'fa:b3', 'fa:k1']);

      // 3) outbox INSERT 抛错时整事务回滚，不留脏 once，故障解除后可正常入队
      raw.exec("CREATE TRIGGER fail_outbox_once BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'disk busy'); END;");
      assert.throws(() => notifier.enqueue('【跨所资金费套利机会】RETRY', { category: 'funding-arb-progress', onceKey: 'fa:retry' }));
      assert.equal(outboxCount(), 3);
      assert.equal(onceKeys().includes('fa:retry'), false, '入队失败不得污染 once');
      raw.exec('DROP TRIGGER fail_outbox_once;');
      const recovered = notifier.enqueue('【跨所资金费套利机会】RETRY', { category: 'funding-arb-progress', onceKey: 'fa:retry' });
      assert.equal(recovered.accepted, true);
      assert.equal(outboxCount(), 4);

      // 4) 分类开关关闭：accepted=true, suppressed=true，不写 outbox，写入 once 防止恢复开关后重放旧事件
      categoryOn = false;
      const muted = notifier.enqueue('【跨所资金费套利机会】MUTED', { category: 'funding-arb-progress', onceKey: 'fa:muted' });
      assert.equal(muted.accepted, true);
      assert.equal(muted.suppressed, true);
      assert.equal(muted.outboxId, null);
      assert.equal(outboxCount(), 4);
      categoryOn = true;
      const afterReenable = notifier.enqueue('【跨所资金费套利机会】MUTED', { category: 'funding-arb-progress', onceKey: 'fa:muted' });
      assert.equal(afterReenable.accepted, true);
      assert.equal(afterReenable.deduplicated, true);
      assert.equal(outboxCount(), 4, '重开开关不重放关闭期间的同一事件键');
    } finally {
      raw.close();
      notifier.close();
    }

    // 5) 无机器人时 accepted=false 且不占 once
    const noRobot = createNotifier({
      file: join(dir, 'notify-no-robot.sqlite'),
      feishu: null,
      events: () => [],
      latestSeq: () => 0,
      log: () => {},
    });
    try {
      const res = noRobot.enqueue('【跨所资金费套利机会】NONE', { onceKey: 'fa:none' });
      assert.equal(res.accepted, false);
      assert.equal(res.outboxId, null);
    } finally {
      noRobot.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('设置库：旧库里留有 ASTER 配对七类的开关行时照常打开、读取与保存，旧行原样保留不读', () => {
  const dir = temp();
  try {
    const file = join(dir, 'notify.sqlite');
    // A notify.sqlite written before the pairs were removed: every pair category switched off, beside one current switch.
    const raw = new DatabaseSync(file);
    raw.exec('CREATE TABLE alert_switches (category TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
    const insert = raw.prepare('INSERT INTO alert_switches (category, enabled, updated_at) VALUES (?, ?, ?)');
    for (const [index, legacy] of LEGACY_PAIR_CATEGORIES.entries()) insert.run(legacy, 0, 100 + index);
    insert.run('job-oil', 0, 50);
    raw.close();
    const lines: string[] = [];
    let settings = openAlertSettings(file, { robot: true, groups: () => ALL, now: () => 9_000, log: line => { lines.push(line); } });
    const view = settings.view();
    assert.deepEqual([view.available, view.error, lines], [true, null, []], '未知类别不算打开失败');
    assert.ok(!view.groups.some(group => (group.id as string) === 'aster'));
    const shown = view.groups.flatMap(group => group.categories);
    assert.deepEqual(shown.map(item => item.id), ALERT_CATEGORIES.map(item => item.id), '页面只列当前类别');
    assert.deepEqual(shown.filter(item => !item.enabled).map(item => [item.id, item.updatedAt]), [['job-oil', 50]], '当前类别的开关照常读取');
    assert.ok(ALERT_CATEGORIES.filter(item => item.id !== 'job-oil').every(item => settings.enabled(item.id)));
    for (const legacy of LEGACY_PAIR_CATEGORIES) refused(() => settings.save({ category: legacy, enabled: true }), 400, 'alert_category');
    settings.save({ category: 'job-oil', enabled: true });
    settings.save({ category: 'mev-info', enabled: false });
    assert.deepEqual([settings.enabled('job-oil'), settings.enabled('mev-info')], [true, false]);
    settings.close();
    // Reopened: the saves stay, and the legacy rows are left exactly as they were (a rollback still finds its switches).
    settings = openAlertSettings(file, { robot: true, groups: () => ALL, log: line => { lines.push(line); } });
    assert.deepEqual([settings.enabled('job-oil'), settings.enabled('mev-info'), settings.view().available], [true, false, true]);
    settings.close();
    const check = new DatabaseSync(file);
    const rows = check.prepare('SELECT category, enabled, updated_at AS at FROM alert_switches').all() as { category: string; enabled: number; at: number }[];
    check.close();
    const legacyRows = rows.filter(row => (LEGACY_PAIR_CATEGORIES as readonly string[]).includes(row.category)).map(row => `${row.category}:${row.enabled}:${row.at}`).sort();
    assert.deepEqual(legacyRows, LEGACY_PAIR_CATEGORIES.map((legacy, index) => `${legacy}:0:${100 + index}`).sort());
    assert.deepEqual(lines, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('页面逻辑：分组计数、关闭数量、资金与安全类别关闭前的确认、请求体', () => {
  const group = { id: 'trading', name: '双腿交易', categories: [
    { id: 'job-fault', name: '任务转人工与失败', detail: '转人工或失败', critical: true, enabled: true, updatedAt: null },
    { id: 'job-oil', name: '原油任务进度', detail: '已确认、完成', critical: false, enabled: false, updatedAt: 5 },
  ] };
  const view: PageView = { available: true, error: null, robot: true, groups: [group] };
  assert.equal(groupSummary(group), '已开启 1 / 2 类');
  assert.equal(groupSummary({ ...group, categories: [group.categories[0]!] }), '1 类全部开启');
  assert.deepEqual(mutedCount(view), { muted: 1, critical: 0 });
  assert.deepEqual(mutedCount({ ...view, groups: [{ ...group, categories: group.categories.map(item => ({ ...item, enabled: false })) }] }), { muted: 2, critical: 1 });
  assert.match(switchConfirm(group, group.categories[0]!, false)!, /关闭「双腿交易 · 任务转人工与失败」的飞书通知？.*资金与安全相关告警（转人工或失败）/);
  assert.equal(switchConfirm(group, group.categories[0]!, true), null, '开启不用确认');
  assert.equal(switchConfirm(group, group.categories[1]!, false), null, '进度类关闭不用确认');
  assert.deepEqual(switchBody(group.categories[1]!, true), { category: 'job-oil', enabled: true });
});

test('新补齐模块分组与归类函数：CrossEx、Cap YT、资金费套利、币种阶段研判、资金费组合、CrowdSec 均覆盖且未知标题默认归异常', () => {
  for (const id of ['crossex', 'cap-yt', 'funding-arb', 'token-regime', 'fundingbook', 'crowdsec'] as const) {
    assert.ok(id in ALERT_GROUPS, `缺少模块分组 ${id}`);
  }
  assert.equal(crossexCategory('【CrossEx 建仓任务完成】KORU'), 'crossex-progress');
  assert.equal(crossexCategory('【CrossEx 残腿待人工核对】KORU'), 'crossex-fault');
  assert.equal(crossexCategory('【CrossEx 未知新标题】x'), 'crossex-fault');

  assert.equal(capYtCategory('【Cap YT 监控 · 指标恢复】Pendle Implied APY 回落至上限下方'), 'cap-yt-progress');
  assert.equal(capYtCategory('【Cap YT 监控 · Morpho 池存款回落 (USDC)】总存款回落至 $50K'), 'cap-yt-progress');
  assert.equal(capYtCategory('【Cap YT 监控 · Pendle Implied APY 回升至下限上方】已回升'), 'cap-yt-progress');
  assert.equal(
    capYtCategory('【Cap YT 监控 · 自定义恢复】已回落', { schema: '2.0', header: { template: 'green', title: { tag: 'plain_text', content: 'Cap YT 监控 · Morpho 池存款回落 (USDC)' } }, body: { elements: [] } }),
    'cap-yt-progress',
  );
  assert.equal(capYtCategory('【Cap YT 监控 · 风险告警】5 分钟累计大额买 PT'), 'cap-yt-fault');
  assert.equal(capYtCategory('【Cap YT 监控 · 仍未恢复】异常'), 'cap-yt-fault');
  assert.equal(
    capYtCategory('【Cap YT 监控 · 仍未恢复】异常', { schema: '2.0', header: { template: 'green', title: { tag: 'plain_text', content: '仍未恢复' } }, body: { elements: [] } }),
    'cap-yt-fault',
  );

  assert.equal(fundingArbCategory('【跨所资金费套利机会】BTC 多 Binance / 空 Bybit'), 'funding-arb-progress');
  assert.equal(fundingArbCategory('【资金费套利机会汇总（本轮另发现 3 组）】x'), 'funding-arb-progress');
  assert.equal(fundingArbCategory('【自选资费提醒 · ETH】反转'), 'funding-arb-fault');

  assert.equal(tokenRegimeCategory('[BTC] 阶段切换：震荡蓄势 → 趋势拉升'), 'token-regime-progress');
  assert.equal(
    tokenRegimeCategory('震荡蓄势 → 趋势拉升（前阶段驻留 4.2h）。• 持仓增加', {
      schema: '2.0',
      header: { template: 'turquoise', title: { tag: 'plain_text', content: '[BTC] 阶段切换：震荡蓄势 → 趋势拉升' } },
      body: { elements: [] },
    }),
    'token-regime-progress',
  );
  assert.equal(tokenRegimeCategory('震荡蓄势 → 趋势拉升（前阶段驻留 4.2h）。• 持仓增加'), 'token-regime-progress');
  assert.equal(
    tokenRegimeCategory('趋势拉升 → 高位派发（前阶段驻留 6.0h）。• 净充所增加', {
      schema: '2.0',
      header: { template: 'red', title: { tag: 'plain_text', content: '[BTC] 阶段切换：趋势拉升 → 高位派发' } },
      body: { elements: [] },
    }),
    'token-regime-fault',
  );
  assert.equal(tokenRegimeCategory('[BTC] 阶段切换：趋势拉升 → 见顶派发'), 'token-regime-fault');
  assert.equal(tokenRegimeCategory('【做市商充所】[ETH] 大额充所 $2.5M'), 'token-regime-fault');
  assert.equal(tokenRegimeCategory('[SOL] 1h 按币 OI 骤降 22.0%'), 'token-regime-fault');

  assert.equal(fundingbookCategory('【资金费组合调仓】第 12 轮完成'), 'fundingbook-progress');
  assert.equal(fundingbookCategory('【资金费组合求解失败】无可行路径'), 'fundingbook-fault');

  assert.equal(crowdsecCategory('【CrowdSec 封禁恢复】采集已恢复'), 'crowdsec-info');
  assert.equal(crowdsecCategory('【CrowdSec 攻击突增】SSH 暴力破解告警'), 'crowdsec-fault');
  assert.equal(crowdsecCategory('【CrowdSec 采集仍未恢复】快照过期'), 'crowdsec-fault');
});

test('页面表单纯逻辑：策略校验、静默预设、Ack 请求体与备用通道前端防 SSRF / 脱敏校验', () => {
  const baseDraft = policyDraftFromConfig({
    quietUntil: null,
    dailyQuietEnabled: true,
    dailyQuietStart: '23:00',
    dailyQuietEnd: '07:30',
    quietAllowP0: true,
    quietReason: '夜间免打扰',
    stormWindowSec: 60,
    stormThreshold: 5,
    restartCoalesceEnabled: true,
    restartWindowSec: 45,
    restartSuppressStop: false,
  });
  const okPolicy = parsePolicyDraft(baseDraft);
  assert.equal(okPolicy.ok, true);
  assert.equal(parsePolicyDraft({ ...baseDraft, dailyQuietStart: '25:00' }).ok, false);
  assert.equal(parsePolicyDraft({ ...baseDraft, dailyQuietEnd: '' }).ok, false);
  assert.equal(parsePolicyDraft({ ...baseDraft, dailyQuietStart: '08:00', dailyQuietEnd: '08:00' }).ok, false);
  assert.equal(parsePolicyDraft({ ...baseDraft, stormWindowSec: '5' }).ok, false);
  assert.equal(parsePolicyDraft({ ...baseDraft, stormThreshold: '1' }).ok, false);
  assert.equal(parsePolicyDraft({ ...baseDraft, restartWindowSec: '500' }).ok, false);

  assert.deepEqual(quietPresetBody(30, ' 发布维护 '), { quietMinutes: 30, quietReason: '发布维护' });
  assert.deepEqual(ackSingleBody(7, ' 已核对 '), { id: 7, note: '已核对' });
  assert.deepEqual(ackAllBody(''), { all: true });
  assert.match(ackAllConfirm({ total: 3, p0: 1, p1: 2 }), /全部 3 条.*含 1 条 P0/);

  assert.equal(parseFallbackTriggerDraft({ triggerOnP0: true, triggerOnPrimaryFailure: true, failureThreshold: '3' }).ok, true);
  assert.equal(parseFallbackTriggerDraft({ triggerOnP0: true, triggerOnPrimaryFailure: true, failureThreshold: '0' }).ok, false);

  assert.equal(parseTelegramDraft({ enabled: true, botToken: '', chatId: '', configured: false }).ok, false);
  assert.equal(parseTelegramDraft({ enabled: true, botToken: 'bad', chatId: '-100123456', configured: false }).ok, false);
  assert.equal(parseTelegramDraft({ enabled: true, botToken: '12345678:ABCDEFGHIJKLMNOPQRSTUVWXYZ123', chatId: '-100123456', configured: false }).ok, true);
  assert.equal(parseTelegramDraft({ enabled: false, botToken: '', chatId: '', configured: true }).ok, true);

  const hosts = ['hooks.slack.com', 'open.feishu.cn'];
  assert.equal(parseWebhookDraft({ enabled: true, url: 'http://hooks.slack.com/services/a/b/c', secret: '', clearSecret: false, configured: false, allowedHosts: hosts }).ok, false);
  assert.equal(parseWebhookDraft({ enabled: true, url: 'https://127.0.0.1/hook', secret: '', clearSecret: false, configured: false, allowedHosts: hosts }).ok, false);
  assert.equal(parseWebhookDraft({ enabled: true, url: 'https://evil.example/hook', secret: '', clearSecret: false, configured: false, allowedHosts: hosts }).ok, false);
  assert.equal(parseWebhookDraft({ enabled: true, url: 'https://hooks.slack.com/services/T1/B1/X1', secret: 'my-secret-1234', clearSecret: false, configured: false, allowedHosts: hosts }).ok, true);
});

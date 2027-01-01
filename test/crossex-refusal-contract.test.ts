import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { POSITION_REVIEW } from '../src/crossex/batch-positions.ts';
import { OrderRejected } from '../src/crossex/client.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import type { MarketFeed, Quote } from '../src/crossex/market.ts';
import type { Account, CrossExClient, Venue } from '../src/crossex/types.ts';
import { createL205Arbiter } from '../src/service/l205-arbiter.ts';
import { refusalHint } from '../web/src/crossex/crossex-form.ts';

// 静态拒绝和模板共用同一组来源。服务、执行和采证拆分后仍要检查新文件中的命令拒绝。
const conflictFiles = [
  'src/crossex/guards.ts',
  'src/crossex/conditional-exit.ts',
  'src/crossex/service.ts',
  'src/crossex/opening-history.ts',
  'src/crossex/rebalance.ts',
  'src/crossex/execution.ts',
  'src/crossex/evidence.ts',
  'src/crossex/pepe-review.ts',
  'src/crossex/ledger.ts',
  'src/crossex/koru-hedge-veto.ts',
  'src/crossex/koru-settlement.ts',
  'src/crossex/order-identity.ts',
  'src/crossex/order-contract.ts',
  ...readdirSync(join(import.meta.dirname, '..', 'src', 'crossex'))
    .filter(name => /^(?:service|execution|evidence)-.+\.ts$/.test(name))
    .sort().map(name => 'src/crossex/' + name),
];
function extractLiterals(relPath: string, pattern: RegExp): string[] {
  const src = readFileSync(join(import.meta.dirname, '..', relPath), 'utf8');
  const out: string[] = [];
  for (const m of src.matchAll(pattern)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

test('P1-12 契约：src/crossex 全部静态 command 409/OrderRejected/ReadFailure/凭据错误均被前端 refusalHint 覆盖', () => {
  // 排除仅属于 preview/balancePreview/state/seal/parsePlan（不走 service.command 或由输入表单直接校验）的字面量。
  const nonCommandOnly = new Set([
    '连接已变化，请刷新',
    '请先停止或核对当前任务',
    '账户或任务有变更，请重新预览',
    '预览较多，请稍后重试',
    '请先等待当前操作或恢复账本',
    '残腿方向已变化，请重新预览',
    '无法生成一键平衡报价',
    '须确认封存的原请求操作及编号',
    '不可核对其他会话或操作',
    '原请求仍在处理中，暂不能封存',
    '平衡模式仅支持只减平仓（reduce）或补齐缺失腿（hedge）',
    '滑点上限须为 0 至 500 bp 的有效数值',
    '空腿仅支持 Binance 或 OKX',
    '执行模式仅支持双 FOK、普通 Maker 或 RPI',
    '须指定开仓或平仓',
    '间隔须为 1 至 86400 秒的整数',
    '总股数和每批股数须大于零且每批不超总量',
    // v0.328.0 只读历史分页接口（service.history，不走 service.command）
    '账户连接已变化，请刷新后重试',
    '尚未连接专用 Gate CrossEx 账户',
    '账户连接或服务状态已变化，请重试',
    '当前连接不支持分页查询历史记录',
    'CrossEx 历史类型无效',
    'CrossEx 场所参数无效',
    'CrossEx 分页参数无效',
    // 后台执行循环（executeBatch / executeHedgeTick / maker）写 job.message，不作为 service.command HTTP 409 返回
    '本次授权已满 24 小时或时钟异常，已停止自动补对冲。可点击「继续等价差补对冲」重新授权，或使用一键平衡',
    '首腿成交后已超过即时对冲窗口',
    '任务或待补状态已变化',
    '任务已暂停或停止，不再补对冲',
    '对冲盘口价差已变化',
    '本次确认已满 24 小时或时钟异常，已暂停。继续执行须重新确认',
    '上批尚未结清',
    '挂单前专户状态有变化，请重新核对',
    // 仅 executeBatch / executeMaker 的重连与急停检查使用，写入任务状态。
    '私有连接重建期间任务、账户或委托状态已变化',
    '当前连接无法重建私有通道',
    '重连后私有通道或账户不符',
    '重连核对期间私有推送已变化，请核对原单',
    '急停已生效，计划暂停',
    '执行模式无效',
    '首腿发送条件失效',
    '条件退出授权已到期或失效，请停止后重新预览',
    '条件退出绑定的持仓身份或数量已变化，请重新预览',
    '条件退出剩余腿身份或归属已变化，请人工核对',
    'Gate 全成或撤单异常部分成交，请核对残腿',
  ]);

  const conflictRe = /\bconflict\(\s*'([^']+)'\s*\)/g;
  const backendMessages = new Set<string>();
  for (const file of conflictFiles) {
    for (const msg of extractLiterals(file, conflictRe)) {
      if (!nonCommandOnly.has(msg)) backendMessages.add(msg);
    }
  }
  // #85 P2-1：rebalance.ts 中 parseRebalanceConfig 的 ContractError(400) 与 blockedReason/cappedReason 经 service-rebalance.ts 或 rebalance.ts 转为 HTTP 409
  for (const msg of extractLiterals('src/crossex/rebalance.ts', /new ContractError\(\s*400\s*,\s*'invalid_rebalance_config'\s*,\s*'([^']+)'\s*\)/g)) {
    backendMessages.add(msg);
  }
  for (const msg of extractLiterals('src/crossex/rebalance.ts', /\b(?:blockedReason|cappedReason)\s*[:=]\s*'([^']+)'/g)) {
    backendMessages.add(msg);
  }
  for (const msg of extractLiterals('src/crossex/rebalance.ts', /\?\?\s*'(偏离度在死区内，无需调仓|当前偏离度在死区内，无需调仓|对冲腿开仓容量已过期)'/g)) {
    backendMessages.add(msg);
  }
  // rebalance.ts:219-220 条件表达式静态阻断文案与 market.ts:487 capacityError
  for (const msg of [
    '当前组合空仓',
    '单腿持仓残缺，请先使用一键平衡处理残腿',
    '单腿持仓残缺，请核对持仓并手动平仓或补齐',
    '触及单腿杠杆降档红线，已安全封顶',
    '开仓容量不可用',
  ]) {
    backendMessages.add(msg);
  }
  for (const msg of extractLiterals('src/crossex/client.ts', /\b(?:new OrderRejected|new ReadFailure|super)\(\s*'([^']+)'/g)) {
    backendMessages.add(msg);
  }
  for (const msg of extractLiterals('src/crossex/client.ts', /message:\s*'([^']+)'/g)) {
    backendMessages.add(msg);
  }
  for (const msg of extractLiterals('src/crossex/client.ts', /\bcheck\([^;\n]+,\s*'((?:CrossEx|请先在 CrossEx|同一 CrossEx|持仓与实时杠杆)[^']+)'\s*\)/g)) {
    if (!nonCommandOnly.has(msg)) backendMessages.add(msg);
  }
  for (const msg of extractLiterals('src/crossex/credentials.ts', /\bnew Error\(\s*'([^']+)'\s*\)/g)) {
    backendMessages.add(msg);
  }
  // rpi.ts 中以具名常量声明的 conflict 错误（含 v0.326.1 STALE_OPEN_ORDER_ERROR）
  for (const msg of extractLiterals('src/crossex/rpi.ts', /\bconst\s+[A-Z0-9_]+_ERROR\s*=\s*'([^']+)'/g)) {
    backendMessages.add(msg);
  }
  // rpi.ts 中可经 verifyReconcile -> recoverMaker / readAccountAfterSettled 到达的静态 conflict
  for (const msg of [
    '挂单与计划模式或方向不符',
    '市价对冲与原挂单批次或方向不符',
    'IOC 与原挂单批次或方向不符',
    '成交回退或对冲量超出未配对数量',
    '未查到原委托，禁止重发',
    'Gate 撤单终态未确认，请立即到 CrossEx 核对余单',
    '市价对冲终态未确认，未再次对冲',
    'IOC 终态未确认，未再次对冲',
    '拒绝与委托证据冲突，请核对原号',
    '账户身份已变化',
    '账户身份不符',
    '存在本任务以外或身份不明的 KORU 挂单',
    '未确认成交后的持仓',
    '已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓',
  ]) {
    backendMessages.add(msg);
  }

  // 人工核对残腿发现换仓时，verifyReconcile 会把已落盘的停发原因作为拒绝提示返回。
  for (const venue of ['GATE', 'BINANCE', 'OKX']) {
    const message = venue + ' 持仓编号或创建时间已变化，已停止自动恢复，请人工核对后继续';
    backendMessages.add(message);
    assert.equal(refusalHint(409, 'precondition_failed', message + ' 附加文本'), undefined);
  }
  const missing: string[] = [];
  for (const msg of backendMessages) {
    if (!refusalHint(409, 'precondition_failed', msg)) missing.push(msg);
  }
  assert.deepEqual(missing, [], `后端可达 409 文案缺失前端 refusalHints 映射：\n${missing.join('\n')}`);
});

test('CrossEx 持仓身份核对拒绝只匹配后端具名 POSITION_REVIEW，提示同量换仓核对项', () => {
  const hint = refusalHint(409, 'precondition_failed', POSITION_REVIEW);
  assert.match(hint ?? '', /同量换仓.*两腿原单.*持仓编号.*创建时间.*保留待核/);
  assert.equal(refusalHint(409, 'precondition_failed', POSITION_REVIEW + ' 附加文本'), undefined);
});

test('#85 P2-1 契约：src/crossex 全部反引号模板字面量 409/rebalance 阻断与封顶样本均被 refusalHint 精确覆盖且防反射', () => {
  // 静态扫描确保未出现未登记到下方样本表的新增反引号 conflict/invalid_rebalance_config 模板
  const discoveredTemplates: string[] = [];
  for (const file of conflictFiles) {
    for (const tpl of extractLiterals(file, /\bconflict\(\s*`([^`]+)`\s*\)/g)) {
      discoveredTemplates.push(`${file}: ${tpl}`);
    }
    for (const tpl of extractLiterals(file, /new ContractError\(\s*400\s*,\s*'invalid_rebalance_config'\s*,\s*`([^`]+)`\s*\)/g)) {
      discoveredTemplates.push(`${file}: ${tpl}`);
    }
  }
  const expectedTemplateKeys = [
    'src/crossex/guards.ts: 实际持仓（${sym}）与本模块成交不符，禁止操作外部仓位',
    'src/crossex/guards.ts: 缺少 ${coin} 折 USD 实时估值，暂不支持开仓',
    'src/crossex/service-leverage.ts: 目标杠杆 ${target}× 超过当前档位上限 ${maxLev.toFixed()}×',
    'src/crossex/service-leverage.ts: 可用保证金不足以降低杠杆：需补约 ${addIM.toFixed(2)}，当前 ${new D(account.available).toFixed(2)}',
    'src/crossex/rebalance.ts: 调仓参数 ${key} 超出合法范围（${min}–${max}）',
  ];
  assert.deepEqual([...discoveredTemplates].sort(), [...expectedTemplateKeys].sort(), '后端新增或修改了反引号 409 模板，请同步更新前端正则与下方样本');

  const concreteSamples = [
    // guards.ts:86, 137
    '实际持仓（BINANCE_FUTURE_KORU_USDT）与本模块成交不符，禁止操作外部仓位',
    '缺少 USDC 折 USD 实时估值，暂不支持异标的开仓',
    '缺少 USDC 折 USD 实时估值，暂不支持开仓',
    // service-leverage.ts
    '目标杠杆 25× 超过当前档位上限 20×',
    '可用保证金不足以降低杠杆：需补约 1234.56，当前 800.00',
    '可用保证金不足以降低杠杆：需补约 500.00，当前 -12.34',
    // rebalance.ts:99, 233, 285, 292, 319, 354, 361, 374, 407, 851
    '偏离度在死区内，无需调仓',
    '当前偏离度在死区内，无需调仓',
    '调仓参数 intervalMin 超出合法范围（5–1440）',
    '调仓参数 minDriftPct 超出合法范围（0.5–50）',
    '缺少 USDC 折 USD 实时估值，已暂停调仓计算',
    '缺少 计价币 折 USD 实时估值，已暂停调仓计算',
    '缺少 USDC 折 USD 实时估值',
    '缺少 USDC 估值',
    '缺少 计价币 估值',
    '自动补齐无法核实保证金档位',
    '原生跨所 ADL 未结清，双腿合约占用（L205 隔离）',
    '原生跨所人工接管后原委托或持仓仍待核实（L205 隔离）',
    'CrossEx GATE_FUTURE_PEPE_USDT 存在跨策略 L205 冲突',
    '建议减仓量 0.05 低于最小下单量 0.1',
    '对冲腿盘口在滑点保护价 50.12 内深度不足（可成交 12.5 / 需 30）',
    '锚腿盘口在滑点保护价 99.5 内深度不足（可成交 5 / 需 10）',
    '加满将进入第 2 档（上限 10×，当前 20×），已按安全缓冲封顶',
    '加满将进入第 2 档（上限 10×，当前 20×），已按安全缓冲封顶，且锚腿可减量不足起订量',
    '受账户可用保证金限制，已自动封顶，已按策略改为减锚腿对齐',
    '触及风险红线，且锚腿可减量不足起订量',
    '触及风险红线，已按策略改为减锚腿对齐',
    '封顶后可加量 0.05 低于最小下单量 0.2',
    // parsePairConfig -> service-rebalance.ts
    '主腿 合约代码与交易所不匹配',
    '对冲腿 方向须为做多或做空',
    '配比倍数须在 0 到 100 之间',
  ];
  for (const sample of concreteSamples) {
    assert.ok(refusalHint(409, 'precondition_failed', sample), `模板样本未命中 refusalHint：${sample}`);
  }

  // 反反射负例：篡改前后缀或未知模板键不得命中
  for (const tampered of [
    '目标杠杆 25× 超过当前档位上限 20× secret-leak',
    '实际持仓（BAD SYMBOL!）与本模块成交不符，禁止操作外部仓位',
    '调仓参数 unknownKey 超出合法范围（1–10）',
    'arbitrary proxy text，且锚腿可减量不足起订量',
    'arbitrary proxy text，已按策略改为减锚腿对齐',
  ]) {
    assert.equal(refusalHint(409, 'precondition_failed', tampered), undefined, `伪造/反射输入不得命中：${tampered}`);
  }
});

function quoteOf(venue: Venue, now: number, patch: Partial<Quote> = {}): Quote {
  const gate = venue === 'GATE';
  const bid = gate ? '9.99' : '10.01';
  const ask = gate ? '10' : '10.02';
  return {
    venue, at: now, bid, ask, mark: '10', markAt: now, funding: '0', nextFunding: now + 600_000,
    bids: [[bid, '1000']], asks: [[ask, '1000']], ruleAt: now, capacity: null, capacityAt: now,
    error: null, capacityError: null,
    rule: {
      min: '0.1', step: '0.1', minNotional: '5', tick: '0.001', maxLimit: '100000', maxMarket: '40000',
      defaultLeverage: '5', tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: '25' }],
    },
    ...patch,
  };
}

test('P1-12 端到端：真实 service.command 抛出 guards.ts:48、动态杠杆拒单与 L205 配额/冲突 409 均可命中 refusalHint', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crossex-refusal-'));
  let clock = 1_800_000_000_000;
  const leverage = { GATE: '25', BINANCE: '20', OKX: '12' };
  let rejectLeverage = false;
  let l205Mode: 'ok' | 'quota' | 'conflict' = 'ok';
  const arbiter = createL205Arbiter({ dbPath: ':memory:', now: () => clock });
  arbiter.setQuota({ module: 'crossex', maxNotionalUsd: 100 });

  const market: MarketFeed = {
    async read(short) { return { gate: quoteOf('GATE', clock), short: quoteOf(short, clock) }; },
    async readQuote(venue) { return quoteOf(venue, clock); },
  };
  const service = openCrossEx({
    dir,
    now: () => clock,
    assertWriter() {},
    market,
    holdLocks: async () => ({ release() {} }),
    checkL205(input) {
      if (l205Mode === 'conflict') {
        throw new ContractError(409, 'l205_conflict', `CrossEx ${input.symbol} 存在跨策略 L205 冲突`);
      }
      if (l205Mode === 'quota' && input.notionalUsd) {
        const q = arbiter.checkQuotaAvailable({
          module: 'crossex', venue: 'gate', accountKey: 'gate:mainnet:61719534', notionalUsd: input.notionalUsd,
        });
        if (!q.ok) throw new ContractError(409, q.code, q.reason);
      }
    },
    clientFactory: (): CrossExClient => ({
      async account(): Promise<Account> {
        return {
          at: clock, uid: '61719534', equity: '100000', initialMargin: '0', available: '100000',
          positions: { GATE: '0', BINANCE: '0', OKX: '0' },
          leverage: { ...leverage }, openBlocked: null, openOrders: [], risks: {},
        };
      },
      async history() { return { orders: [], trades: [] }; },
      async setLeverage() {
        if (rejectLeverage) throw new OrderRejected('CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金');
      },
      async place() { throw new Error('unused'); },
      async lookup() { return null; },
      async proveMissing() {},
    }),
  });
  t.after(() => {
    service.close();
    arbiter.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const subject = 'session-1';
  const st0 = await service.state('BINANCE', subject, { history: false });
  await service.command('setup', {
    requestId: crypto.randomUUID(), confirm: true, bindingVersion: st0.bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, subject);

  async function expectMapped409(promise: Promise<unknown>, label: string) {
    let caught: unknown;
    try { await promise; } catch (error) { caught = error; }
    assert.ok(caught instanceof ContractError, `${label}: expected ContractError`);
    assert.equal(caught.status, 409, `${label}: status`);
    assert.equal(caught.code, 'precondition_failed', `${label}: code`);
    const hint = refusalHint(caught.status, caught.code, caught.message);
    assert.ok(hint, `${label}: refusalHint missed real backend 409 "${caught.message}"`);
    return { message: caught.message, hint };
  }

  // 1) 动态杠杆拒单（service-leverage.ts）
  rejectLeverage = true;
  const st1 = await service.state('BINANCE', subject, { history: false });
  const levRes = await expectMapped409(service.command('leverage', {
    requestId: crypto.randomUUID(), confirm: true, venue: 'GATE', leverage: '10',
    uid: '61719534', expectedLeverage: '25', expectedPosition: '0', revision: st1.revision,
  }, subject), 'dynamic leverage rejection');
  assert.match(levRes.hint, /Gate 杠杆未调整/);
  rejectLeverage = false;

  // 2) L205 配额不足（l205-arbiter -> guardL205Open -> 409）
  const preview = await service.preview({
    action: 'open', short: 'BINANCE', qty: '50', slice: '50', intervalSec: 60,
    slippageBps: '10', spreadBps: '-100', capital: '100000',
    gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
  }, subject);
  l205Mode = 'quota';
  const quotaRes = await expectMapped409(service.command('start', {
    requestId: crypto.randomUUID(), confirm: true, previewId: preview.previewId,
  }, subject), 'L205 quota exceeded');
  assert.match(quotaRes.hint, /跨策略 L205 名义配额不足/);

  // 3) L205 冲突（l205-wiring -> guardL205Open -> 409）
  l205Mode = 'conflict';
  const conflictRes = await expectMapped409(service.command('start', {
    requestId: crypto.randomUUID(), confirm: true, previewId: preview.previewId,
  }, subject), 'L205 conflict');
  assert.match(conflictRes.hint, /L205 冲突/);

  // 4) guards.ts:48 实际杠杆已变化（start -> pause -> 改实盘杠杆 -> resume 撞 guards.ts:48）
  l205Mode = 'ok';
  const started = await service.command('start', {
    requestId: crypto.randomUUID(), confirm: true, previewId: preview.previewId,
  }, subject);
  await service.command('control', {
    requestId: crypto.randomUUID(), confirm: true, jobId: started.jobId, action: 'pause',
  }, subject);
  const pausedState = await service.state('BINANCE', subject, { history: false });
  leverage.GATE = '10';
  const guard48Res = await expectMapped409(service.command('control', {
    requestId: crypto.randomUUID(), confirm: true, jobId: started.jobId, action: 'resume',
    uid: '61719534', remaining: '50', revision: pausedState.revision,
  }, subject), 'guards.ts:48 leverage drift');
  assert.equal(guard48Res.message, '实际杠杆已变化，请重新预览');
  assert.equal(guard48Res.hint, '实际杠杆已变化，请重新预览。');
});

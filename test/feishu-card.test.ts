import assert from 'node:assert/strict';
import test from 'node:test';
import { redactDiagnostic } from '../src/redact-diagnostic.ts';
import {
  MAX_ALERT_CARD_BYTES,
  buildDirectAlertPayload,
  buildFeishuCard,
  buildTextAlertPayload,
  buildTextAlertsCard,
  cardText,
  classifyAlertTone,
  isValidFeishuCard,
  parseAlertText,
  redactCardValue,
  truncateUtf8,
  utf8ByteLength,
} from '../src/service/feishu-card.ts';
import { sendFeishu } from '../src/service/feishu.ts';
import { marketAlertHooks } from '../src/service/main.ts';

const NOW = Date.UTC(2026, 11, 8, 2, 17, 19) - 8 * 3_600_000; // 2026-12-08 02:17:19 UTC+8

function cardTexts(card: Record<string, unknown>): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (rec.tag === 'plain_text' && typeof rec.content === 'string') out.push(rec.content);
      Object.values(rec).forEach(walk);
    }
  };
  walk(card);
  return out;
}

test('色调分类：准确区分严重红、告警橙、机会青、恢复绿、普通/测试蓝及否定恢复语句', () => {
  assert.equal(classifyAlertTone('划转结果未知', '配对 p1'), 'critical');
  assert.equal(classifyAlertTone('ADL', '配对 p1 检测到两侧不一致'), 'critical');
  assert.equal(classifyAlertTone('ADL 受阻', '配对 p1'), 'critical');
  assert.equal(classifyAlertTone('服务异常停止', '写入租约已失去'), 'critical');
  assert.equal(classifyAlertTone('海力士两腿失衡·尽快处理', '差额超限'), 'critical');
  assert.equal(classifyAlertTone('Apyx 一键急停全撤', '已撤销'), 'critical');

  assert.equal(classifyAlertTone('保证金平衡异常', '配对 p1'), 'warning');
  assert.equal(classifyAlertTone('划转被拒', '配对 p1'), 'warning');
  assert.equal(classifyAlertTone('划转循环出错', '超时'), 'warning');
  assert.equal(classifyAlertTone('海力士两腿失衡·建议调平', '偏差'), 'warning');
  assert.equal(classifyAlertTone('原油阈值告警', '档位 1'), 'warning');
  assert.equal(classifyAlertTone('行情服务不可用仍未恢复', '连不上'), 'critical');
  assert.equal(classifyAlertTone('Apyx 脱锚执行自动恢复已阻止', '原因'), 'critical');

  assert.equal(classifyAlertTone('保证金平衡恢复', '配对 p1'), 'recovery');
  assert.equal(classifyAlertTone('行情服务不可用恢复', '正常'), 'recovery');
  assert.equal(classifyAlertTone('永续行情断流（已恢复）', 'binance'), 'recovery');
  assert.equal(classifyAlertTone('DEX 价差服务已重启', '新实例'), 'recovery');
  assert.equal(classifyAlertTone('双边拆单平仓完成', '配对 p'), 'recovery');
  assert.equal(classifyAlertTone('ADL 已平衡', '两侧已一致'), 'recovery');
  assert.equal(classifyAlertTone('ADL 已平衡', '有 2 笔减仓单结果未知，进入观察期'), 'critical');

  assert.equal(classifyAlertTone('链上折价套利 · ARB · Arbitrum One', '路线'), 'opportunity');
  assert.equal(classifyAlertTone('合约机会告警 · BTC 跨所', '做多'), 'opportunity');

  assert.equal(classifyAlertTone('服务启动', 'ASTER 保证金平衡与 ADL：配置 2 个配对'), 'info');
  assert.equal(classifyAlertTone('飞书告警设置', '已关闭通知'), 'info');
  assert.equal(classifyAlertTone('期权 IV 监控', 'BTC 进入低波布局窗口：DVOL 38.0%'), 'info');
  assert.equal(classifyAlertTone('期权 IV 监控', 'BTC 处于高波分位：DVOL 80.0%'), 'warning');
  assert.equal(classifyAlertTone('期权 IV 监控 · 测试', '连接正常'), 'test');
  assert.equal(classifyAlertTone('行情监控 · 连接测试', '飞书连接测试'), 'test');

  // P1 回归：真实实盘停机/恢复拦截/熔断/ADL 漂移/测速异常绝不可误判为绿卡或蓝卡
  assert.equal(classifyAlertTone('CEX 接针重启恢复已拦截', '已停机等待人工核实'), 'critical');
  assert.equal(classifyAlertTone('CEX 接针冷却恢复拦截', '暂不恢复'), 'critical');
  assert.equal(classifyAlertTone('Aster 接针重启恢复已拦截', '已停机等待人工核实'), 'critical');
  assert.equal(classifyAlertTone('Aster 接针冷却恢复拦截', '暂不恢复'), 'critical');
  assert.equal(classifyAlertTone('Apyx 脱锚执行熔断停机', '达到阈值'), 'critical');
  assert.equal(classifyAlertTone('Apyx 循环贷熔断停机（安全级）', '已停机'), 'critical');
  assert.equal(classifyAlertTone('Apyx 急跌熔断撤单', '撤单完成'), 'critical');
  assert.equal(classifyAlertTone('Apyx ADL 漂移待核对', '存在敞口差异'), 'critical');
  assert.equal(classifyAlertTone('Apyx 循环贷 Binance ADL 漂移', '敞口变化'), 'critical');
  assert.equal(classifyAlertTone('CEX 接针触发日亏熔断', '停止开仓'), 'critical');
  assert.equal(classifyAlertTone('CEX 接针裸露敞口熔断', '平仓保护'), 'critical');
  assert.equal(classifyAlertTone('Aster 接针触发日亏熔断', '停止开仓'), 'critical');
  assert.equal(classifyAlertTone('Aster 接针裸露敞口熔断', '平仓保护'), 'critical');
  assert.equal(classifyAlertTone('Aster 接针凭据失效停机', '签名错误'), 'critical');
  assert.equal(classifyAlertTone('Aster 接针冷启动停机', '请立即人工核对'), 'critical');
  assert.equal(classifyAlertTone('DEX 价差实盘已停止', '风控触发'), 'critical');
  assert.equal(classifyAlertTone('DEX 下单测速意外成交', '请核对仓位'), 'critical');
  assert.equal(classifyAlertTone('DEX 测速单待核对', '状态未确认'), 'warning');
  assert.equal(classifyAlertTone('Apyx 脱锚执行已启动', '模式：实盘，档位 -4%/$1000'), 'info');
  // 否定恢复词不得压制正文严重级（如未恢复 + 结果未知）
  assert.equal(classifyAlertTone('保证金平衡异常', '有划转结果未知，未恢复每 120 秒重复提醒'), 'critical');
});

test('纯文本解析：剥离末尾独立时间戳且保留句中诊断时间，结构化渲染行情/链上/永续/期权消息', () => {
  // 1) 末尾独立时间戳剥离
  const iv = parseAlertText('【期权 IV 监控】BTC 处于高波分位：DVOL 80.0%（2026-12-08 02:17 UTC）');
  assert.equal(iv.title, '期权 IV 监控');
  assert.equal(iv.body, 'BTC 处于高波分位：DVOL 80.0%');
  assert.equal(iv.extractedStamp, '2026-12-08 02:17 UTC');

  // 2) 句中嵌套诊断时间戳绝不误删（保障租约失效诊断完整）
  const lease = parseAlertText('【服务异常停止】写入租约已失去（上次成功续租 2026-12-08 02:10:00 北京时间，本实例租约到期 2026-12-08 02:11:00 北京时间）');
  assert.match(lease.body, /上次成功续租 2026-12-08 02:10:00 北京时间.*本实例租约到期 2026-12-08 02:11:00 北京时间/);

  // 3) 原油多档阈值拆行 + 报价置底
  const oilCard = buildTextAlertsCard([{
    text: '【原油阈值告警】档1：价差 2.5000 ≥ 2 USDT/桶；档2：布伦特 80.0000 ≥ 78 USDT/桶\n布伦特 80.0000 · WTI 77.5000 · 价差 2.5000 USDT/桶',
    createdAt: NOW,
  }], NOW);
  assert.equal((oilCard.header as { template: string }).template, 'orange');
  const oilTexts = cardTexts(oilCard);
  assert.ok(oilTexts.includes('• 档1：价差 2.5000 ≥ 2 USDT/桶'));
  assert.ok(oilTexts.includes('• 档2：布伦特 80.0000 ≥ 78 USDT/桶'));

  // 4) 链上折价套利 -> turquoise 标题带币种与链
  const chainCard = buildTextAlertsCard([{
    text: '【链上折价套利】ARB · Arbitrum One\n路线：链上买入 → Gate 现货充值卖出\n合约地址：0xabc\n预算 5000 USDT，扣费后价差 120 bp\n预估净收益 60 USDT\n报价有效至 2026-12-08T02:20:00.000Z',
    createdAt: NOW,
  }], NOW);
  assert.equal((chainCard.header as { template: string }).template, 'turquoise');
  assert.equal((chainCard.header as { title: { content: string } }).title.content, '链上折价套利 · ARB · Arbitrum One');

  // 5) 永续合约机会 -> turquoise 且剥离尾部 ISO 时间行
  const oppPayload = buildTextAlertPayload(
    '合约机会告警 · BTC 跨所\nBTC：做多 binance / 做空 okx\n扣 taker 与滑点预算后价差 0.3500%（阈值 0.2%）\n持续 10 秒；近 60 秒达标 90.0%\n仅为入场筛选，未计退出价差、持有期资金费及实际成交差异。\n时间：2026-12-08T02:17:19.000Z',
    NOW,
    { redact: redactDiagnostic },
  );
  assert.equal(oppPayload.msg_type, 'interactive');
  assert.equal((oppPayload.card.header as { template: string }).template, 'turquoise');
  assert.equal((oppPayload.card.header as { title: { content: string } }).title.content, '合约机会告警 · BTC 跨所');
  assert.ok(!cardTexts(oppPayload.card).some(t => t.startsWith('时间：')));
  // P2 回归：免责声明含「价差」二字仍须渲染为灰色 notation，真实价差行渲染为蓝色 normal
  const oppElements = (oppPayload.card.body as { elements: { text: { content: string; text_size: string; text_color: string } }[] }).elements;
  const spreadEl = oppElements.find(e => e.text.content.startsWith('扣 taker'));
  const disclaimerEl = oppElements.find(e => e.text.content.startsWith('仅为入场筛选'));
  assert.equal(spreadEl?.text.text_size, 'normal');
  assert.equal(spreadEl?.text.text_color, 'blue');
  assert.equal(disclaimerEl?.text.text_size, 'notation');
  assert.equal(disclaimerEl?.text.text_color, 'grey');
});

test('多条合批卡片取最高严重色并以 hr 分隔；单条超 16 KB 安全截断且无 U+FFFD；递归脱敏与校验', () => {
  const batchCard = buildTextAlertsCard([
    { text: '【服务启动】配对 1 个', createdAt: NOW - 1_000 },
    { text: '【划转结果未知】配对 p1 划转 abcd', createdAt: NOW },
  ], NOW);
  assert.equal(batchCard.schema, '2.0');
  assert.equal((batchCard.header as { template: string }).template, 'red');
  assert.equal((batchCard.header as { title: { content: string } }).title.content, '平台告警汇总（2 条）');
  const elements = (batchCard.body as { elements: { tag: string }[] }).elements;
  assert.ok(elements.some(e => e.tag === 'hr'));

  // 单条超限安全截断
  const huge = `【超长告警】${'警'.repeat(7_000)}`;
  const clamped = buildTextAlertsCard([{ text: huge, createdAt: NOW }], NOW, { clampSingle: true });
  const serialized = JSON.stringify(clamped);
  assert.ok(utf8ByteLength(serialized) <= MAX_ALERT_CARD_BYTES);
  assert.equal(serialized.includes('\uFFFD'), false);
  assert.equal(isValidFeishuCard(clamped), true);

  // truncateUtf8 多字节边界不截断半个字符
  assert.equal(truncateUtf8('警警警', 7), '警警');
  assert.equal(truncateUtf8('警警警', 7).includes('\uFFFD'), false);

  // redactCardValue 深度脱敏 URL 与令牌且不破坏卡片结构
  const rawCard = buildFeishuCard({
    template: 'orange',
    title: '诊断 https://secret.example/x',
    subtitle: '12-08 02:17:19 UTC+8',
    summary: 'vr-token=abc123',
    elements: [cardText('连接 https://rpc.internal/key 失败 vr-token=abc123')],
  });
  const redacted = redactCardValue(rawCard, redactDiagnostic);
  assert.equal(isValidFeishuCard(redacted), true);
  const flat = JSON.stringify(redacted);
  assert.ok(!flat.includes('secret.example') && !flat.includes('rpc.internal') && !flat.includes('abc123'));
  assert.ok(flat.includes('[URL]') && flat.includes('vr-token=[隐藏]'));

  // 非法卡片被 isValidFeishuCard 拦截
  assert.equal(isValidFeishuCard(null), false);
  assert.equal(isValidFeishuCard({ schema: '1.0' }), false);
  assert.equal(isValidFeishuCard({ schema: '2.0', header: { title: { tag: 'plain_text', content: 'x' } }, body: { elements: [] } }), false);

  // P3 回归：空白括号标题回落平台通知、高转义密度单条截断严守 maxBytes、emoji 代理对不损坏
  const blankTitle = parseAlertText('【   】有内容');
  assert.equal(blankTitle.title, '平台通知');
  const escapedHuge = buildTextAlertsCard([{ text: `【高转义】${'"\\'.repeat(4_000)}`, createdAt: NOW }], NOW, { maxBytes: 1_024, clampSingle: true });
  assert.ok(utf8ByteLength(JSON.stringify(escapedHuge)) <= 1_024);
  const emojiCard = buildFeishuCard({ template: 'blue', title: '测试', subtitle: '12-08', summary: '🚨'.repeat(100), elements: [cardText('ok')] });
  assert.equal(JSON.stringify(emojiCard).includes('\uFFFD'), false);
});

test('直发卡片与 marketAlertHooks 接线：脱敏、畸形/超限回落与 opportunityReceipt 语义', async () => {
  // 1) buildDirectAlertPayload：有效卡片脱敏后直发；无效/超限卡片回落通用文本卡片
  const valid = buildFeishuCard({
    template: 'blue',
    title: 'Apyx 测试',
    subtitle: '12-08 02:17:19 UTC+8',
    summary: 'ok',
    elements: [cardText('节点 https://private.rpc.local/secret 正常')],
  });
  const directValid = buildDirectAlertPayload('回落文本', valid, NOW, { redact: redactDiagnostic });
  assert.equal(directValid.msg_type, 'interactive');
  assert.equal((directValid.card.header as { title: { content: string } }).title.content, 'Apyx 测试');
  assert.ok(!JSON.stringify(directValid.card).includes('private.rpc.local'));
  assert.ok(JSON.stringify(directValid.card).includes('[URL]'));

  const directInvalid = buildDirectAlertPayload('【回落告警】vr-token=secret123', { schema: '1.0' }, NOW, { redact: redactDiagnostic });
  assert.equal(directInvalid.msg_type, 'interactive');
  assert.equal((directInvalid.card.header as { title: { content: string } }).title.content, '回落告警');
  assert.ok(!JSON.stringify(directInvalid.card).includes('secret123'));

  const oversizedCard = buildFeishuCard({ template: 'blue', title: '大卡', summary: 'x', elements: [cardText('x'.repeat(20_000))] });
  const directOversized = buildDirectAlertPayload('【超限回落】摘要', oversizedCard, NOW, { redact: redactDiagnostic });
  assert.equal((directOversized.card.header as { title: { content: string } }).title.content, '超限回落');
  assert.equal(isValidFeishuCard(directOversized.card), true);

  // 2) marketAlertHooks.send 配合 buildTextAlertPayload 与 opportunityReceipt: true（禁止重定向 + 业务码校验）
  const calls: { body: Record<string, unknown>; redirect?: RequestInit['redirect'] }[] = [];
  const hooks = marketAlertHooks({
    secrets: { feishu: null, feishuMonitor: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/m', secret: null } },
    notifier: { notify: () => null, notifyRepeating: () => {}, delivery: () => new Map() },
    monitorOutbox: { notify: () => 1, notifyRepeating: () => {}, delivery: () => new Map() },
    monitorOutboxError: null,
    send: (secret, text, opportunityReceipt) => sendFeishu(
      secret,
      buildTextAlertPayload(text, NOW, { redact: redactDiagnostic }),
      {
        opportunityReceipt,
        fetchImpl: async (_url, init) => {
          calls.push({ body: JSON.parse(String(init.body)) as Record<string, unknown>, redirect: init.redirect });
          return Response.json({ code: 0 });
        },
      },
    ),
  });
  let beforeCalled = false;
  await hooks.sendOpportunity!('合约机会告警 · ETH\nETH：做多 binance / 做空 okx\n扣 taker 与滑点预算后价差 0.4000%（阈值 0.2%）\n仅为入场筛选，未计退出价差。\n时间：2026-12-08T02:17:19.000Z', () => { beforeCalled = true; });
  assert.equal(beforeCalled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.redirect, 'error');
  assert.equal(calls[0]!.body.msg_type, 'interactive');
  assert.equal((calls[0]!.body.card as { header: { template: string } }).header.template, 'turquoise');
});

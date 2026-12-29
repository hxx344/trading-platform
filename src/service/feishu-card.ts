// 飞书 Card JSON 2.0 统一构建模块（零 node:* 依赖，可供服务端与前端共享的模块安全引用）。
// - 严格复用 src/service/summary.ts 已在线上验证过的 Card 2.0 原语（div/plain_text、column_set、hr）；
// - 不使用 markdown 元素，避免金融数字、交易哈希与特殊符号触发转义错乱或飞书拒收；
// - 提供自定义 KPI 卡片构建原语，以及将任意既有纯文本告警自动转为结构化配色卡片的通用渲染器。

export type FeishuCardTemplate = 'red' | 'orange' | 'green' | 'turquoise' | 'blue' | 'grey';
export type FeishuTextSize = 'heading-1' | 'heading-2' | 'heading' | 'normal' | 'notation';
export type FeishuTextColor = 'default' | 'grey' | 'red' | 'orange' | 'green' | 'blue';
export type FeishuColumnBackground = 'default' | 'grey' | 'blue-50' | 'red-50' | 'green-50' | 'yellow-50';
export type FeishuCardTone = 'critical' | 'warning' | 'opportunity' | 'recovery' | 'info' | 'test';
export type AlertSeverity = 'P0' | 'P1' | 'P2';
export type FeishuCard = Record<string, unknown>;

export const ALERT_SEVERITY_LABELS: Readonly<Record<AlertSeverity, string>> = {
  P0: 'P0 紧急',
  P1: 'P1 告警',
  P2: 'P2 常规',
};

/** 飞书单条互动卡片上限 20 KB；预留签名、封装与转义余量，与 outbox 的 16 KB 分批口径一致。 */
export const MAX_ALERT_CARD_BYTES = 16 * 1024;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

export const TONE_TEMPLATE: Readonly<Record<FeishuCardTone, FeishuCardTemplate>> = {
  critical: 'red',
  warning: 'orange',
  opportunity: 'turquoise',
  recovery: 'green',
  info: 'blue',
  test: 'blue',
};

export const TONE_TEXT_COLOR: Readonly<Record<FeishuCardTone, FeishuTextColor>> = {
  critical: 'red',
  warning: 'orange',
  opportunity: 'blue',
  recovery: 'green',
  info: 'blue',
  test: 'blue',
};

const TONE_PRIORITY: Readonly<Record<FeishuCardTone, number>> = {
  critical: 5,
  warning: 4,
  opportunity: 3,
  recovery: 2,
  info: 1,
  test: 0,
};

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/** 按 UTF-8 字节上限安全截断，避免拆断多字节字符产生 U+FFFD。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  const bytes = UTF8_ENCODER.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return UTF8_DECODER.decode(bytes.subarray(0, end));
}

const two = (value: number): string => String(value).padStart(2, '0');

/** 北京时间短时间戳（MM-DD HH:mm:ss UTC+8），与定时运行摘要卡片一致。 */
export function formatFeishuStamp(at: number): string {
  const safeAt = Number.isFinite(at) ? at : Date.now();
  const t = new Date(safeAt + 8 * 3_600_000);
  return `${two(t.getUTCMonth() + 1)}-${two(t.getUTCDate())} ${two(t.getUTCHours())}:${two(t.getUTCMinutes())}:${two(t.getUTCSeconds())} UTC+8`;
}

export function cardText(
  content: string,
  size: FeishuTextSize = 'normal',
  color: FeishuTextColor = 'default',
): Record<string, unknown> {
  return {
    tag: 'div',
    text: {
      tag: 'plain_text',
      content,
      text_size: size,
      text_color: color,
    },
  };
}

export interface CardMetricOptions {
  size?: FeishuTextSize;
  color?: FeishuTextColor;
  sub?: string | null;
  subColor?: FeishuTextColor;
}

export function cardMetric(
  title: string,
  value: string,
  options: CardMetricOptions = {},
): Record<string, unknown>[] {
  const elements: Record<string, unknown>[] = [
    cardText(title, 'notation', 'grey'),
    cardText(value, options.size ?? 'heading-2', options.color ?? 'default'),
  ];
  if (options.sub) {
    elements.push(cardText(options.sub, 'notation', options.subColor ?? 'grey'));
  }
  return elements;
}

export interface CardColumnsOptions {
  background?: FeishuColumnBackground;
  padding?: string;
  flexMode?: 'bisect' | 'trisect' | 'none';
}

export function cardColumns(
  parts: readonly unknown[][],
  options: CardColumnsOptions = {},
): Record<string, unknown> {
  const background = options.background ?? 'default';
  const padding = options.padding ?? '0px';
  const flexMode = options.flexMode ?? (parts.length === 2 ? 'bisect' : parts.length === 3 ? 'trisect' : 'none');
  return {
    tag: 'column_set',
    flex_mode: flexMode,
    horizontal_spacing: '12px',
    background_style: background,
    columns: parts.map(elements => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      background_style: background,
      vertical_align: 'top',
      vertical_spacing: '4px',
      padding,
      elements,
    })),
  };
}

export function cardDivider(): Record<string, unknown> {
  return { tag: 'hr' };
}

export function buildFeishuCard(params: {
  template: FeishuCardTemplate;
  title: string;
  subtitle?: string | null;
  summary: string;
  elements: unknown[];
}): FeishuCard {
  const title = params.title.trim() || '平台通知';
  const summary = truncateUtf8(params.summary.replace(/\s+/g, ' ').trim(), 240) || title;
  const elements = params.elements.length > 0 ? params.elements : [cardText(title)];
  return {
    schema: '2.0',
    config: { summary: { content: summary } },
    header: {
      template: params.template,
      title: { tag: 'plain_text', content: title },
      ...(params.subtitle ? { subtitle: { tag: 'plain_text', content: params.subtitle } } : {}),
    },
    body: {
      direction: 'vertical',
      padding: '16px',
      vertical_spacing: '10px',
      elements,
    },
  };
}

/** 深度脱敏卡片内的全部字符串叶子（不破坏 JSON 转义与卡片结构）。 */
export function redactCardValue<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map(item => redactCardValue(item, redact)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactCardValue(v, redact);
    }
    return out as T;
  }
  return value;
}

/** 校验待发送的飞书 Card 2.0 结构与字节上限，防止畸形或超限 JSON 阻塞出站队列。 */
export function isValidFeishuCard(value: unknown, maxBytes = MAX_ALERT_CARD_BYTES): value is FeishuCard {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const card = value as Record<string, unknown>;
  if (card.schema !== '2.0') return false;
  const header = card.header as Record<string, unknown> | undefined;
  const title = header?.title as Record<string, unknown> | undefined;
  if (!header || typeof header !== 'object' || !title || title.tag !== 'plain_text' || typeof title.content !== 'string' || !title.content.trim()) {
    return false;
  }
  const body = card.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || !Array.isArray(body.elements) || body.elements.length === 0) {
    return false;
  }
  try {
    return utf8ByteLength(JSON.stringify(card)) <= maxBytes;
  } catch {
    return false;
  }
}

export interface ParsedAlertText {
  title: string;
  body: string;
  tone: FeishuCardTone;
  kind: 'market_threshold' | 'chain_arb' | 'perpetual_opp' | 'options_iv' | 'generic';
  extractedStamp: string | null;
}

const TRAILING_PAREN_STAMP = /\s*[（(](\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?\s*(?:北京时间|UTC(?:\+8)?))[）)]\s*$/;
const TRAILING_ISO_TIME_LINE = /\n时间：(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s*$/;

function stripTrailingStamp(text: string): { cleaned: string; extractedStamp: string | null } {
  const isoMatch = TRAILING_ISO_TIME_LINE.exec(text);
  if (isoMatch) {
    return {
      cleaned: text.slice(0, isoMatch.index).trimEnd(),
      extractedStamp: isoMatch[1]!,
    };
  }
  const parenMatch = TRAILING_PAREN_STAMP.exec(text);
  if (parenMatch) {
    return {
      cleaned: text.slice(0, parenMatch.index).trimEnd(),
      extractedStamp: parenMatch[1]!,
    };
  }
  return { cleaned: text, extractedStamp: null };
}

const NEGATIVE_RECOVERY_RE = /仍未恢复|未恢复|恢复失败|恢复未完成|恢复已阻止|自动恢复已阻止|恢复已拦截|恢复拦截/;
const CRITICAL_RE = /^持仓高危$|^ADL$|异常退出|异常停止|租约失效|强平|急停|全撤|熔断|停机|已停止实盘|实盘已停止|自动恢复已阻止|恢复已拦截|恢复拦截|尽快处理|失衡升级|结果未知|需人工处理|需人工核对|待人工核对|转人工|锁失效|锁再次失效|锁恢复失败|锁被占用|检测到\s*ADL|ADL\s*受阻|ADL\s*暂停|ADL\s*已停止|ADL\s*漂移|意外成交|深重组|不可用|持续异常|断源|服务异常|净值异常回撤|跌破下限|脱锚(?!执行)|🔴/;
const BODY_CRITICAL_RE = /需人工处理|需人工核对|待人工核对|请人工核对|请立即人工核对|立即人工核对|人工核实|结果未知|写入租约已失去/;
const RECOVERY_TITLE_RE = /已恢复|恢复平衡|恢复正常|服务恢复|平仓完成|任务完成|已重启|已平衡|恢复/;
const WARNING_TITLE_RE = /^持仓预警$|告警|异常|失衡|受阻|失败|被拒|出错|丢弃|成交不等|身份不一致|待核对|漂移|暂冻结|失效|未启动|未生效|暂停|到期|超阈|偏离|骤降|过低|高利用率|高借款|负资金费|增发|砸盘|断开|断流|截断|仍未恢复|未恢复|恢复失败|恢复未完成|未完成|未执行|过期|回退|建议调平|风险|警告|高波|急涨|倒挂|不平衡|偏差/;
const WARNING_BODY_RE = /需人工|待人工|待核对|请人工核对|请核对|人工核实|转人工|结果未知|未成交|部分成交|失败|被拒|出错|异常|受阻|暂停|漂移|暂冻结|失效|高波分位|24h\s*急涨|深度倒挂|断流|断开|过期|回退|失衡|超阈|偏离|告警/;

export function classifyAlertTone(title: string, body: string): FeishuCardTone {
  const combined = `${title} ${body}`;
  if (/测试|连接测试/.test(title) || /^飞书连接测试/.test(body.trim())) return 'test';
  if (/^(?:链上折价套利|合约机会告警)/.test(title)) return 'opportunity';
  if (/^(?:飞书告警设置|飞书告警策略)/.test(title)) return 'info';
  if (/^服务已完成重启/.test(title)) return 'recovery';
  if (/^告警风暴折叠/.test(title)) return 'warning';

  const negRecovery = NEGATIVE_RECOVERY_RE.test(combined);
  const bodyCritical = BODY_CRITICAL_RE.test(body);
  if (!negRecovery && !bodyCritical && RECOVERY_TITLE_RE.test(title)) {
    return 'recovery';
  }
  if (CRITICAL_RE.test(title) || bodyCritical) {
    return 'critical';
  }
  if (negRecovery || WARNING_TITLE_RE.test(title) || WARNING_BODY_RE.test(body)) {
    return 'warning';
  }
  return 'info';
}

/** 根据标题、正文色调与类别属性划分为 P0（资金与安全阻断）/ P1（重要告警）/ P2（常规进度与恢复）。 */
export function classifyAlertSeverity(
  text: string,
  options: { categoryCritical?: boolean; forceP0Category?: boolean } = {},
): AlertSeverity {
  const parsed = parseAlertText(text);
  if (parsed.tone === 'critical') return 'P0';
  if (parsed.tone === 'recovery' || parsed.tone === 'test') return 'P2';
  if (options.forceP0Category) return 'P0';
  if (parsed.tone === 'warning') return 'P1';
  if (options.categoryCritical) return 'P1';
  return 'P2';
}

export function parseAlertText(rawText: string): ParsedAlertText {
  const trimmed = rawText.replace(/\r\n/g, '\n').trim();
  const { cleaned, extractedStamp } = stripTrailingStamp(trimmed);

  let title = '平台通知';
  let body = cleaned;
  let kind: ParsedAlertText['kind'] = 'generic';

  const bracket = /^【([^】]{1,80})】\s*([\s\S]*)$/.exec(cleaned);
  if (bracket) {
    title = bracket[1]!.trim() || '平台通知';
    body = bracket[2]!.trim();
    if (title === '链上折价套利') {
      kind = 'chain_arb';
      const lines = body.split('\n');
      if (lines.length > 1 && lines[0]!.trim()) {
        title = `链上折价套利 · ${lines[0]!.trim()}`;
        body = lines.slice(1).join('\n').trim();
      }
    } else if (/^(?:原油阈值告警|金油比阈值告警|海力士价差告警)$/.test(title)) {
      kind = 'market_threshold';
    } else if (title === '行情监控' && body.startsWith('飞书连接测试')) {
      title = '行情监控 · 连接测试';
    } else if (title.startsWith('期权 IV 监控')) {
      kind = 'options_iv';
    }
  } else if (cleaned.startsWith('合约机会告警')) {
    kind = 'perpetual_opp';
    const lines = cleaned.split('\n');
    title = lines[0]!.trim();
    body = lines.slice(1).join('\n').trim();
  } else if (/^\[测试\]\s*/.test(cleaned)) {
    title = '监控连接测试';
    body = cleaned.replace(/^\[测试\]\s*/, '').trim();
  }

  const tone = classifyAlertTone(title, body);
  return { title, body, tone, kind, extractedStamp };
}

function renderParsedBody(parsed: ParsedAlertText): Record<string, unknown>[] {
  const body = parsed.body.trim();
  if (!body) return [cardText(parsed.title)];

  if (parsed.kind === 'market_threshold') {
    const [tiersLine = '', ...restLines] = body.split('\n').map(l => l.trim()).filter(Boolean);
    const tiers = tiersLine.split('；').map(s => s.trim()).filter(Boolean);
    const elements: Record<string, unknown>[] = [];
    if (tiers.length > 1) {
      for (const tier of tiers) elements.push(cardText(`• ${tier}`, 'normal', 'default'));
    } else if (tiersLine) {
      elements.push(cardText(tiersLine, 'normal', 'default'));
    }
    for (const quoteLine of restLines) {
      elements.push(cardText(quoteLine, 'notation', 'grey'));
    }
    return elements;
  }

  if (parsed.kind === 'chain_arb') {
    const lines = body.split('\n').map(l => l.trim()).filter(Boolean);
    return lines.map((line, index) => {
      if (index === lines.length - 1 && /^报价有效至/.test(line)) {
        return cardText(line, 'notation', 'grey');
      }
      if (/^预估净收益|^预算 /.test(line)) {
        return cardText(line, 'normal', 'blue');
      }
      if (/^合约地址：/.test(line)) {
        return cardText(line, 'notation', 'grey');
      }
      return cardText(line, 'normal', 'default');
    });
  }

  if (parsed.kind === 'perpetual_opp') {
    const lines = body.split('\n').map(l => l.trim()).filter(Boolean);
    return lines.map((line, index) => {
      if (index === 0) return cardText(line, 'heading', 'default');
      if (line.startsWith('仅为入场筛选')) return cardText(line, 'notation', 'grey');
      if (line.includes('价差')) return cardText(line, 'normal', 'blue');
      return cardText(line, 'normal', 'default');
    });
  }

  if (parsed.kind === 'options_iv') {
    const segments = body.split(/\s*[｜|]\s*/).map(s => s.trim()).filter(Boolean);
    if (segments.length > 1) {
      return segments.map((seg, idx) => cardText(seg, idx === 0 ? 'normal' : 'notation', idx === 0 ? 'default' : 'grey'));
    }
    return [cardText(body, 'normal', 'default')];
  }

  const lines = body.split('\n').map(l => l.trim()).filter(Boolean);
  const elements: Record<string, unknown>[] = [];
  for (const line of lines) {
    const parts = line.includes('｜') ? line.split('｜').map(s => s.trim()).filter(Boolean) : [line];
    if (parts.length > 1) {
      parts.forEach((part, idx) => {
        elements.push(cardText(part, idx === 0 ? 'normal' : 'notation', idx === 0 ? 'default' : 'grey'));
      });
    } else {
      elements.push(cardText(line, 'normal', 'default'));
    }
  }
  return elements;
}

function highestTone(tones: readonly FeishuCardTone[]): FeishuCardTone {
  let best: FeishuCardTone = 'test';
  for (const tone of tones) {
    if (TONE_PRIORITY[tone] > TONE_PRIORITY[best]) best = tone;
  }
  return best;
}

export interface TextAlertInput {
  text: string;
  createdAt?: number;
}

export interface TextAlertsCardOptions {
  redact?: (text: string) => string;
  maxBytes?: number;
  clampSingle?: boolean;
  severity?: AlertSeverity;
}

function buildSingleTextCard(parsed: ParsedAlertText, subtitle: string): FeishuCard {
  const summaryText = parsed.body
    ? `${parsed.title}：${truncateUtf8(parsed.body.replace(/\s+/g, ' ').trim(), 160)}`
    : parsed.title;
  return buildFeishuCard({
    template: TONE_TEMPLATE[parsed.tone],
    title: parsed.title,
    subtitle,
    summary: summaryText,
    elements: renderParsedBody(parsed),
  });
}

/** 将一条或多条纯文本提醒自动渲染为统一的飞书 Card JSON 2.0 卡片。 */
export function buildTextAlertsCard(
  items: readonly TextAlertInput[],
  now: number,
  options: TextAlertsCardOptions = {},
): FeishuCard {
  const redact = options.redact ?? (s => s);
  const maxBytes = options.maxBytes ?? MAX_ALERT_CARD_BYTES;
  const parsedList = items.map(item => ({
    parsed: parseAlertText(redact(item.text)),
    createdAt: item.createdAt ?? now,
  }));

  if (parsedList.length === 0) {
    return buildFeishuCard({
      template: 'blue',
      title: '平台通知',
      subtitle: formatFeishuStamp(now),
      summary: '平台通知',
      elements: [cardText('暂无内容', 'notation', 'grey')],
    });
  }

  if (parsedList.length === 1) {
    const only = parsedList[0]!;
    const stamp = formatFeishuStamp(only.createdAt);
    const subtitle = options.severity ? `${ALERT_SEVERITY_LABELS[options.severity]} · ${stamp}` : stamp;
    let card = buildSingleTextCard(only.parsed, subtitle);
    if (options.clampSingle && utf8ByteLength(JSON.stringify(card)) > maxBytes) {
      // 单条超限时按 UTF-8 字节边界逐步收缩正文，确保最终卡片严格 <= maxBytes 且无 U+FFFD。
      const safeTitle = truncateUtf8(only.parsed.title, 180) || '平台通知';
      const sourceBody = only.parsed.body || safeTitle;
      const makeClamped = (bodyText: string): FeishuCard => buildFeishuCard({
        template: TONE_TEMPLATE[only.parsed.tone],
        title: safeTitle,
        subtitle,
        summary: `${safeTitle}：${truncateUtf8(bodyText.replace(/\s+/g, ' ').trim(), 120)}`,
        elements: [cardText(bodyText || safeTitle, 'normal', 'default')],
      });
      const overhead = utf8ByteLength(JSON.stringify(makeClamped('')));
      let bodyBudget = Math.max(0, maxBytes - overhead - 64);
      card = makeClamped(truncateUtf8(sourceBody, bodyBudget));
      for (let attempt = 0; attempt < 16 && utf8ByteLength(JSON.stringify(card)) > maxBytes && bodyBudget > 0; attempt++) {
        bodyBudget = bodyBudget <= 16 ? 0 : Math.floor(bodyBudget * 0.65);
        card = makeClamped(truncateUtf8(sourceBody, bodyBudget));
      }
      if (utf8ByteLength(JSON.stringify(card)) > maxBytes) {
        card = buildFeishuCard({
          template: TONE_TEMPLATE[only.parsed.tone],
          title: safeTitle,
          subtitle,
          summary: safeTitle,
          elements: [cardText(safeTitle, 'normal', 'default')],
        });
      }
    }
    return card;
  }

  const topTone = highestTone(parsedList.map(entry => entry.parsed.tone));
  const latestAt = parsedList.reduce((acc, entry) => Math.max(acc, entry.createdAt), parsedList[0]!.createdAt);
  const uniqueTitles = new Set(parsedList.map(entry => entry.parsed.title));
  const headerTitle = uniqueTitles.size === 1
    ? `${parsedList[0]!.parsed.title}（${parsedList.length} 条）`
    : parsedList.every(entry => entry.parsed.tone === 'recovery')
      ? `平台恢复汇总（${parsedList.length} 条）`
      : parsedList.every(entry => entry.parsed.tone === 'opportunity')
        ? `交易机会汇总（${parsedList.length} 条）`
        : topTone === 'critical' || topTone === 'warning'
          ? `平台告警汇总（${parsedList.length} 条）`
          : `平台通知汇总（${parsedList.length} 条）`;

  const elements: unknown[] = [];
  parsedList.forEach((entry, index) => {
    if (index > 0) elements.push(cardDivider());
    elements.push(cardText(entry.parsed.title, 'heading', TONE_TEXT_COLOR[entry.parsed.tone]));
    elements.push(...renderParsedBody(entry.parsed));
  });

  const first = parsedList[0]!.parsed;
  const stamp = formatFeishuStamp(latestAt);
  const subtitle = options.severity ? `${ALERT_SEVERITY_LABELS[options.severity]} · ${stamp}` : stamp;
  return buildFeishuCard({
    template: TONE_TEMPLATE[topTone],
    title: headerTitle,
    subtitle,
    summary: `${headerTitle} · ${first.title}`,
    elements,
  });
}

/** 构造可直接传给 sendFeishu 的飞书互动卡片载荷（用于直发告警与测试消息）。 */
export function buildTextAlertPayload(
  text: string,
  now: number,
  options: TextAlertsCardOptions = {},
): { msg_type: 'interactive'; card: FeishuCard } {
  return {
    msg_type: 'interactive',
    card: buildTextAlertsCard([{ text, createdAt: now }], now, { ...options, clampSingle: true }),
  };
}

/** 构造直发飞书卡片载荷：优先发送经脱敏且通过字节/结构校验的定制卡片，否则自动回落通用卡片。 */
export function buildDirectAlertPayload(
  text: string,
  card: FeishuCard | undefined,
  now: number,
  options: TextAlertsCardOptions = {},
): { msg_type: 'interactive'; card: FeishuCard } {
  const redact = options.redact ?? (s => s);
  const maxBytes = options.maxBytes ?? MAX_ALERT_CARD_BYTES;
  if (card) {
    const safeCard = redactCardValue(card, redact);
    if (isValidFeishuCard(safeCard, maxBytes)) {
      return { msg_type: 'interactive', card: safeCard };
    }
  }
  return buildTextAlertPayload(text, now, options);
}

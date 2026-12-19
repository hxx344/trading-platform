// 备用告警通道管理与安全兜底投递（docs/feishu-alerts.md）：
// - 凭据独立存储于 <dataDir>/alert-fallback.json（0o600 原子写入，绝不进入 SQLite/日志/响应）
// - 严格遵守 L207：每次读/写/测试/发送前核对磁盘身份与权限，拒绝符号链接；外部删档立即清空内存密钥且绝不写回
// - 支持 Telegram Bot（固定官方域名）与自定义 HTTPS Webhook（严格 HTTPS/443 + 域名白名单 + 发送前 DNS 公网 IP 防 SSRF + redirect: 'error'）
// - 仅在 P0 紧急告警、主通道未配置或主通道连续失败/触发限流时兜底发送
import { createHmac, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { anySignal } from '../any-signal.mjs';
import { ContractError, exactKeys } from '../contracts.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { feishuSign } from './feishu.ts';
import { ALERT_SEVERITY_LABELS, type AlertSeverity } from './feishu-card.ts';

export const ALERT_FALLBACK_FILE = 'alert-fallback.json';
const MAX_FALLBACK_FILE_BYTES = 16 * 1024;
const FALLBACK_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const TEST_COOLDOWN_MS = 10_000;
const DEFAULT_FAILURE_THRESHOLD = 2;
const MIN_FAILURE_THRESHOLD = 1;
const MAX_FAILURE_THRESHOLD = 10;

const TELEGRAM_TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{20,100}$/;
const TELEGRAM_CHAT_ID_RE = /^(?:-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;
const WEBHOOK_SECRET_RE = /^[\x21-\x7e]{8,256}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** 允许作为自定义 HTTPS 备用通道的防 SSRF 域名白名单。 */
export const ALLOWED_WEBHOOK_HOSTS = [
  'open.feishu.cn',
  'open.larksuite.com',
  'oapi.dingtalk.com',
  'qyapi.weixin.qq.com',
  'hooks.slack.com',
  'discord.com',
  'discordapp.com',
  'api.pagerduty.com',
  'events.pagerduty.com',
  'api.opsgenie.com',
  'api.eu.opsgenie.com',
  'api.pushover.net',
  'ntfy.sh',
] as const;

const ALLOWED_HOST_SET = new Set<string>(ALLOWED_WEBHOOK_HOSTS);

const REQUIRED_PATH_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  'open.feishu.cn': ['/open-apis/bot/v2/hook/'],
  'open.larksuite.com': ['/open-apis/bot/v2/hook/'],
  'oapi.dingtalk.com': ['/robot/send'],
  'qyapi.weixin.qq.com': ['/cgi-bin/webhook/send'],
  'hooks.slack.com': ['/services/'],
  'discord.com': ['/api/webhooks/'],
  'discordapp.com': ['/api/webhooks/'],
};

interface StoredTelegram {
  enabled: boolean;
  botToken: string;
  chatId: string;
}

interface StoredWebhook {
  enabled: boolean;
  url: string;
  secret: string | null;
}

interface StoredFallbackConfig {
  version: 1;
  triggerOnP0: boolean;
  triggerOnPrimaryFailure: boolean;
  failureThreshold: number;
  telegram: StoredTelegram | null;
  webhook: StoredWebhook | null;
  updatedAt: number;
}

export interface AlertFallbackView {
  available: boolean;
  error: string | null;
  triggerOnP0: boolean;
  triggerOnPrimaryFailure: boolean;
  failureThreshold: number;
  allowedWebhookHosts: readonly string[];
  telegram: {
    configured: boolean;
    enabled: boolean;
    chatIdMasked: string | null;
    tokenHint: string | null;
    lastSentAt: number | null;
    lastError: string | null;
  };
  webhook: {
    configured: boolean;
    enabled: boolean;
    urlMasked: string | null;
    hasSecret: boolean;
    lastSentAt: number | null;
    lastError: string | null;
  };
  updatedAt: number | null;
}

export type HostLookup = (hostname: string) => Promise<readonly { address: string; family?: number }[]>;

export interface AlertFallbackOptions {
  now?: () => number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  lookupHost?: HostLookup;
  log?: (line: string) => void;
}

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : -1));
  if (nums.some(n => n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true;                                // 0.0.0.0/8
  if (a === 10) return true;                               // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true;       // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 127) return true;                              // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true;                 // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;        // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true;        // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true;        // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true;                 // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true;    // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true;     // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;      // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true;                               // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function expandIpv6Groups(raw: string): number[] | null {
  const stripped = raw.split('%', 1)[0]!.toLowerCase();
  let normalized = stripped;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.includes('.')) {
    const ipv4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!ipv4) return null;
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const items = part.split(':');
    const out: number[] = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(parseInt(item, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  const right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** 判断 IPv4 / IPv6 地址是否属于内网、回环、链路本地、云元数据、CGNAT 或保留段（防 SSRF）。 */
export function isBlockedIpAddress(address: string): boolean {
  const trimmed = address.trim();
  const family = isIP(trimmed.split('%', 1)[0]!);
  if (family === 4) {
    const octets = parseIpv4Octets(trimmed);
    return !octets || isBlockedIpv4(octets);
  }
  if (family === 6) {
    const groups = expandIpv6Groups(trimmed);
    if (!groups) return true;
    // ::/96 覆盖 ::、::1 及已废弃的 IPv4-compatible IPv6（如 ::127.0.0.1、::169.254.169.254）
    if (groups.slice(0, 6).every(g => g === 0)) return true;
    // IPv4-mapped ::ffff:0:0/96 or IPv4-translated 64:ff9b::/96
    const isMappedV4 = groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff;
    const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every(g => g === 0);
    if (isMappedV4 || isNat64) {
      const octets: [number, number, number, number] = [
        (groups[6]! >> 8) & 0xff,
        groups[6]! & 0xff,
        (groups[7]! >> 8) & 0xff,
        groups[7]! & 0xff,
      ];
      return isBlockedIpv4(octets);
    }
    const g0 = groups[0]!;
    if (g0 === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return true; // 64:ff9b:1::/48 local-use translation
    if (g0 === 0x2002) return true;            // 2002::/16 6to4
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (g0 === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true; // 100::/64 discard
    if (g0 === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    return false;
  }
  return true;
}

/** 校验自定义备用 Webhook URL：仅允许白名单域名的标准 HTTPS 443 端点，拒绝 IP 字面量、凭据段与非白名单路径。 */
export function validateFallbackWebhookUrl(raw: unknown): URL {
  if (typeof raw !== 'string') throw new ContractError(400, 'fallback_webhook_url', 'Webhook 地址须为字符串');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new ContractError(400, 'fallback_webhook_url', 'Webhook 地址格式无效或过长');
  }
  let url: URL;
  try { url = new URL(trimmed); } catch {
    throw new ContractError(400, 'fallback_webhook_url', 'Webhook 地址无法解析');
  }
  if (url.protocol !== 'https:') {
    throw new ContractError(400, 'fallback_webhook_ssrf', '备用 Webhook 仅允许 https:// 协议');
  }
  if (url.username || url.password) {
    throw new ContractError(400, 'fallback_webhook_ssrf', '备用 Webhook 地址不能包含用户名或密码');
  }
  if (url.port && url.port !== '443') {
    throw new ContractError(400, 'fallback_webhook_ssrf', '备用 Webhook 仅允许默认 443 端口');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || isIP(host) !== 0 || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new ContractError(400, 'fallback_webhook_ssrf', '备用 Webhook 禁止使用 IP 地址或内网主机名');
  }
  if (!ALLOWED_HOST_SET.has(host)) {
    throw new ContractError(400, 'fallback_webhook_ssrf', `备用 Webhook 域名不在防 SSRF 白名单内（允许：${ALLOWED_WEBHOOK_HOSTS.join('、')}）`);
  }
  url.hostname = host;
  if (!url.pathname || url.pathname === '/') {
    throw new ContractError(400, 'fallback_webhook_url', '备用 Webhook 缺少有效的路径');
  }
  const prefixes = REQUIRED_PATH_PREFIXES[host];
  if (prefixes && !prefixes.some(prefix => url.pathname.startsWith(prefix))) {
    throw new ContractError(400, 'fallback_webhook_ssrf', `${host} 的 Webhook 路径须以 ${prefixes.join(' 或 ')} 开头`);
  }
  return url;
}

export function maskTelegramChatId(chatId: string): string {
  const trimmed = chatId.trim();
  if (trimmed.length <= 4) return '***';
  if (trimmed.startsWith('@')) {
    return trimmed.length <= 6 ? `${trimmed.slice(0, 2)}***` : `${trimmed.slice(0, 3)}***${trimmed.slice(-2)}`;
  }
  if (trimmed.length <= 6) return `${trimmed.slice(0, 2)}***${trimmed.slice(-1)}`;
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-3)}`;
}

export function maskTelegramTokenHint(token: string): string {
  return `****${token.slice(-4)}`;
}

export function maskWebhookUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `https://${parsed.hostname.toLowerCase()}/…`;
  } catch {
    return '[已脱敏]';
  }
}

function collectWebhookSecrets(wh: StoredWebhook | null | undefined): string[] {
  if (!wh) return [];
  const out: string[] = [wh.url];
  if (wh.secret) out.push(wh.secret);
  try {
    const parsed = new URL(wh.url);
    if (parsed.pathname && parsed.pathname.length > 1) {
      out.push(parsed.pathname);
      for (const seg of parsed.pathname.split('/')) {
        if (seg.length >= 6 && !/^(?:services|open-apis|webhooks|robot|cgi-bin|webhook)$/.test(seg)) {
          out.push(seg);
        }
      }
    }
    if (parsed.search && parsed.search.length > 1) {
      out.push(parsed.search);
      for (const [, val] of parsed.searchParams) {
        if (val.length >= 6) out.push(val);
      }
    }
  } catch { /* ignore */ }
  return out;
}

function sanitizeSecretsInText(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  const unique = [...new Set(secrets.filter((s): s is string => typeof s === 'string' && s.length >= 4))].sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    out = out.split(secret).join('[已脱敏]');
  }
  out = out.replace(/bot\d{5,16}:[A-Za-z0-9_-]{8,}/gi, 'bot[已脱敏]');
  out = out.replace(/\b\d{5,16}:[A-Za-z0-9_-]{20,100}\b/g, '[已脱敏]');
  return redactDiagnostic(out).slice(0, 200);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`响应超过 ${maxBytes} 字节上限`);
  }
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`响应超过 ${maxBytes} 字节上限`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(merged);
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`响应超过 ${maxBytes} 字节上限`);
  return text;
}

function parseStoredConfig(raw: unknown): StoredFallbackConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配置文件不是 JSON 对象');
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) throw new Error('配置文件版本不受支持');
  if (typeof obj.triggerOnP0 !== 'boolean' || typeof obj.triggerOnPrimaryFailure !== 'boolean') {
    throw new Error('触发开关字段无效');
  }
  if (typeof obj.failureThreshold !== 'number' || !Number.isInteger(obj.failureThreshold) || obj.failureThreshold < MIN_FAILURE_THRESHOLD || obj.failureThreshold > MAX_FAILURE_THRESHOLD) {
    throw new Error('连续失败阈值无效');
  }
  let telegram: StoredTelegram | null = null;
  if (obj.telegram !== null && obj.telegram !== undefined) {
    const tg = obj.telegram as Record<string, unknown>;
    if (!tg || typeof tg !== 'object' || typeof tg.enabled !== 'boolean'
        || typeof tg.botToken !== 'string' || !TELEGRAM_TOKEN_RE.test(tg.botToken)
        || typeof tg.chatId !== 'string' || !TELEGRAM_CHAT_ID_RE.test(tg.chatId)) {
      throw new Error('Telegram 备用通道配置无效');
    }
    telegram = { enabled: tg.enabled, botToken: tg.botToken, chatId: tg.chatId };
  }
  let webhook: StoredWebhook | null = null;
  if (obj.webhook !== null && obj.webhook !== undefined) {
    const wh = obj.webhook as Record<string, unknown>;
    if (!wh || typeof wh !== 'object' || typeof wh.enabled !== 'boolean' || typeof wh.url !== 'string') {
      throw new Error('Webhook 备用通道配置无效');
    }
    const parsedUrl = validateFallbackWebhookUrl(wh.url);
    const secret = wh.secret === null || wh.secret === undefined ? null : (() => {
      if (typeof wh.secret !== 'string' || !WEBHOOK_SECRET_RE.test(wh.secret)) throw new Error('Webhook 签名密钥格式无效');
      return wh.secret;
    })();
    webhook = { enabled: wh.enabled, url: parsedUrl.toString(), secret };
  }
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isSafeInteger(obj.updatedAt) ? obj.updatedAt : 0;
  return {
    version: 1,
    triggerOnP0: obj.triggerOnP0,
    triggerOnPrimaryFailure: obj.triggerOnPrimaryFailure,
    failureThreshold: obj.failureThreshold,
    telegram,
    webhook,
    updatedAt,
  };
}

function buildWebhookPayload(url: URL, secret: string | null, input: {
  severity: AlertSeverity;
  title: string;
  text: string;
  reason: string;
  at: number;
}): { headers: Record<string, string>; body: string } {
  const host = url.hostname.toLowerCase();
  const formatted = `[${ALERT_SEVERITY_LABELS[input.severity]}] ${input.text}${input.reason ? `\n（备用通道原因：${input.reason}）` : ''}`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  let payload: Record<string, unknown>;
  if (host === 'open.feishu.cn' || host === 'open.larksuite.com') {
    const ts = Math.floor(input.at / 1000);
    payload = {
      ...(secret ? { timestamp: String(ts), sign: feishuSign(ts, secret) } : {}),
      msg_type: 'text',
      content: { text: formatted },
    };
  } else if (host === 'hooks.slack.com') {
    payload = { text: formatted };
  } else if (host === 'discord.com' || host === 'discordapp.com') {
    payload = { content: formatted.slice(0, 1900) };
  } else if (host === 'oapi.dingtalk.com' || host === 'qyapi.weixin.qq.com') {
    payload = { msgtype: 'text', text: { content: formatted } };
  } else {
    payload = {
      source: 'trading-platform',
      severity: input.severity,
      title: input.title,
      text: input.text,
      reason: input.reason,
      timestamp: new Date(input.at).toISOString(),
    };
  }
  const body = JSON.stringify(payload);
  if (secret && host !== 'open.feishu.cn' && host !== 'open.larksuite.com') {
    const ts = String(Math.floor(input.at / 1000));
    const sig = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    headers['x-tp-timestamp'] = ts;
    headers['x-tp-signature'] = `sha256=${sig}`;
  }
  return { headers, body };
}

export function openAlertFallback(dir: string, {
  now = Date.now,
  fetchImpl = (url, init) => fetch(url, init),
  lookupHost = async hostname => dnsLookup(hostname, { all: true, verbatim: true }),
  log = line => process.stderr.write(`${line}\n`),
}: AlertFallbackOptions = {}) {
  const filePath = join(dir, ALERT_FALLBACK_FILE);
  let stored: StoredFallbackConfig | null = null;
  let diskIdentity: string | null = null;
  let loadError: string | null = null;

  let tgLastSentAt: number | null = null;
  let tgLastError: string | null = null;
  let whLastSentAt: number | null = null;
  let whLastError: string | null = null;
  let lastTestAt = 0;

  function clearMemory(): void {
    stored = null;
    diskIdentity = null;
  }

  function secretsOf(cfg: StoredFallbackConfig | null): string[] {
    if (!cfg) return [];
    return [
      ...(cfg.telegram ? [cfg.telegram.botToken] : []),
      ...collectWebhookSecrets(cfg.webhook),
    ];
  }

  /** L207：每次读、写、测试、移除、兜底发送前统一核验磁盘文件身份、符号链接与权限。 */
  function syncFromDisk(): void {
    let lstat;
    try {
      lstat = lstatSync(filePath, { throwIfNoEntry: false });
    } catch (failure) {
      clearMemory();
      loadError = `无法核验备用通道配置文件：${failure instanceof Error ? redactDiagnostic(failure.message).slice(0, 120) : '读取失败'}`;
      return;
    }
    if (!lstat) {
      if (stored !== null) {
        log('备用告警通道配置文件已从磁盘删除，已清空内存凭据（L207）');
      }
      clearMemory();
      loadError = null;
      return;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      clearMemory();
      loadError = '备用告警通道配置文件为符号链接或非常规文件，已拒绝加载';
      return;
    }
    if (process.platform !== 'win32' && (lstat.mode & 0o077) !== 0) {
      clearMemory();
      loadError = '备用告警通道配置文件权限过宽（须为 0600），已拒绝加载';
      return;
    }
    const id = `${lstat.dev}:${lstat.ino}:${lstat.size}:${lstat.mtimeMs}`;
    if (stored !== null && diskIdentity === id && loadError === null) return;

    let fd: number;
    try {
      fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (failure) {
      const code = (failure as NodeJS.ErrnoException).code;
      clearMemory();
      if (code === 'ENOENT') { loadError = null; return; }
      loadError = code === 'ELOOP' ? '备用告警通道配置文件为符号链接，已拒绝加载' : `备用告警通道配置文件无法打开（${code ?? '错误'}）`;
      return;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.dev !== lstat.dev || stat.ino !== lstat.ino) {
        clearMemory();
        loadError = '备用告警通道配置文件在读取期间身份变更，已拒绝加载';
        return;
      }
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        clearMemory();
        loadError = '备用告警通道配置文件权限过宽（须为 0600），已拒绝加载';
        return;
      }
      const buf = Buffer.alloc(MAX_FALLBACK_FILE_BYTES + 1);
      let length = 0;
      for (let read; length < buf.length && (read = readSync(fd, buf, length, buf.length - length, null)) > 0;) length += read;
      if (length > MAX_FALLBACK_FILE_BYTES) {
        clearMemory();
        loadError = `备用告警通道配置文件超过 ${MAX_FALLBACK_FILE_BYTES} 字节上限`;
        return;
      }
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(buf.toString('utf8', 0, length));
      } catch {
        // 严禁把 V8 SyntaxError.message 暴露给日志或前端（损坏点附近可能携带原始密钥碎片）。
        clearMemory();
        loadError = '备用告警通道配置文件不是合法 JSON，已拒绝加载';
        return;
      }
      const parsed = parseStoredConfig(rawJson);
      stored = parsed;
      diskIdentity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      loadError = null;
    } catch (failure) {
      clearMemory();
      const safeMsg = failure instanceof ContractError ? failure.message : failure instanceof Error ? sanitizeSecretsInText(failure.message, []) : '配置校验失败';
      loadError = `备用告警通道配置文件格式无效：${safeMsg}`;
    } finally {
      closeSync(fd);
    }
  }

  function writeConfigAtomic(next: StoredFallbackConfig): void {
    // 写入前再次核验目标路径非符号链接，防止原子改名覆写非预期目标（L201/L207）。
    const existing = lstatSync(filePath, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new ContractError(409, 'fallback_file_invalid', '备用告警通道配置文件为符号链接或非常规文件，已拒绝写入');
    }
    const temp = join(dir, `.alert-fallback.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    try {
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeSync(fd, payload);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, filePath);
      if (process.platform !== 'win32') {
        try {
          const dirFd = openSync(dir, constants.O_RDONLY);
          try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
        } catch { /* best effort */ }
      }
    } catch (failure) {
      rmSync(temp, { force: true });
      throw failure;
    }
    stored = next;
    loadError = null;
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    diskIdentity = stat && stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` : null;
  }

  function removeFileChecked(): void {
    const existing = lstatSync(filePath, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new ContractError(409, 'fallback_file_invalid', '备用告警通道配置文件为符号链接或非常规文件，已拒绝删除');
      }
      unlinkSync(filePath);
    }
    clearMemory();
    loadError = null;
  }

  function view(): AlertFallbackView {
    syncFromDisk();
    const cfg = stored;
    return {
      available: loadError === null,
      error: loadError,
      triggerOnP0: cfg?.triggerOnP0 ?? true,
      triggerOnPrimaryFailure: cfg?.triggerOnPrimaryFailure ?? true,
      failureThreshold: cfg?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD,
      allowedWebhookHosts: ALLOWED_WEBHOOK_HOSTS,
      telegram: {
        configured: Boolean(cfg?.telegram),
        enabled: Boolean(cfg?.telegram?.enabled),
        chatIdMasked: cfg?.telegram ? maskTelegramChatId(cfg.telegram.chatId) : null,
        tokenHint: cfg?.telegram ? maskTelegramTokenHint(cfg.telegram.botToken) : null,
        lastSentAt: tgLastSentAt,
        lastError: tgLastError,
      },
      webhook: {
        configured: Boolean(cfg?.webhook),
        enabled: Boolean(cfg?.webhook?.enabled),
        urlMasked: cfg?.webhook ? maskWebhookUrl(cfg.webhook.url) : null,
        hasSecret: Boolean(cfg?.webhook?.secret),
        lastSentAt: whLastSentAt,
        lastError: whLastError,
      },
      updatedAt: cfg?.updatedAt ?? null,
    };
  }

  function save(body: unknown): AlertFallbackView {
    syncFromDisk();
    if (loadError) {
      throw new ContractError(409, 'fallback_file_invalid', loadError);
    }
    const input = exactKeys(body, [], ['triggerOnP0', 'triggerOnPrimaryFailure', 'failureThreshold', 'telegram', 'webhook']);
    const base: StoredFallbackConfig = stored ?? {
      version: 1,
      triggerOnP0: true,
      triggerOnPrimaryFailure: true,
      failureThreshold: DEFAULT_FAILURE_THRESHOLD,
      telegram: null,
      webhook: null,
      updatedAt: 0,
    };
    const triggerOnP0 = input.triggerOnP0 === undefined ? base.triggerOnP0 : (() => {
      if (typeof input.triggerOnP0 !== 'boolean') throw new ContractError(400, 'fallback_input', 'triggerOnP0 须为布尔值');
      return input.triggerOnP0;
    })();
    const triggerOnPrimaryFailure = input.triggerOnPrimaryFailure === undefined ? base.triggerOnPrimaryFailure : (() => {
      if (typeof input.triggerOnPrimaryFailure !== 'boolean') throw new ContractError(400, 'fallback_input', 'triggerOnPrimaryFailure 须为布尔值');
      return input.triggerOnPrimaryFailure;
    })();
    const failureThreshold = input.failureThreshold === undefined ? base.failureThreshold : (() => {
      if (typeof input.failureThreshold !== 'number' || !Number.isInteger(input.failureThreshold) || input.failureThreshold < MIN_FAILURE_THRESHOLD || input.failureThreshold > MAX_FAILURE_THRESHOLD) {
        throw new ContractError(400, 'fallback_input', `连续失败触发阈值须为 ${MIN_FAILURE_THRESHOLD}–${MAX_FAILURE_THRESHOLD} 的整数`);
      }
      return input.failureThreshold;
    })();

    let nextTelegram = base.telegram;
    if (input.telegram !== undefined) {
      if (input.telegram === null) {
        nextTelegram = null;
      } else {
        const tg = exactKeys(input.telegram, [], ['enabled', 'botToken', 'chatId']);
        const enabled = tg.enabled === undefined ? (base.telegram?.enabled ?? true) : (() => {
          if (typeof tg.enabled !== 'boolean') throw new ContractError(400, 'fallback_telegram', 'Telegram enabled 须为布尔值');
          return tg.enabled;
        })();
        if (tg.botToken !== undefined && typeof tg.botToken !== 'string') throw new ContractError(400, 'fallback_telegram', 'botToken 须为字符串');
        if (tg.chatId !== undefined && typeof tg.chatId !== 'string') throw new ContractError(400, 'fallback_telegram', 'chatId 须为字符串');
        const rawToken = typeof tg.botToken === 'string' && tg.botToken.trim() !== '' ? tg.botToken.trim() : base.telegram?.botToken;
        const rawChatId = typeof tg.chatId === 'string' && tg.chatId.trim() !== '' ? tg.chatId.trim() : base.telegram?.chatId;
        if (!rawToken || !TELEGRAM_TOKEN_RE.test(rawToken)) {
          throw new ContractError(400, 'fallback_telegram', 'Telegram Bot Token 格式无效（应形如 123456:ABC...）');
        }
        if (!rawChatId || !TELEGRAM_CHAT_ID_RE.test(rawChatId)) {
          throw new ContractError(400, 'fallback_telegram', 'Telegram Chat ID 须为数字群/会话 ID 或 @channel 名称');
        }
        nextTelegram = { enabled, botToken: rawToken, chatId: rawChatId };
      }
    }

    let nextWebhook = base.webhook;
    if (input.webhook !== undefined) {
      if (input.webhook === null) {
        nextWebhook = null;
      } else {
        const wh = exactKeys(input.webhook, [], ['enabled', 'url', 'secret', 'clearSecret']);
        const enabled = wh.enabled === undefined ? (base.webhook?.enabled ?? true) : (() => {
          if (typeof wh.enabled !== 'boolean') throw new ContractError(400, 'fallback_webhook', 'Webhook enabled 须为布尔值');
          return wh.enabled;
        })();
        if (wh.url !== undefined && typeof wh.url !== 'string') throw new ContractError(400, 'fallback_webhook_url', 'Webhook 地址须为字符串');
        if (wh.secret !== undefined && wh.secret !== null && typeof wh.secret !== 'string') throw new ContractError(400, 'fallback_webhook_secret', 'Webhook 签名密钥须为字符串');
        if (wh.clearSecret !== undefined && typeof wh.clearSecret !== 'boolean') throw new ContractError(400, 'fallback_webhook_secret', 'clearSecret 须为布尔值');
        const rawUrl = typeof wh.url === 'string' && wh.url.trim() !== '' ? wh.url.trim() : base.webhook?.url;
        if (!rawUrl) throw new ContractError(400, 'fallback_webhook_url', '请填写备用 Webhook HTTPS 地址');
        const validated = validateFallbackWebhookUrl(rawUrl);
        let secret = base.webhook?.secret ?? null;
        if (wh.clearSecret === true) {
          secret = null;
        } else if (typeof wh.secret === 'string' && wh.secret.trim() !== '') {
          const trimmed = wh.secret.trim();
          if (!WEBHOOK_SECRET_RE.test(trimmed)) {
            throw new ContractError(400, 'fallback_webhook_secret', 'Webhook 签名密钥须为 8–256 位可见 ASCII 字符');
          }
          secret = trimmed;
        }
        nextWebhook = { enabled, url: validated.toString(), secret };
      }
    }

    const at = now();
    const next: StoredFallbackConfig = {
      version: 1,
      triggerOnP0,
      triggerOnPrimaryFailure,
      failureThreshold,
      telegram: nextTelegram,
      webhook: nextWebhook,
      updatedAt: at,
    };
    writeConfigAtomic(next);
    log(`备用告警通道配置已更新（Telegram：${nextTelegram ? (nextTelegram.enabled ? '已启用' : '已停用') : '未配置'}；Webhook：${nextWebhook ? (nextWebhook.enabled ? `已启用 ${maskWebhookUrl(nextWebhook.url)}` : '已停用') : '未配置'}）`);
    return view();
  }

  function remove(body: unknown): AlertFallbackView {
    syncFromDisk();
    const { channel } = exactKeys(body, ['channel']);
    if (channel !== 'telegram' && channel !== 'webhook' && channel !== 'all') {
      throw new ContractError(400, 'fallback_channel', 'channel 须为 telegram、webhook 或 all');
    }
    if (channel === 'all') {
      removeFileChecked();
      tgLastSentAt = null; tgLastError = null;
      whLastSentAt = null; whLastError = null;
      log('备用告警通道已全部移除');
      return view();
    }
    if (loadError) throw new ContractError(409, 'fallback_file_invalid', loadError);
    if (!stored) return view();
    const next: StoredFallbackConfig = {
      ...stored,
      telegram: channel === 'telegram' ? null : stored.telegram,
      webhook: channel === 'webhook' ? null : stored.webhook,
      updatedAt: now(),
    };
    if (!next.telegram && !next.webhook) {
      removeFileChecked();
    } else {
      writeConfigAtomic(next);
    }
    if (channel === 'telegram') { tgLastSentAt = null; tgLastError = null; }
    if (channel === 'webhook') { whLastSentAt = null; whLastError = null; }
    log(`已移除备用告警通道：${channel === 'telegram' ? 'Telegram' : 'Webhook'}`);
    return view();
  }

  async function assertPublicHost(hostname: string): Promise<void> {
    let records: readonly { address: string }[];
    try {
      records = await lookupHost(hostname);
    } catch {
      throw new Error(`DNS 解析失败：${hostname}`);
    }
    if (!records.length) throw new Error(`DNS 未返回有效地址：${hostname}`);
    for (const record of records) {
      if (isBlockedIpAddress(record.address)) {
        throw new Error(`防 SSRF 拦截：目标域名 ${hostname} 解析到了非公网地址`);
      }
    }
  }

  async function sendTelegram(tg: StoredTelegram, input: {
    severity: AlertSeverity;
    title: string;
    text: string;
    reason: string;
    signal?: AbortSignal;
  }): Promise<void> {
    await assertPublicHost('api.telegram.org');
    const url = `https://api.telegram.org/bot${tg.botToken}/sendMessage`;
    const bodyText = `[${ALERT_SEVERITY_LABELS[input.severity]}] ${redactDiagnostic(input.text)}${input.reason ? `\n（备用通道：${input.reason}）` : ''}`.slice(0, 3800);
    const reqSignal = input.signal ? anySignal([input.signal], FALLBACK_TIMEOUT_MS) : AbortSignal.timeout(FALLBACK_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: tg.chatId, text: bodyText, disable_web_page_preview: true }),
        redirect: 'error',
        signal: reqSignal,
      });
    } catch (failure) {
      throw new Error(sanitizeSecretsInText(failure instanceof Error ? failure.message : String(failure), [tg.botToken]));
    }
    const raw = await readBoundedText(response, MAX_RESPONSE_BYTES).catch(() => '');
    let parsed: { ok?: unknown; description?: unknown } = {};
    try { parsed = JSON.parse(raw) as typeof parsed; } catch { /* judged below */ }
    if (!response.ok || parsed.ok !== true) {
      const desc = typeof parsed.description === 'string' ? ` ${sanitizeSecretsInText(parsed.description, [tg.botToken]).slice(0, 80)}` : '';
      throw new Error(`Telegram 返回 HTTP ${response.status}${desc}`);
    }
  }

  async function sendWebhook(wh: StoredWebhook, input: {
    severity: AlertSeverity;
    title: string;
    text: string;
    reason: string;
    at: number;
    signal?: AbortSignal;
  }): Promise<void> {
    const validated = validateFallbackWebhookUrl(wh.url);
    await assertPublicHost(validated.hostname);
    const { headers, body } = buildWebhookPayload(validated, wh.secret, {
      severity: input.severity,
      title: redactDiagnostic(input.title),
      text: redactDiagnostic(input.text),
      reason: input.reason,
      at: input.at,
    });
    const whSecrets = collectWebhookSecrets(wh);
    const reqSignal = input.signal ? anySignal([input.signal], FALLBACK_TIMEOUT_MS) : AbortSignal.timeout(FALLBACK_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetchImpl(validated.toString(), {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: reqSignal,
      });
    } catch (failure) {
      throw new Error(sanitizeSecretsInText(failure instanceof Error ? failure.message : String(failure), whSecrets));
    }
    let raw: string;
    try {
      raw = await readBoundedText(response, MAX_RESPONSE_BYTES);
    } catch (failure) {
      if (!response.ok) {
        throw new Error(`备用 Webhook（${validated.hostname}）返回 HTTP ${response.status}`);
      }
      throw new Error(
        `备用 Webhook（${validated.hostname}）读取响应体失败：${sanitizeSecretsInText(failure instanceof Error ? failure.message : String(failure), whSecrets).slice(0, 120)}`,
      );
    }
    if (!response.ok) {
      throw new Error(`备用 Webhook（${validated.hostname}）返回 HTTP ${response.status}`);
    }
    // 飞书/Lark/钉钉/企业微信等返回 HTTP 200 时强制要求合法 JSON 对象且整数业务码 === 0（fail-closed，防止网关 HTML/空体/截断误判送达）。
    const host = validated.hostname.toLowerCase();
    if (host === 'open.feishu.cn' || host === 'open.larksuite.com' || host === 'oapi.dingtalk.com' || host === 'qyapi.weixin.qq.com') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`备用 Webhook（${host}）返回非 JSON 响应体`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`备用 Webhook（${host}）返回异常 JSON 结构`);
      }
      const obj = parsed as { code?: unknown; StatusCode?: unknown; errcode?: unknown; msg?: unknown; errmsg?: unknown };
      const biz = obj.code ?? obj.StatusCode ?? obj.errcode;
      if (typeof biz !== 'number' || !Number.isInteger(biz) || biz !== 0) {
        const msg = typeof obj.msg === 'string' ? obj.msg : typeof obj.errmsg === 'string' ? obj.errmsg : '';
        throw new Error(`备用 Webhook（${host}）返回业务码 ${biz === undefined ? '缺失' : String(biz)}${msg ? ` ${sanitizeSecretsInText(msg, whSecrets).slice(0, 80)}` : ''}`);
      }
    }
  }

  async function testChannel(body: unknown, signal?: AbortSignal): Promise<{ ok: true; channel: 'telegram' | 'webhook'; at: number; fallback: AlertFallbackView }> {
    syncFromDisk();
    if (loadError) throw new ContractError(409, 'fallback_file_invalid', loadError);
    const { channel } = exactKeys(body, ['channel']);
    if (channel !== 'telegram' && channel !== 'webhook') {
      throw new ContractError(400, 'fallback_channel', 'channel 须为 telegram 或 webhook');
    }
    const at = now();
    if (lastTestAt > 0 && at - lastTestAt < TEST_COOLDOWN_MS) {
      const waitSec = Math.ceil((TEST_COOLDOWN_MS - (at - lastTestAt)) / 1000);
      throw new ContractError(429, 'fallback_test_cooldown', `测试过于频繁，请 ${waitSec} 秒后再试`);
    }
    const snapshotSecrets = secretsOf(stored);
    if (channel === 'telegram') {
      const tg = stored?.telegram;
      if (!tg) throw new ContractError(400, 'fallback_not_configured', '尚未配置 Telegram 备用通道');
      lastTestAt = at;
      try {
        await sendTelegram(tg, {
          severity: 'P2',
          title: '备用告警通道连接测试',
          text: '【备用告警通道测试】Telegram 备用通道连通正常，仅在 P0 告警或主通道故障/限流时兜底发送。',
          reason: '手动连接测试',
          signal,
        });
        tgLastSentAt = now();
        tgLastError = null;
        log('备用告警通道测试成功：Telegram');
        return { ok: true, channel, at: tgLastSentAt, fallback: view() };
      } catch (failure) {
        const msg = sanitizeSecretsInText(failure instanceof Error ? failure.message : String(failure), snapshotSecrets);
        tgLastError = msg;
        log(`备用告警通道测试失败（Telegram）：${msg}`);
        throw new ContractError(502, 'fallback_send_failed', `Telegram 测试发送失败：${msg}`);
      }
    }
    const wh = stored?.webhook;
    if (!wh) throw new ContractError(400, 'fallback_not_configured', '尚未配置自定义 HTTPS Webhook 备用通道');
    lastTestAt = at;
    try {
      await sendWebhook(wh, {
        severity: 'P2',
        title: '备用告警通道连接测试',
        text: '【备用告警通道测试】自定义 HTTPS Webhook 备用通道连通正常，仅在 P0 告警或主通道故障/限流时兜底发送。',
        reason: '手动连接测试',
        at,
        signal,
      });
      whLastSentAt = now();
      whLastError = null;
      log(`备用告警通道测试成功：Webhook（${maskWebhookUrl(wh.url)}）`);
      return { ok: true, channel, at: whLastSentAt, fallback: view() };
    } catch (failure) {
      const msg = sanitizeSecretsInText(failure instanceof Error ? failure.message : String(failure), snapshotSecrets);
      whLastError = msg;
      log(`备用告警通道测试失败（Webhook）：${msg}`);
      throw new ContractError(502, 'fallback_send_failed', `Webhook 测试发送失败：${msg}`);
    }
  }

  function shouldDispatch(context: {
    severity: AlertSeverity;
    primaryConfigured: boolean;
    primaryConsecutiveFailures: number;
    primaryRateLimited: boolean;
  }): { send: boolean; reason: string } {
    syncFromDisk();
    if (!stored || loadError) return { send: false, reason: '' };
    const hasEnabled = Boolean(stored.telegram?.enabled) || Boolean(stored.webhook?.enabled);
    if (!hasEnabled) return { send: false, reason: '' };
    if (context.severity === 'P0' && stored.triggerOnP0) {
      return { send: true, reason: context.primaryConfigured ? 'P0 紧急告警双通道同步兜底' : '主通道未配置，P0 告警由备用通道送达' };
    }
    if (stored.triggerOnPrimaryFailure) {
      if (!context.primaryConfigured) return { send: true, reason: '主飞书通道未配置' };
      if (context.primaryRateLimited) return { send: true, reason: '主飞书通道触发限流退避' };
      if (context.primaryConsecutiveFailures >= stored.failureThreshold) {
        return { send: true, reason: `主飞书通道已连续失败 ${context.primaryConsecutiveFailures} 次` };
      }
    }
    return { send: false, reason: '' };
  }

  async function dispatch(input: {
    severity: AlertSeverity;
    title: string;
    text: string;
    reason: string;
    at?: number;
  }): Promise<{ delivered: boolean; channels: ('telegram' | 'webhook')[] }> {
    syncFromDisk();
    if (!stored || loadError) return { delivered: false, channels: [] };
    const cfg = stored;
    const at = input.at ?? now();
    const secrets = secretsOf(cfg);
    const deliveredChannels: ('telegram' | 'webhook')[] = [];

    const tasks: Promise<void>[] = [];
    if (cfg.telegram?.enabled) {
      const tg = cfg.telegram;
      tasks.push(
        sendTelegram(tg, { severity: input.severity, title: input.title, text: input.text, reason: input.reason })
          .then(() => {
            tgLastSentAt = now();
            tgLastError = null;
            deliveredChannels.push('telegram');
          })
          .catch(failure => {
            const msg = sanitizeSecretsInText(failure instanceof Error ? failure.message : String(failure), secrets);
            tgLastError = msg;
            log(`备用告警通道发送失败（Telegram）：${msg}`);
          }),
      );
    }
    if (cfg.webhook?.enabled) {
      const wh = cfg.webhook;
      tasks.push(
        sendWebhook(wh, { severity: input.severity, title: input.title, text: input.text, reason: input.reason, at })
          .then(() => {
            whLastSentAt = now();
            whLastError = null;
            deliveredChannels.push('webhook');
          })
          .catch(failure => {
            const msg = sanitizeSecretsInText(failure instanceof Error ? failure.message : String(failure), secrets);
            whLastError = msg;
            log(`备用告警通道发送失败（Webhook）：${msg}`);
          }),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);
    return { delivered: deliveredChannels.length > 0, channels: deliveredChannels };
  }

  return {
    view,
    save,
    remove,
    test: testChannel,
    shouldDispatch,
    dispatch,
    close: (): void => { clearMemory(); },
  };
}

export type AlertFallback = ReturnType<typeof openAlertFallback>;

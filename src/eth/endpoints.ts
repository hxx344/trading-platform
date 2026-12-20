// 以太坊主网公共端点常量、URL/IPC 校验与错误脱敏（零外部运行时依赖）。
import { isIP } from 'node:net';

const PRIVATE_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale (RFC 6598)
  if (a === 169 && b === 254) return true; // link-local / cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function parseIpv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0 && text.slice(lastColon + 1).includes('.')) {
    const v4 = text.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    text = `${text.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(':');
    const out: number[] = [];
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
      out.push(Number.parseInt(s, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const g = parseIpv6Groups(ip);
  if (!g) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const allFirstSixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (allFirstSixZero) return true; // ::/128, ::1/128, deprecated IPv4-compatible ::/96
  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateOrReservedIpv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }
  // NAT64 well-known prefix 64:ff9b::/96 & local-use 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIpv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
    }
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes AWS IPv6 IMDS fd00:ec2::254)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

const BLOCKED_BUILDER_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.lan',
  '.corp',
  '.intranet',
  '.metadata.goog',
] as const;

function isBlockedBuilderHostname(hostname: string): boolean {
  const lowerHost = hostname.toLowerCase();
  if (!lowerHost) return true;
  if (lowerHost.startsWith('[') && lowerHost.endsWith(']')) {
    const bare = lowerHost.slice(1, -1);
    return isIP(bare) !== 6 || isPrivateOrReservedIpv6(bare);
  }
  if (lowerHost.endsWith('.')) return true;
  const ipKind = isIP(lowerHost);
  if (ipKind === 4) return isPrivateOrReservedIpv4(lowerHost);
  if (ipKind === 6) return isPrivateOrReservedIpv6(lowerHost);
  if (!lowerHost.includes('.')) return true; // single-label hostnames (localhost, metadata, internal service names)
  if (lowerHost === 'localhost' || lowerHost === 'metadata.goog') return true;
  return BLOCKED_BUILDER_SUFFIXES.some(suffix => lowerHost.endsWith(suffix));
}

/** 默认启用的 5 大以太坊主网私有 Builder / Relay（实证覆盖 >95% 主网出块）。 */
export const DEFAULT_ETH_BUILDERS = [
  'https://rpc.titanbuilder.xyz',
  'https://rpc.beaverbuild.org',
  'https://relay.flashbots.net',
  'https://rsync-builder.xyz',
  'https://rpc.buildernet.org',
] as const;

/** 可选扩展 Builder 预设（2025–2026 份额上升的新头部 Builder，可在设置页或配置按需开启）。 */
export const OPTIONAL_ETH_BUILDERS = [
  { url: 'https://rpc.quasar.win', label: 'Quasar' },
  { url: 'https://rpc.eurekabuilder.xyz', label: 'Eureka' },
  { url: 'https://flashbots.btcs.com', label: 'Builder+ (BTCS)' },
] as const;

export const DEFAULT_MEV_SHARE_SSE_URL = 'https://mev-share.flashbots.net';
export const DEFAULT_MEV_SHARE_RPC_URL = 'https://relay.flashbots.net';

/** 校验以太坊 HTTP(S) RPC URL：允许 https://，或本机/内网/Tailscale 自建节点的 http://，严禁账密或 hash。 */
export function validEthHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
  return parsed.protocol === 'http:' && PRIVATE_HOST_RE.test(parsed.hostname);
}

/** 校验以太坊 WebSocket RPC URL：允许 wss://，或本机/内网/Tailscale 自建节点的 ws://，严禁账密或 hash。 */
export function validEthWsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'wss:') return Boolean(parsed.hostname);
  return parsed.protocol === 'ws:' && PRIVATE_HOST_RE.test(parsed.hostname);
}

/** 校验私有 Builder / Relay 端点：仅允许无路径凭据、无查询参数、无账密、无 hash 的公网纯净源站 https://<host>[:port]（拦截回环/私网/云元数据 SSRF）。 */
export function validBuilderUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  if (value.includes('?') || value.includes('#')) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol !== 'https:' || !parsed.hostname) return false;
  if (isBlockedBuilderHostname(parsed.hostname)) return false;
  if (parsed.pathname !== '/' || parsed.search !== '') return false;
  const lowerValue = value.toLowerCase();
  return lowerValue === parsed.origin || lowerValue === `${parsed.origin}/`;
}

/** 校验 MEV-Share SSE URL：仅允许公网 https://（拦截私网/回环/云元数据 SSRF）或本机回环 http://（localhost / 127.0.0.1 / [::1]），严禁账密或 hash。 */
export function validSseHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname) && !isBlockedBuilderHostname(parsed.hostname);
  return parsed.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(parsed.hostname);
}

/** 校验本机 Reth / Geth IPC 路径（Unix socket 绝对路径或 Windows 命名管道）。 */
export function validIpcPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 260) return false;
  if (/[\0\r\n]/.test(trimmed)) return false;
  if (trimmed.startsWith('/')) return !trimmed.includes('..');
  if (trimmed.startsWith('\\\\.\\pipe\\')) return trimmed.length > 9;
  return false;
}

/** 将外部 RPC / Builder / WebSocket URL 脱敏为仅含主机名，防止路径 API Key 泄露。 */
export function sanitizeEndpointLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname || 'endpoint';
  } catch {
    return url.startsWith('/') || url.startsWith('\\\\.\\pipe\\') ? 'local-ipc' : 'endpoint';
  }
}

/** 脱敏错误消息中的 URL 凭据路径、API Key 与长十六进制密钥串。 */
export function sanitizeEthError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  return raw
    .replace(/https?:\/\/[^\s'"<>]+/gi, match => sanitizeEndpointLabel(match))
    .replace(/wss?:\/\/[^\s'"<>]+/gi, match => sanitizeEndpointLabel(match))
    .replace(/\b0x[0-9a-fA-F]{64}\b/g, '0x<redacted64>')
    .slice(0, 240);
}

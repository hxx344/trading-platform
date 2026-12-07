// 以太坊主网公共端点常量、URL/IPC 校验与错误脱敏（零外部运行时依赖）。

const PRIVATE_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/;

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

/** 校验私有 Builder / Relay 端点：仅允许无路径凭据、无查询参数、无账密、无 hash 的纯净源站 https://<host>[:port]。 */
export function validBuilderUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  if (value.includes('?') || value.includes('#')) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol !== 'https:' || !parsed.hostname) return false;
  if (parsed.pathname !== '/' || parsed.search !== '') return false;
  const lowerValue = value.toLowerCase();
  return lowerValue === parsed.origin || lowerValue === `${parsed.origin}/`;
}

/** 校验 MEV-Share SSE URL：仅允许 https:// 或本机回环 http://（localhost / 127.0.0.1 / [::1]），严禁账密或 hash。 */
export function validSseHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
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

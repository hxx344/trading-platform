// 页面传输链路判断（无 DOM 依赖，供 Apyx、MEV、Aster 接针的私钥/凭据录入提醒共用）。
// 仅对明文 http:// 触发提醒；本机回环（localhost、127.0.0.0/8、[::1]）与 Tailscale WireGuard 加密地址
// （IPv4 100.64.0.0/10、IPv6 fd7a:115c:a1e0::/48、MagicDNS *.ts.net）不提示明文风险。

export interface PageLocationLike {
  protocol: string;
  hostname: string;
}

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_PART_RE = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/;

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_PART_RE.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Groups(raw: string): readonly number[] | null {
  let inner = raw;
  const hasLeft = inner.startsWith('[');
  const hasRight = inner.endsWith(']');
  if (hasLeft !== hasRight) return null;
  if (hasLeft) inner = inner.slice(1, -1);
  if (!inner || !inner.includes(':') || inner.includes(':::')) return null;

  const halves = inner.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!IPV6_GROUP_RE.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** 是否为本机回环地址：localhost、127.0.0.0/8 或 ::1（含可选方括号）。 */
export function isLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === 'localhost.') return true;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return ipv4[0] === 127;
  const ipv6 = parseIpv6Groups(host);
  if (ipv6) return ipv6[7] === 1 && ipv6.slice(0, 7).every(group => group === 0);
  return false;
}

/** 是否为 Tailscale 加密隧道地址：100.64.0.0/10、fd7a:115c:a1e0::/48 或 *.ts.net。 */
export function isTailscaleHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase();
  if (!host) return false;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return ipv4[0] === 100 && ipv4[1] >= 64 && ipv4[1] <= 127;
  const ipv6 = parseIpv6Groups(host);
  if (ipv6) return ipv6[0] === 0xfd7a && ipv6[1] === 0x115c && ipv6[2] === 0xa1e0;

  const fqdn = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!fqdn || fqdn.length > 253) return false;
  const labels = fqdn.split('.');
  if (labels.length < 3) return false;
  if (labels[labels.length - 2] !== 'ts' || labels[labels.length - 1] !== 'net') return false;
  return labels.every(label => DNS_LABEL_RE.test(label));
}

/** 页面是否经未加密的远端明文 HTTP 打开（排除 https、本机回环与 Tailscale 地址）。 */
export function insecurePage(location: PageLocationLike): boolean {
  if (location.protocol.trim().toLowerCase() !== 'http:') return false;
  const host = location.hostname.trim().toLowerCase();
  if (!host) return true;
  return !isLoopbackHost(host) && !isTailscaleHost(host);
}

import { isIP } from 'node:net';

// Strip complete URL and credential tokens before truncation so partial secrets never reach a diagnostic.
export function redactDiagnostic(text: string): string {
  return text.replace(/\b(?:https?|wss?|socks(?:4a?|5h?)?):\/\/[^\s<>"'`()\[\]，。；（）]+/gi, '[URL]')
    .replace(/\botpauth:\/\/[^\s<>"'`()\[\]，。；（）]+/gi, '[OTPAUTH]')
    .replace(/\bBearer\s+(?:"[^"]*"|'[^']*'|[^\s;,)\]\uff0c\u3002\uff1b\uff09]+)/gi, 'Bearer [隐藏]')
    .replace(/\bBasic\s+(?:"[^"]*"|'[^']*'|[^\s;,)\]\uff0c\u3002\uff1b\uff09]+)/gi, 'Basic [隐藏]')
    .replace(/([?&](?:token|access_token|api_key|apikey|secret|signature|passphrase)=)[^&\s<>"'`()\[\]，。；（）]+/gi, '$1[隐藏]')
    .replace(/\btpr_[A-Za-z0-9_-]{12,}/g, '[令牌]')
    .replace(/\btps_[A-Za-z0-9_-]{12,}/g, '[令牌]')
    .replace(/\bvr-token\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;,)\]\uff0c\u3002\uff1b\uff09]+)/gi, 'vr-token=[隐藏]')
    .replace(/\bvr-ll-token(?:-0x[0-9a-f]{40})?\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;,)\]\uff0c\u3002\uff1b\uff09]+)/gi, 'vr-ll-token=[隐藏]');
}

/** Free text returned by the read-only logs can contain a transport address in either IP family. */
export function redactClientAddresses(text: string): string {
  // Accept the brackets of a socket address, the scope of a link-local address and punctuation around log text.
  const ipv6 = text.replace(/\[?[a-f\d:.]+(?:%[\w.-]+)?\]?/gi, token => {
    if (!token.includes(':')) return token;
    const trailingDot = token.endsWith('.');
    const body = token.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const bare = body.replace(/%[\w.-]+$/, '');
    if (isIP(bare) === 6) return '[IP]' + (trailingDot ? '.' : '');
    // A label may end in ':' immediately before the address.
    const colon = bare.indexOf(':');
    if (colon >= 0 && isIP(bare.slice(colon + 1)) === 6) return bare.slice(0, colon + 1) + '[IP]' + (trailingDot ? '.' : '');
    return token;
  });
  return ipv6.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, value => isIP(value) === 4 ? '[IP]' : value);
}

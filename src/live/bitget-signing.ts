// Bitget 经典账户 V2 与统一账户 V3 共用的请求签名（docs/native-spread.md《Aster 与 Bitget 场所》）。纯函数，可与官方示例对拍；
// 只拼签名原文与请求头，不发请求、不读时钟。
import { createHmac } from 'node:crypto';

export const BITGET_HOST = 'https://api.bitget.com';
export const BITGET_PRODUCT_TYPE = 'USDT-FUTURES';

export interface BitgetCredentials { apiKey: string; apiSecret: string; passphrase: string }

/** 能当请求头值原样发出的凭据：可打印 ASCII，不含空格。 */
const HEADER_VALUE = /^[\x21-\x7e]{1,512}$/;
export const bitgetCredentialsValid = (value: BitgetCredentials | null | undefined): boolean => typeof value?.apiKey === 'string' && HEADER_VALUE.test(value.apiKey)
  && typeof value.apiSecret === 'string' && HEADER_VALUE.test(value.apiSecret) && typeof value.passphrase === 'string' && HEADER_VALUE.test(value.passphrase);

/** ACCESS-SIGN = base64(HMAC-SHA256(secret, timestamp + 大写方法 + requestPath + ("?" + 查询串，没有就不拼) + 请求体))。 */
export function bitgetSign(secret: string, timestamp: string, method: string, requestPath: string, query: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}${method.toUpperCase()}${requestPath}${query ? `?${query}` : ''}${body}`).digest('base64');
}

/** V3 查询串按键名升序，经典接口保持给定顺序。跳过未给的参数；签名与实际请求用同一个串。 */
export function bitgetQuery(params: Record<string, string | undefined>, path = ''): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) if (value !== undefined) search.append(name, value);
  if (path.startsWith('/api/v3/')) search.sort();
  return search.toString();
}

export interface BitgetSignInput { timestamp: string; method: 'GET' | 'POST'; requestPath: string; query?: string; body?: string }

/** 私有接口的请求头；ACCESS-TIMESTAMP 是毫秒时间戳。凭据不能当请求头发出时抛错（不带凭据内容）。 */
export function bitgetHeaders(credentials: BitgetCredentials, { timestamp, method, requestPath, query = '', body = '' }: BitgetSignInput): Record<string, string> {
  if (!bitgetCredentialsValid(credentials)) throw new Error('Bitget 凭据格式无效');
  if (!/^\d{13}$/.test(timestamp)) throw new Error('Bitget 签名时间戳无效');
  return {
    'ACCESS-KEY': credentials.apiKey,
    'ACCESS-SIGN': bitgetSign(credentials.apiSecret, timestamp, method, requestPath, query, body),
    'ACCESS-TIMESTAMP': timestamp,
    'ACCESS-PASSPHRASE': credentials.passphrase,
    'Content-Type': 'application/json',
    locale: 'en-US',
  };
}

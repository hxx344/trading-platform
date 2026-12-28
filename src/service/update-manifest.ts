// Verified release metadata shared by the unprivileged control process and the independent root installer.
import { createPublicKey, verify } from 'node:crypto';
import { RELEASE_REPO } from './update-handoff.ts';

export const RELEASE_BASE = `https://github.com/${RELEASE_REPO}/releases`;
export const RELEASE_PUBLIC_KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVkaGwObWWyj9ZEacgtbVw5P/bsgi4lz4zTBMuPI8nNN3h9nQ8IWdHwS0thFPiixHvrGjHh0Tc0Pi0oD1c34g2g==';
// P-256 的 DER 签名不超过 72 字节，显式拒绝验证器可能忽略的尾部数据，与 shell 入口保持一致。
export const RELEASE_SIGNATURE_MAX_BYTES = 72;
export const RELEASE_MANIFEST_MAX_BYTES = 1_048_576;
export const RELEASE_SIGNATURE_DOWNLOAD_MAX_BYTES = 4_096;

function parseChecksums(body: string): Map<string, string> {
  if (body.includes('\0')) throw new Error('SHA256SUMS 含非法字符');
  const lines = body.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const hashes = new Map<string, string>();
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) [ *]([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(line);
    if (!match || hashes.has(match[2])) throw new Error('SHA256SUMS 条目格式无效或文件名重复');
    hashes.set(match[2], match[1]);
  }
  return hashes;
}

/** Reject ambiguous entries even if they occur after the file we need. */
export function checksumOf(sums: string, name: string): string | null {
  if (sums.includes('\0')) throw new Error('SHA256SUMS 含非法字符');
  const newline = sums.indexOf('\n');
  const body = sums.startsWith('# ') ? (newline === -1 ? '' : sums.slice(newline + 1)) : sums;
  return parseChecksums(body).get(name) ?? null;
}

export function verifyRelease(sums: Buffer, signature: Buffer, version: string, publicKey = RELEASE_PUBLIC_KEY): Map<string, string> {
  if (signature.length > RELEASE_SIGNATURE_MAX_BYTES) {
    throw new Error(`${version} 的 SHA256SUMS 发布签名长度异常`);
  }
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      || !verify('sha256', sums, { key, dsaEncoding: 'der' }, signature)) {
    throw new Error(`${version} 的 SHA256SUMS 签名校验失败`);
  }
  if (sums.includes(0)) throw new Error('SHA256SUMS 含非法字符');
  const text = sums.toString('utf8');
  const newline = text.indexOf('\n');
  if (newline === -1) throw new Error('SHA256SUMS 缺少版本');
  const header = text.slice(0, newline);
  const prefix = `# ${RELEASE_REPO} ${version} `;
  if (!header.startsWith(prefix) || !/^[0-9a-f]{40}$/.test(header.slice(prefix.length))) {
    throw new Error(`SHA256SUMS 的仓库、版本或提交与目标 ${version} 不符`);
  }
  const hashes = parseChecksums(text.slice(newline + 1));
  const expected = hashes.get('install.sh');
  if (!expected || !hashes.get('trading-platform.tar.gz')) throw new Error(`${version} 的 SHA256SUMS 缺少 install.sh 或 trading-platform.tar.gz`);
  return hashes;
}

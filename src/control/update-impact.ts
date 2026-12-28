// An advisory comparison of public, root-installed files. No systemctl, private config or update hand-off.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { anySignal } from '../any-signal.mjs';
import { readBounded } from '../service/handoff-file.ts';
import { isVersion } from '../service/update-legacy.ts';
import { RELEASE_BASE, RELEASE_MANIFEST_MAX_BYTES, RELEASE_SIGNATURE_DOWNLOAD_MAX_BYTES, verifyRelease } from '../service/update-manifest.ts';
import type { UpdateFetch } from '../service/update.ts';
import type { UpdateImpact, UpdateService } from '../service/update-types.ts';

const names = ['executor', 'market', 'dex', 'control'] as const;
const validHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
// install.sh compares the files byte-for-byte. Extra spaces or a missing LF must not match.
function installedHash(path: string): string | undefined {
  const raw = readBounded(path, 65);
  return raw && /^[a-f0-9]{64}\n$/.test(raw) ? raw.slice(0, 64) : undefined;
}
type Components = Record<UpdateService, { code: string; unit: string }>;
type Target = { services: Components; installer: string } | { error: 'unavailable' | 'unsupported' | 'unverified' };

async function download(fetchImpl: UpdateFetch, url: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetchImpl(url, { headers: { 'user-agent': 'trading-platform-updater' }, redirect: 'manual', signal });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      const next = location && URL.parse(location, url);
      if (response.status < 300 || response.status >= 400 || !next || next.protocol !== 'https:' || next.username || next.password ||
          next.port || !(next.hostname === 'github.com' || next.hostname.endsWith('.githubusercontent.com'))) break;
      url = next.href;
      continue;
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > limit) throw new Error('更新预览附件过大');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
  }
  throw new Error('无法读取更新预览附件');
}

async function loadTarget(version: string, fetchImpl: UpdateFetch, signal: AbortSignal, publicKey?: string): Promise<Target> {
  const base = `${RELEASE_BASE}/download/${version}/`;
  const [sums, signature] = await Promise.all([
    download(fetchImpl, base + 'SHA256SUMS', RELEASE_MANIFEST_MAX_BYTES, signal),
    download(fetchImpl, base + 'SHA256SUMS.sig', RELEASE_SIGNATURE_DOWNLOAD_MAX_BYTES, signal),
  ]);
  let hashes: Map<string, string>;
  try { hashes = verifyRelease(sums, signature, version, publicKey); }
  catch { return { error: 'unverified' }; }
  const expected = hashes.get('components.json');
  if (!expected) return { error: 'unsupported' };
  const bytes = await download(fetchImpl, base + 'components.json', 4096, signal);
  if (hash(bytes) !== expected) return { error: 'unverified' };
  try {
    const data = JSON.parse(bytes.toString('utf8'));
    if (data.schema !== 1 || data.version !== version ||
        !names.every(name => validHash(data.services?.[name]?.code) && validHash(data.services?.[name]?.unit))) return { error: 'unverified' };
    return { services: data.services, installer: hashes.get('install.sh')! };
  } catch { return { error: 'unverified' }; }
}

function compare(root: string, target: Target): UpdateImpact {
  const services: UpdateImpact['services'] = { executor: 'unknown', market: 'unknown', dex: 'unknown', control: 'unknown' };
  if ('error' in target) return { services, reason: target.error };
  const releases = dirname(root), app = dirname(releases);
  let installer: string | undefined;
  try {
    if (basename(releases) !== 'releases' || realpathSync(join(app, 'current')) !== root) return { services, reason: 'local' };
    installer = installedHash(join(root, '.installer-sha256'));
  } catch { return { services, reason: 'local' }; }
  for (const name of names) {
    try {
      const link = join(app, name);
      const stat = lstatSync(link, { throwIfNoEntry: false });
      if (!stat && name === 'dex') { services.dex = 'unlinked'; continue; }
      if (!stat?.isSymbolicLink()) continue;
      // Unchanged code can stay pinned to an older release. Units always come from current.
      const pin = realpathSync(link);
      if (dirname(pin) !== releases) continue;
      const file = `.${name}-sha256`;
      const code = installedHash(join(pin, file));
      if (!code || code !== installedHash(join(root, file))) continue;
      const unit = name === 'executor' ? 'trading-platform.service' : `trading-platform-${name}.service`;
      const template = readBounded(join(root, 'deploy', unit), 64 * 1024);
      if (!template) continue;
      if (code !== target.services[name].code || hash(template) !== target.services[name].unit ||
          lstatSync(join(app, `.restarting-${name}`), { throwIfNoEntry: false })) services[name] = 'restart';
      else if (installer === target.installer) services[name] = name === 'control' ? 'reload' : 'keep';
    } catch { /* An unreadable pin is not evidence of an unchanged service. */ }
  }
  if (names.some(name => services[name] === 'unknown')) {
    return { services, reason: validHash(installer) && installer !== target.installer ? 'installer' : 'local' };
  }
  return { services };
}

/** Coalesce signed release reads only. Compare the live installation afresh for each request. */
export function createImpactPreview(fetchImpl: UpdateFetch = fetch, publicKey?: string) {
  const stop = new AbortController();
  let cached: { version: string; expires: number; target: Promise<Target> } | undefined;
  return {
    abort() { stop.abort(); },
    async read(root: string, version: string): Promise<UpdateImpact> {
      if (!isVersion(version)) throw new Error('无效版本');
      if (!cached || cached.version !== version || cached.expires <= Date.now()) {
        const target = loadTarget(version, fetchImpl, anySignal([stop.signal], 10_000), publicKey)
          .catch((): Target => ({ error: 'unavailable' }));
        cached = { version, expires: Infinity, target };
        void target.then(result => {
          if (cached?.target === target && 'error' in result) cached.expires = Date.now() + 3_000;
        });
      }
      return compare(root, await cached.target);
    },
  };
}

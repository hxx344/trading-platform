// 本地只取回服务端已封口的数据，既不发送 API 令牌也不访问交易所。
import { createHash } from 'node:crypto';
import { get } from 'node:http';
import { existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PORT, tailAddress } from './reference-capture.ts';
import { SEGMENT, readSegment } from './reference-spool.ts';

function request(host: string, path: string) {
  return new Promise<Buffer>((resolve, reject) => {
    const req = get({ host, port: PORT, path, agent: false, headers: { 'X-XYZ-Lab': '1' }, signal: AbortSignal.timeout(15_000) }, res => {
      if (res.statusCode !== 200) { res.destroy(); reject(Error('服务器未提供分片')); return; }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('error', reject);
      res.on('data', (block: Buffer) => {
        bytes += block.length;
        if (bytes > 4 * 1024 * 1024) { res.destroy(Error('分片超限')); return; }
        chunks.push(block);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
  });
}

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

export async function sync(host: string, root: string, read = request) {
  if (!tailAddress(host)) throw Error('需要指定服务器的 Tailscale IPv4');
  const storage = join(root, digest(host));
  mkdirSync(storage, { recursive: true });
  const initial = lstatSync(storage);
  function verifyDirectory() {
    const now = lstatSync(storage);
    if (!now.isDirectory() || now.dev !== initial.dev || now.ino !== initial.ino) throw Error('本地缓存目录异常');
  }
  verifyDirectory();
  const index = JSON.parse((await read(host, '/v1/index')).toString('utf8'));
  if (!Number.isSafeInteger(index.version) || index.version < 1 || !Number.isSafeInteger(index.at)
    || !Array.isArray(index.files) || index.files.length > 4096 || typeof index.truncated !== 'boolean'
    || !index.files.every((s: unknown, i: number) => typeof s === 'string' && SEGMENT.exec(s)?.[0] === s
      && (!i || index.files[i - 1] < s))) throw Error('服务器清单无效');
  let received = 0, reused = 0;
  const end = Date.now() + 240_000;
  for (const name of index.files as string[]) {
    const file = join(storage, name);
    if (existsSync(file)) { readSegment(storage, name); reused++; continue; }
    if (Date.now() >= end) break;
    const bytes = await read(host, '/v1/segments/' + name);
    if (digest(bytes) !== SEGMENT.exec(name)![3]) throw Error('分片摘要错误');
    const text = gunzipSync(bytes, { maxOutputLength: 3 * 1024 * 1024 }).toString('utf8');
    if (!text.endsWith('\n') || !text.trim()) throw Error('分片未封口');
    for (const line of text.trimEnd().split('\n')) {
      const row = JSON.parse(line);
      if (!Number.isSafeInteger(row.version) || !Number.isSafeInteger(row.observedAt)
        || !['sample', 'gap', 'fill', 'order', 'connect', 'disconnect'].includes(row.kind)) throw Error('无效事件');
    }
    verifyDirectory();
    const part = file + '.' + process.pid + '.part';
    writeFileSync(part, bytes, { flag: 'wx', mode: 0o600, flush: true });
    verifyDirectory();
    renameSync(part, file);
    received++;
  }
  return { storage, serverAt: index.at, version: index.version, received, reused, truncated: index.truncated,
    remaining: index.files.length - received - reused, latest: index.files.at(-1) ?? null };
}

if (import.meta.main) {
  try {
    const result = await sync(process.argv[2], join(homedir(), '.cache/xyz-io-lab/sources'));
    console.log(JSON.stringify(result));
    if (result.remaining || result.truncated || !result.latest) process.exitCode = 2;
  } catch { console.error('未完成取回，请核实采集服务、指定设备和本地缓存'); process.exitCode = 1; }
}

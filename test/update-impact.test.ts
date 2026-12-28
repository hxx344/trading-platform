import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createImpactPreview } from '../src/control/update-impact.ts';
import { RELEASE_BASE } from '../src/service/update-manifest.ts';
import type { UpdateService } from '../src/service/update-types.ts';

const names = ['executor', 'market', 'dex', 'control'] as const;
const version = 'v1.9.0';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const unchanged = { executor: 'keep', market: 'keep', dex: 'keep', control: 'reload' };
const unknown = { executor: 'unknown', market: 'unknown', dex: 'unknown', control: 'unknown' };

function install(t: TestContext) {
  const app = realpathSync(mkdtempSync(join(tmpdir(), 'tp-impact-')));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const root = join(app, 'releases', 'current-release'), old = join(app, 'releases', 'older-code');
  mkdirSync(join(root, 'deploy'), { recursive: true });
  mkdirSync(old);
  symlinkSync(root, join(app, 'current'), 'junction');
  writeFileSync(join(root, '.installer-sha256'), sha('installer') + '\n');
  const services = {} as Record<UpdateService, { code: string; unit: string }>;
  for (const name of names) {
    const unit = name === 'executor' ? 'trading-platform.service' : `trading-platform-${name}.service`;
    const template = `[Unit]\nDescription=${name}\n`;
    writeFileSync(join(root, 'deploy', unit), template);
    for (const dir of [root, old]) writeFileSync(join(dir, `.${name}-sha256`), sha(name) + '\n');
    symlinkSync(old, join(app, name), 'junction');
    services[name] = { code: sha(name), unit: sha(template) };
  }
  return { app, root, old, meta: { schema: 1, version, services } };
}

function signed(meta: unknown, tag = version) {
  const json = JSON.stringify(meta);
  const sums = `# hxx344/trading-platform ${tag} ${'a'.repeat(40)}\n${sha('installer')}  install.sh\n${sha('pkg')}  trading-platform.tar.gz\n` +
    (meta ? `${sha(json)}  components.json\n` : '');
  return { SHA256SUMS: sums, 'SHA256SUMS.sig': sign('sha256', Buffer.from(sums), privateKey), 'components.json': json };
}

function fixture(assets: ReturnType<typeof signed>) {
  const calls: string[] = [];
  const preview = createImpactPreview(async (url, init) => {
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal);
    const name = url.slice(url.lastIndexOf('/') + 1) as keyof typeof assets;
    calls.push(name);
    assert.equal(url, `${RELEASE_BASE}/download/${version}/${name}`);
    return new Response(assets[name]);
  }, key);
  return { preview, calls };
}

test('跨版本预览按当前包的单元和实际程序指针比较，每项独立重启，控制面可仅重载页面', async t => {
  const { root, meta } = install(t);
  for (const name of names) {
    for (const field of ['code', 'unit'] as const) {
      const target = structuredClone(meta);
      target.services[name][field] = sha('changed');
      const { preview } = fixture(signed(target));
      assert.deepEqual(await preview.read(root, version), { services: { ...unchanged, [name]: 'restart' } });
    }
  }
  meta.services.executor.code = meta.services.dex.unit = sha('both');
  assert.deepEqual((await fixture(signed(meta)).preview.read(root, version)).services, { ...unchanged, dex: 'restart', executor: 'restart' });
});

test('合并并发附件请求，每次重读本机状态，缺失、未完成的重启和安装器变更不判继续运行', async t => {
  const { app, root, old, meta } = install(t);
  const { preview, calls } = fixture(signed(meta));
  const read = () => preview.read(root, version);
  assert.deepEqual(await Promise.all([read(), read()]), [{ services: unchanged }, { services: unchanged }]);
  writeFileSync(join(app, '.restarting-executor'), '');
  writeFileSync(join(old, '.market-sha256'), sha('out of sync') + '\n');
  unlinkSync(join(app, 'dex'));
  assert.deepEqual(await read(), { services: { ...unchanged, executor: 'restart', market: 'unknown', dex: 'unlinked' }, reason: 'local' });
  writeFileSync(join(root, '.installer-sha256'), sha('previous installer') + '\n');
  assert.deepEqual(await read(), { services: { ...unknown, executor: 'restart', dex: 'unlinked' }, reason: 'installer' });
  assert.deepEqual(calls, ['SHA256SUMS', 'SHA256SUMS.sig', 'components.json']);
  await assert.rejects(preview.read(root, '../other'), /无效版本/);
});

test('本机摘要必须和安装器逐字节比较一致，缺换行、多空格和额外换行均为未知', async t => {
  const { root, old, meta } = install(t);
  const { preview } = fixture(signed(meta));
  for (const suffix of ['', ' ', '\n\n']) {
    writeFileSync(join(old, '.executor-sha256'), sha('executor') + suffix);
    assert.deepEqual(await preview.read(root, version), { services: { ...unchanged, executor: 'unknown' }, reason: 'local' });
  }
  writeFileSync(join(root, '.installer-sha256'), sha('installer'));
  assert.deepEqual(await preview.read(root, version), { services: unknown, reason: 'local' });
});

test('预览拒绝错误签名、版本、错配或畸形附件，旧版缺清单与响应超限显式降级', async t => {
  const { root, meta } = install(t);
  const assets = signed(meta);
  for (const [input, reason, downloads] of [
    [{ ...assets, 'SHA256SUMS.sig': Buffer.from('x') }, 'unverified', 2],
    [signed(meta, 'v1.8.9'), 'unverified', 2],
    [signed(null), 'unsupported', 2],
    [{ ...assets, 'components.json': '{}' }, 'unverified', 3],
    [signed({ ...meta, version: 'v1.8.9' }), 'unverified', 3],
    [signed({ ...meta, services: {} }), 'unverified', 3],
    [signed({ ...meta, padding: 'x'.repeat(4096) }), 'unavailable', 3],
    [{ ...assets, SHA256SUMS: 'x'.repeat(1_048_577) }, 'unavailable', 2],
  ] as const) {
    const { preview, calls } = fixture(input);
    assert.deepEqual(await preview.read(root, version), { services: unknown, reason });
    assert.equal(calls.length, downloads);
  }
});

test('拒绝非发布域的附件重定向，终止控制面时取消预览', async t => {
  const { root } = install(t);
  let requests = 0;
  const bad = createImpactPreview(async () => {
    requests++;
    return Response.redirect('https://invalid.example/', 302);
  });
  assert.equal((await bad.read(root, version)).reason, 'unavailable');
  assert.equal(requests, 2);
  const slow = createImpactPreview(async (_url, init) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(new Error('stop')), { once: true });
  }));
  const pending = slow.read(root, version);
  slow.abort();
  assert.equal((await pending).reason, 'unavailable');
});

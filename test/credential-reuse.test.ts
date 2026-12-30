// 跨模块兼容 API 复用配置管理单测（白名单、二次确认、0600 落盘零密钥、L207 篡改/删档降级与资产回退修订号）。
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import {
  CREDENTIAL_REUSE_FILE,
  createCredentialReuseManager,
  hashGateUid,
  maskCredentialIdentity,
  type BitgetReuseCredential,
  type GateReuseCredential,
  type HyperliquidReuseAddress,
} from '../src/service/credential-reuse.ts';

const IS_WIN = process.platform === 'win32';

function makeDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'tp-cred-reuse-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test('默认绑定、脱敏标识与候选排序：总览默认 auto（CrossEx → 资产只读），资产账本默认关闭', t => {
  const dir = makeDir(t);
  const crossCred: GateReuseCredential = {
    apiKey: 'gate-crossex-secret-key-9988',
    apiSecret: 'gate-crossex-super-secret-0011',
    uid: '1234567890',
    revision: 'cx-rev-1',
  };
  const assetCred: GateReuseCredential = {
    apiKey: 'gate-asset-ro-key-1122',
    apiSecret: 'gate-asset-ro-secret-3344',
    uid: '1234567890',
    revision: 'ag-rev-1',
  };

  const mgr = createCredentialReuseManager({
    dir,
    providers: {
      crossex: () => crossCred,
      assetGate: () => assetCred,
      assetOwnConfigured: () => ({ gate: true, hyperliquid: false }),
    },
  });

  assert.equal(maskCredentialIdentity('0x1234567890abcdef1234567890abcdef12345678'), '0x1234…5678');
  assert.equal(maskCredentialIdentity('1234567890'), '1234…7890');
  assert.equal(maskCredentialIdentity('123456'), '***3456');
  assert.equal(maskCredentialIdentity(''), null);
  assert.equal(hashGateUid('1234567890')?.length, 64);
  assert.equal(hashGateUid('   '), null);

  const view = mgr.view();
  assert.equal(view.configError, null);
  assert.equal(view.updatedAt, null);
  const ovGate = view.consumers.find(c => c.id === 'overview:gate')!;
  const ovCx = view.consumers.find(c => c.id === 'overview:gate-crossex')!;
  const asGate = view.consumers.find(c => c.id === 'asset:gate')!;
  const asHl = view.consumers.find(c => c.id === 'asset:hyperliquid')!;
  assert.equal(ovGate.selectedChoice, 'auto');
  assert.equal(ovGate.effectiveProviderId, 'crossex');
  assert.equal(ovGate.active, true);
  assert.equal(ovCx.selectedChoice, 'auto');
  assert.equal(ovCx.effectiveProviderId, 'crossex');
  assert.equal(asGate.selectedChoice, 'off');
  assert.equal(asGate.ownConfigured, true);
  assert.equal(asGate.active, false);
  assert.equal(asHl.selectedChoice, 'off');
  assert.equal(asHl.active, false);

  const candidates = mgr.resolveGateCandidates('overview:gate');
  assert.deepEqual(candidates.map(c => c.sourceId), ['crossex', 'asset:gate']);
  assert.equal(candidates[0]!.revision, 'crossex:cx-rev-1');
  assert.equal(candidates[1]!.revision, 'asset:gate:ag-rev-1');
  assert.equal(mgr.assetFallback().gate(), null);
  assert.equal(mgr.assetFallback().hyperliquid(), null);
});

test('静态白名单与二次确认：拒绝非法目标/跨策略写密钥，asset:gate 须显式 confirmTradeKeyRead: true', t => {
  const dir = makeDir(t);
  let changeCount = 0;
  let clock = Date.UTC(2026, 11, 18, 12, 0, 0);
  const mgr = createCredentialReuseManager({
    dir,
    now: () => clock,
    onChange: () => { changeCount += 1; },
    providers: {
      crossex: () => ({
        apiKey: 'KEY_SHOULD_NEVER_BE_PERSISTED_1234',
        apiSecret: 'SECRET_SHOULD_NEVER_BE_PERSISTED_5678',
        uid: '9988776655',
        revision: 'cx-1',
      }),
      nativeGate: () => ({
        apiKey: 'NATIVE_KEY_NEVER_PERSIST_9999',
        apiSecret: 'NATIVE_SEC_NEVER_PERSIST_0000',
        uid: '4433221100',
        revision: 'ng-1',
      }),
    },
  });

  // 1. 非法目标或不在白名单的来源全部 400
  assert.throws(
    () => mgr.update({ bindings: {} }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_reuse_binding',
  );
  assert.throws(
    () => mgr.update({ bindings: { 'crossex:write': 'native-spread:gate' } }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_reuse_binding',
  );
  assert.throws(
    () => mgr.update({ bindings: { 'overview:gate': 'native-spread:hyperliquid' } }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_reuse_binding',
  );
  assert.throws(
    () => mgr.update({ bindings: { 'asset:gate': 'asset:gate' } }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_reuse_binding',
  );
  assert.throws(
    () => mgr.update({ bindings: { 'asset:hyperliquid': 'crossex' } }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_reuse_binding',
  );
  assert.throws(
    () => mgr.update({ bindings: { 'overview:gate': 'crossex' }, confirmTradeKeyRead: 'yes' as unknown as boolean }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_reuse_binding',
  );
  assert.equal(changeCount, 0);

  // 2. asset:gate 未带 confirmTradeKeyRead -> 400 confirm_required
  assert.throws(
    () => mgr.update({ bindings: { 'asset:gate': 'crossex' } }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'confirm_required',
  );
  assert.throws(
    () => mgr.update({ bindings: { 'asset:gate': 'crossex' }, confirmTradeKeyRead: false }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'confirm_required',
  );

  // 3. 显式 confirmTradeKeyRead: true 成功保存，文件零密钥、零明文 UID
  const saved = mgr.update({
    bindings: { 'overview:gate': 'crossex', 'overview:gate-crossex': 'off', 'asset:gate': 'crossex' },
    confirmTradeKeyRead: true,
  });
  assert.equal(changeCount, 1);
  assert.equal(saved.updatedAt, new Date(clock).toISOString());
  assert.equal(saved.consumers.find(c => c.id === 'asset:gate')?.active, true);
  assert.deepEqual(mgr.resolveGateCandidates('overview:gate').map(c => c.sourceId), ['crossex']);
  assert.deepEqual(mgr.resolveGateCandidates('overview:gate-crossex'), []);

  const filePath = join(dir, CREDENTIAL_REUSE_FILE);
  const raw = readFileSync(filePath, 'utf8');
  assert.doesNotMatch(raw, /KEY_SHOULD_NEVER_BE_PERSISTED|SECRET_SHOULD_NEVER_BE_PERSISTED|9988776655/);
  if (!IS_WIN) {
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
  }

  // 4. 切换 asset:gate 至另一个交易源须再次确认；关闭不须确认
  clock += 5_000;
  assert.throws(
    () => mgr.update({ bindings: { 'asset:gate': 'native-spread:gate' } }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'confirm_required',
  );
  const switched = mgr.update({ bindings: { 'asset:gate': 'native-spread:gate' }, confirmTradeKeyRead: true });
  assert.equal(switched.consumers.find(c => c.id === 'asset:gate')?.effectiveProviderId, 'native-spread:gate');

  const disabled = mgr.update({ bindings: { 'asset:gate': 'off' } });
  assert.equal(disabled.consumers.find(c => c.id === 'asset:gate')?.active, false);
});

test('L207 磁盘损坏、篡改与删档：坏文件安全降级为全部 off，删档恢复默认，重新保存可恢复', t => {
  const dir = makeDir(t);
  const filePath = join(dir, CREDENTIAL_REUSE_FILE);
  const logs: string[] = [];
  const mgr = createCredentialReuseManager({
    dir,
    log: line => logs.push(line),
    providers: {
      crossex: () => ({ apiKey: 'k1', apiSecret: 's1', uid: '10001', revision: 'r1' }),
    },
  });

  // 正常写入
  mgr.update({ bindings: { 'overview:gate': 'crossex', 'asset:gate': 'crossex' }, confirmTradeKeyRead: true });
  assert.equal(mgr.resolveGateCandidates('overview:gate').length, 1);
  assert.ok(mgr.assetFallback().gate());

  // 外部写坏 JSON -> 全部安全降级为 off 并带 configError
  writeFileSync(filePath, '{ broken json', { mode: 0o600 });
  const badJsonView = mgr.view();
  assert.ok(badJsonView.configError?.includes('JSON'));
  assert.deepEqual(mgr.resolveGateCandidates('overview:gate'), []);
  assert.equal(mgr.assetFallback().gate(), null);
  assert.ok(logs.length >= 1);

  // 外部写入非法绑定项 -> 安全降级
  writeFileSync(filePath, JSON.stringify({ version: 1, bindings: { 'overview:gate': 'evil-source' } }), { mode: 0o600 });
  const badBindView = mgr.view();
  assert.ok(badBindView.configError?.includes('不受支持的绑定项'));
  assert.deepEqual(mgr.resolveGateCandidates('overview:gate'), []);

  // 非 Windows 额外校验：权限过宽（0644）与符号链接拒绝
  if (!IS_WIN) {
    writeFileSync(filePath, JSON.stringify({ version: 1, bindings: { 'overview:gate': 'crossex' } }), { mode: 0o600 });
    chmodSync(filePath, 0o644);
    assert.ok(mgr.view().configError?.includes('0600'));
    assert.deepEqual(mgr.resolveGateCandidates('overview:gate'), []);

    unlinkSync(filePath);
    const target = join(dir, 'other.json');
    writeFileSync(target, JSON.stringify({ version: 1, bindings: { 'overview:gate': 'crossex' } }), { mode: 0o600 });
    symlinkSync(target, filePath);
    assert.ok(mgr.view().configError?.includes('符号链接'));
    assert.deepEqual(mgr.resolveGateCandidates('overview:gate'), []);
  }

  // 删档 -> 恢复默认（overview:* 为 auto，asset:* 为 off，configError 清空）
  unlinkSync(filePath);
  const afterDelete = mgr.view();
  assert.equal(afterDelete.configError, null);
  assert.equal(afterDelete.consumers.find(c => c.id === 'overview:gate')?.selectedChoice, 'auto');
  assert.equal(afterDelete.consumers.find(c => c.id === 'asset:gate')?.selectedChoice, 'off');
  assert.equal(mgr.resolveGateCandidates('overview:gate').length, 1);

  // 从坏文件态部分保存 -> 合并基线必须为 SAFE_OFF_BINDINGS（绝不静默把 overview:gate-crossex 恢复为 auto）
  writeFileSync(filePath, 'not-json', { mode: 0o600 });
  assert.ok(mgr.view().configError);
  const partialRecovered = mgr.update({ bindings: { 'overview:gate': 'crossex' } });
  assert.equal(partialRecovered.configError, null);
  assert.equal(partialRecovered.consumers.find(c => c.id === 'overview:gate')?.selectedChoice, 'crossex');
  assert.equal(partialRecovered.consumers.find(c => c.id === 'overview:gate-crossex')?.selectedChoice, 'off');
  assert.equal(partialRecovered.consumers.find(c => c.id === 'asset:gate')?.selectedChoice, 'off');
  assert.equal(partialRecovered.consumers.find(c => c.id === 'asset:hyperliquid')?.selectedChoice, 'off');
  assert.equal(partialRecovered.consumers.find(c => c.id === 'asset:bitget')?.selectedChoice, 'off');
  const partialDisk = JSON.parse(readFileSync(filePath, 'utf8')) as { bindings: Record<string, string> };
  assert.equal('asset:bitget' in partialDisk.bindings, false);

  // 从坏文件态恢复同时开启 asset:bitget 仍须 confirmTradeKeyRead: true
  writeFileSync(filePath, 'not-json', { mode: 0o600 });
  assert.throws(
    () => mgr.update({ bindings: { 'asset:bitget': 'native-spread:bitget' } }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'confirm_required',
  );

  // 从坏文件态全量以 off 重写恢复
  writeFileSync(filePath, '{ broken', { mode: 0o600 });
  assert.ok(mgr.view().configError);
  const allOffRecovered = mgr.update({
    bindings: {
      'overview:gate': 'off',
      'overview:gate-crossex': 'off',
      'asset:gate': 'off',
      'asset:hyperliquid': 'off',
    },
  });
  assert.equal(allOffRecovered.configError, null);
  assert.deepEqual(mgr.resolveGateCandidates('overview:gate'), []);
});

test('assetFallback：仅暴露允许字段（Hyperliquid 仅公开地址无私钥）且 revision 随开关与源版本实时变化', t => {
  const dir = makeDir(t);
  let hl: HyperliquidReuseAddress | null = {
    walletAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    revision: 'hl-rev-1',
  };
  let own = { gate: false, hyperliquid: false };

  const mgr = createCredentialReuseManager({
    dir,
    providers: {
      nativeHyperliquid: () => hl,
      assetOwnConfigured: () => own,
    },
  });
  const fb = mgr.assetFallback();

  const rev0 = fb.revision();
  assert.equal(fb.hyperliquid(), null);

  mgr.update({ bindings: { 'asset:hyperliquid': 'native-spread:hyperliquid' } });
  const rev1 = fb.revision();
  assert.notEqual(rev1, rev0);
  const hlFb = fb.hyperliquid()!;
  assert.equal(hlFb.walletAddress, '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(hlFb.sourceId, 'native-spread:hyperliquid');
  assert.equal('privateKey' in hlFb, false);

  // 源地址修订号变更 -> revision 立即变化
  hl = { walletAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', revision: 'hl-rev-2' };
  const rev2 = fb.revision();
  assert.notEqual(rev2, rev1);
  assert.equal(fb.hyperliquid()?.walletAddress, '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

  // 源地址吊销 -> fallback 立即返回 null
  hl = null;
  assert.equal(fb.hyperliquid(), null);
  assert.notEqual(fb.revision(), rev2);

  // 资产账本已配置独立连接时，view() 显示 ownConfigured=true, active=false
  hl = { walletAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', revision: 'hl-rev-3' };
  own = { gate: false, hyperliquid: true };
  const view = mgr.view();
  const c = view.consumers.find(item => item.id === 'asset:hyperliquid')!;
  assert.equal(c.ownConfigured, true);
  assert.equal(c.active, false);
  assert.equal(c.effectiveProviderId, null);
});

test('Bitget 跨模块复用：白名单、confirmTradeKeyRead 二次确认、零密钥落盘、off 回滚兼容与 revision 联动', t => {
  const dir = makeDir(t);
  let bitget: BitgetReuseCredential | null = {
    apiKey: 'BITGET_TRADE_KEY_NEVER_DISK_8899',
    apiSecret: 'BITGET_TRADE_SEC_NEVER_DISK_7766',
    passphrase: 'BITGET_PASS_NEVER_DISK_5544',
    accountMode: 'uta',
    uid: '6677889900',
    revision: 'uta:6677889900:1',
    accountModeHint: '统一账户（UTA）',
  };
  let own = { gate: false, hyperliquid: false, bitget: false };

  const mgr = createCredentialReuseManager({
    dir,
    providers: {
      nativeBitget: () => bitget,
      assetOwnConfigured: () => own,
    },
  });
  const fb = mgr.assetFallback();

  // 1. 默认关闭，且白名单拒绝非 native-spread:bitget 来源
  const initial = mgr.view();
  const bgProvider = initial.providers.find(p => p.id === 'native-spread:bitget')!;
  const bgConsumer = initial.consumers.find(c => c.id === 'asset:bitget')!;
  assert.equal(bgProvider.available, true);
  assert.equal(bgProvider.exchange, 'bitget');
  assert.equal(bgProvider.maskedIdentity, '6677…9900');
  assert.equal(bgProvider.accountModeHint, '统一账户（UTA）');
  assert.equal(bgConsumer.selectedChoice, 'off');
  assert.equal(bgConsumer.requiresTradeKeyConfirm, true);
  assert.equal(fb.bitget?.(), null);

  assert.throws(
    () => mgr.update({ bindings: { 'asset:bitget': 'crossex' }, confirmTradeKeyRead: true }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_reuse_binding',
  );
  assert.throws(
    () => mgr.update({ bindings: { 'asset:bitget': 'native-spread:bitget' } }),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'confirm_required',
  );

  // 2. 确认后生效，磁盘不落任何密钥/口令/完整 UID
  const rev0 = fb.revision();
  const enabled = mgr.update({ bindings: { 'asset:bitget': 'native-spread:bitget' }, confirmTradeKeyRead: true });
  assert.equal(enabled.consumers.find(c => c.id === 'asset:bitget')?.active, true);
  assert.equal(enabled.consumers.find(c => c.id === 'asset:bitget')?.effectiveProviderId, 'native-spread:bitget');

  const filePath = join(dir, CREDENTIAL_REUSE_FILE);
  const rawEnabled = readFileSync(filePath, 'utf8');
  assert.doesNotMatch(rawEnabled, /BITGET_TRADE_KEY_NEVER_DISK|BITGET_TRADE_SEC_NEVER_DISK|BITGET_PASS_NEVER_DISK|6677889900/);
  assert.match(rawEnabled, /"asset:bitget": "native-spread:bitget"/);

  const bgFb = fb.bitget?.();
  assert.ok(bgFb);
  assert.equal(bgFb.apiKey, 'BITGET_TRADE_KEY_NEVER_DISK_8899');
  assert.equal(bgFb.passphrase, 'BITGET_PASS_NEVER_DISK_5544');
  assert.equal(bgFb.accountMode, 'uta');
  assert.equal(bgFb.uid, '6677889900');
  const rev1 = fb.revision();
  assert.notEqual(rev1, rev0);

  // 3. 源模式切换/轮换 -> revision 立即变化；独立连接优先时 view 标 ownConfigured=true & active=false
  bitget = { ...bitget, accountMode: 'classic', revision: 'classic:6677889900:2', accountModeHint: '经典账户' };
  const rev2 = fb.revision();
  assert.notEqual(rev2, rev1);
  assert.equal(fb.bitget?.()?.accountMode, 'classic');

  own = { gate: false, hyperliquid: false, bitget: true };
  const withOwn = mgr.view().consumers.find(c => c.id === 'asset:bitget')!;
  assert.equal(withOwn.ownConfigured, true);
  assert.equal(withOwn.active, false);
  assert.equal(withOwn.effectiveProviderId, null);

  // 4. 源删档 -> fallback 立即返回 null；切回 off 省略键序列化兼容 v0.433.1 回滚
  own = { gate: false, hyperliquid: false, bitget: false };
  bitget = null;
  assert.equal(fb.bitget?.(), null);
  assert.notEqual(fb.revision(), rev2);

  mgr.update({ bindings: { 'asset:bitget': 'off' } });
  const rawOff = JSON.parse(readFileSync(filePath, 'utf8')) as { bindings: Record<string, string> };
  assert.equal('asset:bitget' in rawOff.bindings, false, 'asset:bitget 为 off 时须省略键以兼容旧版无损回滚');

  // 5. 配置文件损坏安全降级为全 off
  writeFileSync(filePath, '{ broken', { mode: 0o600 });
  assert.ok(mgr.view().configError);
  assert.equal(mgr.view().consumers.find(c => c.id === 'asset:bitget')?.selectedChoice, 'off');
  assert.equal(fb.bitget?.(), null);
});

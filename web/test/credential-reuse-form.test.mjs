// 设置页「跨模块兼容 API 复用」与总览 Gate 模式标签的前端纯辅助函数单测（无 DOM）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCredentialReusePatch,
  canQuickReuseBitget,
  canReplayCredentialReuseSave,
  canSaveCredentialReuse,
  consumerStatusSummary,
  effectiveChoiceOf,
  hasCredentialReuseChanges,
  requiresTradeKeyConfirmation,
  sameQuickReuseTarget,
  tradeKeyConfirmDialog,
} from '../src/settings/credential-reuse-form.ts';
import { invalidateMutationReads, invalidateReadViews, readDisplayView } from '../src/shared/read-view-client.ts';
import { formatMarginReuseLabel, formatVenueModeLabel } from '../src/overview/overview-model.ts';

function sampleView() {
  return {
    updatedAt: '2026-12-18T12:00:00.000Z',
    configError: null,
    providers: [
      {
        id: 'native-spread:bitget',
        label: '原生跨所 · Bitget 交易 API',
        exchange: 'bitget',
        keyKind: 'trade',
        available: true,
        maskedIdentity: '6677…9900',
        accountModeHint: '统一账户（UTA）',
        scopeNote: '',
      },
    ],
    staticLinks: [],
    consumers: [
      {
        id: 'overview:gate',
        label: '总览 · Gate 常规保证金',
        moduleHref: '#/overview',
        boundary: 'readonly',
        defaultChoice: 'auto',
        selectedChoice: 'auto',
        effectiveProviderId: 'crossex',
        effectiveProviderLabel: 'CrossEx 专用 Gate API',
        ownConfigured: false,
        active: true,
        requiresTradeKeyConfirm: false,
        availableChoices: [],
        note: '',
      },
      {
        id: 'asset:gate',
        label: '资产账本 · Gate 估值同步',
        moduleHref: '#/asset',
        boundary: 'readonly_over_trade_key',
        defaultChoice: 'off',
        selectedChoice: 'off',
        effectiveProviderId: null,
        effectiveProviderLabel: null,
        ownConfigured: false,
        active: false,
        requiresTradeKeyConfirm: true,
        availableChoices: [],
        note: '',
      },
      {
        id: 'asset:hyperliquid',
        label: '资产账本 · Hyperliquid',
        moduleHref: '#/asset',
        boundary: 'readonly',
        defaultChoice: 'off',
        selectedChoice: 'native-spread:hyperliquid',
        effectiveProviderId: null,
        effectiveProviderLabel: null,
        ownConfigured: true,
        active: false,
        requiresTradeKeyConfirm: false,
        availableChoices: [],
        note: '',
      },
      {
        id: 'asset:bitget',
        label: '资产账本 · Bitget 估值与充值核验',
        moduleHref: '#/asset/connections',
        boundary: 'readonly_over_trade_key',
        defaultChoice: 'off',
        selectedChoice: 'off',
        effectiveProviderId: null,
        effectiveProviderLabel: null,
        ownConfigured: false,
        active: false,
        requiresTradeKeyConfirm: true,
        availableChoices: [],
        note: '',
      },
    ],
  };
}

test('credential-reuse-form：草稿变更检测、交易密钥二次确认判定与增量 patch 生成', () => {
  const view = sampleView();
  assert.equal(hasCredentialReuseChanges(view, {}), false);
  assert.equal(hasCredentialReuseChanges(view, { 'overview:gate': 'auto' }), false);
  assert.equal(effectiveChoiceOf(view.consumers[0], {}), 'auto');
  assert.equal(effectiveChoiceOf(view.consumers[0], { 'overview:gate': 'asset:gate' }), 'asset:gate');
  assert.equal(buildCredentialReusePatch(view, {}), null);

  // 仅修改总览只读目标 -> 不需要交易密钥二次确认
  const readonlyDraft = { 'overview:gate': 'asset:gate' };
  assert.equal(hasCredentialReuseChanges(view, readonlyDraft), true);
  assert.equal(requiresTradeKeyConfirmation(view, readonlyDraft), false);
  assert.deepEqual(buildCredentialReusePatch(view, readonlyDraft, false), {
    bindings: { 'overview:gate': 'asset:gate' },
  });

  // 启用 asset:gate 复用交易密钥 -> 必须二次确认并附带 confirmTradeKeyRead: true
  const tradeDraft = { 'asset:gate': 'crossex' };
  assert.equal(requiresTradeKeyConfirmation(view, tradeDraft), true);
  assert.deepEqual(buildCredentialReusePatch(view, tradeDraft, true), {
    bindings: { 'asset:gate': 'crossex' },
    confirmTradeKeyRead: true,
  });

  // asset:gate 在两个交易密钥之间切换须再次确认；从交易密钥切回 off 不须确认
  const activeTradeView = {
    ...view,
    consumers: view.consumers.map(c => (c.id === 'asset:gate' ? { ...c, selectedChoice: 'crossex', active: true } : c)),
  };
  assert.equal(requiresTradeKeyConfirmation(activeTradeView, { 'asset:gate': 'native-spread:gate' }), true);
  assert.equal(requiresTradeKeyConfirmation(activeTradeView, { 'asset:gate': 'off' }), false);

  // FE-P1-1：configError 降级态下即使草稿为空也允许保存，且全量下发当前绑定以重写恢复
  const brokenView = {
    ...view,
    configError: '配置文件 JSON 格式损坏',
    consumers: view.consumers.map(c => ({ ...c, selectedChoice: 'off', active: false })),
  };
  assert.equal(hasCredentialReuseChanges(brokenView, {}), false);
  assert.equal(canSaveCredentialReuse(brokenView, {}), true);
  assert.deepEqual(buildCredentialReusePatch(brokenView, {}, false), {
    bindings: {
      'overview:gate': 'off',
      'asset:gate': 'off',
      'asset:hyperliquid': 'off',
      'asset:bitget': 'off',
    },
  });

  // Bitget 二次确认文案、Gate 单选/切换/关闭/恢复确认文案与一键复用资格判定
  assert.equal(tradeKeyConfirmDialog(view, { 'overview:gate': 'asset:gate' }), null);
  assert.match(tradeKeyConfirmDialog(view, { 'asset:gate': 'crossex' })?.message ?? '', /Gate API/);
  assert.equal(tradeKeyConfirmDialog(activeTradeView, { 'asset:gate': 'off' }), null);
  assert.match(tradeKeyConfirmDialog(activeTradeView, { 'asset:gate': 'native-spread:gate' })?.title ?? '', /交易 API/);
  assert.equal(tradeKeyConfirmDialog(brokenView, {}), null);
  assert.match(tradeKeyConfirmDialog(view, { 'asset:bitget': 'native-spread:bitget' })?.title ?? '', /Bitget/);
  assert.match(tradeKeyConfirmDialog(view, { 'asset:bitget': 'native-spread:bitget' })?.message ?? '', /充值地址核验/);
  assert.match(tradeKeyConfirmDialog(view, { 'asset:gate': 'crossex', 'asset:bitget': 'native-spread:bitget' })?.title ?? '', /Gate \/ Bitget/);
  const quick = canQuickReuseBitget(view, false);
  assert.deepEqual(quick, {
    providerLabel: '原生跨所 · Bitget 交易 API',
    accountModeHint: '统一账户（UTA）',
    maskedIdentity: '6677…9900',
  });
  assert.equal(sameQuickReuseTarget(quick, { ...quick }), true);
  assert.equal(sameQuickReuseTarget(quick, { ...quick, accountModeHint: '经典账户' }), false);
  assert.equal(sameQuickReuseTarget(quick, null), false);
  assert.equal(canQuickReuseBitget(view, true), null);
  assert.equal(canQuickReuseBitget(brokenView, false), null);
  assert.equal(canQuickReuseBitget({
    ...view,
    providers: [{ ...view.providers[0], available: false }],
  }, false), null);
  assert.equal(canQuickReuseBitget({
    ...view,
    consumers: view.consumers.map(c => (c.id === 'asset:bitget' ? { ...c, ownConfigured: true } : c)),
  }, false), null);
  assert.equal(canQuickReuseBitget({
    ...view,
    consumers: view.consumers.map(c => (c.id === 'asset:bitget' ? { ...c, selectedChoice: 'native-spread:bitget' } : c)),
  }, false), null);
  assert.equal(canQuickReuseBitget({
    ...view,
    consumers: view.consumers.map(c => (c.id === 'asset:bitget' ? { ...c, active: true } : c)),
  }, false), null);

  // 状态摘要覆盖独立优先、已生效、已关闭与待源配置
  assert.deepEqual(consumerStatusSummary(view.consumers[0]), { tone: 'ok', text: '已互通：CrossEx 专用 Gate API' });
  assert.deepEqual(consumerStatusSummary(view.consumers[1]), { tone: 'muted', text: '已关闭复用' });
  assert.deepEqual(consumerStatusSummary(view.consumers[2]), { tone: 'info', text: '独立连接优先' });
  assert.deepEqual(consumerStatusSummary({
    ...view.consumers[0],
    active: false,
    effectiveProviderId: null,
    effectiveProviderLabel: null,
  }), { tone: 'warn', text: '待源模块配置' });
});

test('canReplayCredentialReuseSave：Step-Up 重放窗口内拦截账号轮换、模式切换、下线、独立连接抢占与载荷漂移', () => {
  const view = sampleView();
  const draft = { 'asset:bitget': 'native-spread:bitget' };
  const patch = buildCredentialReusePatch(view, draft, true);
  assert.ok(patch);
  assert.equal(canReplayCredentialReuseSave(view, patch, view, draft), true);

  // 账号轮换（maskedIdentity 变化）必须阻断重放
  const rotatedUid = {
    ...view,
    providers: view.providers.map(p => (p.id === 'native-spread:bitget' ? { ...p, maskedIdentity: '9999…1111' } : p)),
  };
  assert.equal(canReplayCredentialReuseSave(view, patch, rotatedUid, draft), false);

  // 账户模式切换（UTA -> Classic）必须阻断重放
  const switchedMode = {
    ...view,
    providers: view.providers.map(p => (p.id === 'native-spread:bitget' ? { ...p, accountModeHint: '经典账户' } : p)),
  };
  assert.equal(canReplayCredentialReuseSave(view, patch, switchedMode, draft), false);

  // 源模块下线（available: false）必须阻断重放
  const offline = {
    ...view,
    providers: view.providers.map(p => (p.id === 'native-spread:bitget' ? { ...p, available: false } : p)),
  };
  assert.equal(canReplayCredentialReuseSave(view, patch, offline, draft), false);

  // 消费端切为独立连接优先（ownConfigured: true）必须阻断重放
  const ownAdded = {
    ...view,
    consumers: view.consumers.map(c => (c.id === 'asset:bitget' ? { ...c, ownConfigured: true } : c)),
  };
  assert.equal(canReplayCredentialReuseSave(view, patch, ownAdded, draft), false);

  // 配置文件降级状态切换必须阻断重放
  const broken = { ...view, configError: '配置文件损坏' };
  assert.equal(canReplayCredentialReuseSave(view, patch, broken, draft), false);

  // 等待期间另一标签页已写入或草稿新增绑定导致载荷漂移必须阻断重放
  assert.equal(canReplayCredentialReuseSave(view, patch, view, { ...draft, 'overview:gate': 'off' }), false);
  const alreadySaved = {
    ...view,
    consumers: view.consumers.map(c => (c.id === 'asset:bitget' ? { ...c, selectedChoice: 'native-spread:bitget' } : c)),
  };
  assert.equal(canReplayCredentialReuseSave(view, patch, alreadySaved, draft), false);

  // configError 恢复保存：无漂移时放行，auto 生效来源漂移时阻断
  const brokenWithHl = {
    ...broken,
    providers: [
      ...view.providers,
      {
        id: 'native-spread:hyperliquid',
        label: '原生跨所 · Hyperliquid 钱包地址',
        exchange: 'hyperliquid',
        keyKind: 'public_address',
        available: false,
        maskedIdentity: null,
        accountModeHint: null,
        scopeNote: '',
      },
    ],
  };
  const recoveryPatch = buildCredentialReusePatch(brokenWithHl, {}, false);
  assert.ok(recoveryPatch);
  assert.equal(canReplayCredentialReuseSave(brokenWithHl, recoveryPatch, brokenWithHl, {}), true);
  const autoShifted = {
    ...brokenWithHl,
    consumers: brokenWithHl.consumers.map(c => (c.id === 'overview:gate' ? { ...c, effectiveProviderId: 'asset:gate' } : c)),
  };
  assert.equal(canReplayCredentialReuseSave(brokenWithHl, recoveryPatch, autoShifted, {}), false);
});

test('read-view-client：/api/credential-reuse 写失效中止在途资产读且不波及无关模块', async () => {
  invalidateReadViews();
  let releaseAsset;
  const assetWait = new Promise(resolve => { releaseAsset = resolve; });
  let releaseMonitor;
  const monitorWait = new Promise(resolve => { releaseMonitor = resolve; });
  const assetRead = readDisplayView('/api/asset/ledger', async () => {
    await assetWait;
    return new Response(JSON.stringify({ ok: 1 }));
  }, new AbortController().signal);
  const monitorRead = readDisplayView('/api/monitor/state', async () => {
    await monitorWait;
    return new Response(JSON.stringify({ ok: 'monitor' }));
  }, new AbortController().signal);

  invalidateMutationReads('/api/credential-reuse', false);
  releaseAsset();
  releaseMonitor();

  await assert.rejects(assetRead, /数据已更新/);
  assert.deepEqual(await monitorRead, { ok: 'monitor' });
  invalidateReadViews();
});

test('overview-model：Gate 账户模式与复用来源标签格式化', () => {
  assert.equal(formatVenueModeLabel('unified-multi'), '统一多币种');
  assert.equal(formatVenueModeLabel('unified-portfolio'), '统一组合');
  assert.equal(formatVenueModeLabel('unified-single'), '统一单币种');
  assert.equal(formatVenueModeLabel('classic'), '经典永续');
  assert.equal(formatVenueModeLabel('crossex'), 'CrossEx 独立池');
  assert.equal(formatVenueModeLabel(null), null);

  assert.equal(formatMarginReuseLabel('crossex'), '复用 CrossEx');
  assert.equal(formatMarginReuseLabel('asset:gate'), '复用资产只读');
  assert.equal(formatMarginReuseLabel(undefined), null);
});

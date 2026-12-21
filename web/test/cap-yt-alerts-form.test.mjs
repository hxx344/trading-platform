import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CAP_YT_ALERT_CONFIG } from '../../src/cap-yt/alerts.ts';
import {
  capYtAlertConfigToDraft,
  capYtAlertDeliveredLabel,
  capYtAlertDeliveredTone,
  capYtAlertDraftDirty,
  capYtAlertDraftToConfig,
  capYtAlertKindLabel,
  capYtAlertSeverityLabel,
  capYtAlertSeverityTone,
  parseCapYtAlertsView,
} from '../src/cap-yt/cap-yt-alerts-form.ts';

test('parseCapYtAlertsView 拒绝畸形载荷并接受完整告警视图', () => {
  assert.throws(() => parseCapYtAlertsView(null), /格式无效/);
  assert.throws(() => parseCapYtAlertsView({ revision: 0 }), /缺少必要字段/);
  const ok = parseCapYtAlertsView({
    storageAvailable: true,
    storageError: null,
    robotAvailable: true,
    robotName: '监控',
    revision: 1,
    updatedAt: 1000,
    config: DEFAULT_CAP_YT_ALERT_CONFIG,
    scan: {
      ptActive: false,
      ptOk: true,
      ptLastScannedBlock: null,
      ptLastScanAt: null,
      ptError: null,
      ptTruncated: false,
      window5mBoughtPt: 0,
      window5mTxCount: 0,
      morphoCreateActive: false,
      morphoCreateOk: true,
      morphoCreateLastScannedBlock: null,
      morphoCreateError: null,
      capDumpActive: false,
      capDumpOk: true,
      capDumpState: 'idle',
      capDumpLastScannedBlock: null,
      capDumpBehindBlocks: 0,
      capDumpGapBlocks: 0,
      capDumpError: null,
    },
    history: [],
  });
  assert.equal(ok.revision, 1);
});

test('capYtAlertConfigToDraft / DraftToConfig 往返转换、脏检查与边界错误提示', () => {
  const draft = capYtAlertConfigToDraft(DEFAULT_CAP_YT_ALERT_CONFIG);
  assert.equal(capYtAlertDraftDirty(draft, DEFAULT_CAP_YT_ALERT_CONFIG), false);

  const parsed = capYtAlertDraftToConfig({ ...draft, enabled: true, impliedApyHighPct: '17.256', underlyingApyHighPct: '' });
  assert.ok('config' in parsed);
  assert.equal(parsed.config.enabled, true);
  assert.equal(parsed.config.impliedApyHighPct, 17.26);
  assert.equal(parsed.config.underlyingApyHighPct, null);
  assert.equal(capYtAlertDraftDirty({ ...draft, enabled: true }, DEFAULT_CAP_YT_ALERT_CONFIG), true);

  // 边界与跨字段校验
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, morphoSupplyMinUsd: '500' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, ptBuyTxMinPt: '12345.5' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, ptBuyTxMinPt: '600000', ptBuy5mMinPt: '500000' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, impliedApyHighPct: '10', impliedApyLowPct: '10' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, underlyingApyHighPct: '5', underlyingApyLowPct: '6' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, cooldownMinutes: '' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, hysteresisPct: '-1' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, dumpUpbitDepositTxMinCap: '2000000', dumpUpbitRoundTotalMinCap: '1000000' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, dumpMultiWalletSplitMin: '1' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, dumpUpbitBidWallDropPct: '95' }));
  assert.ok('error' in capYtAlertDraftToConfig({ ...draft, dumpNegativePremiumPct: '0.1' }));
  assert.equal(capYtAlertDraftDirty({ ...draft, dumpEthGasFundedEnabled: false }, DEFAULT_CAP_YT_ALERT_CONFIG), true);
  assert.equal(capYtAlertDraftDirty({ ...draft, cooldownMinutes: 'abc' }, DEFAULT_CAP_YT_ALERT_CONFIG), true);
});

test('告警类型、严重级别与推送状态标签及样式映射完整', () => {
  assert.equal(capYtAlertKindLabel('morpho_new_market'), 'Morpho 新池上线');
  assert.equal(capYtAlertKindLabel('morpho_liquidity_active'), 'Morpho 池放量激活');
  assert.equal(capYtAlertKindLabel('pt_buy_tx'), 'PT 单笔大额买入');
  assert.equal(capYtAlertKindLabel('pt_buy_window'), '5 分钟累计买 PT');
  assert.equal(capYtAlertKindLabel('implied_apy_high'), 'Implied APY 达上限');
  assert.equal(capYtAlertKindLabel('implied_apy_low'), 'Implied APY 触下限');
  assert.equal(capYtAlertKindLabel('underlying_apy_high'), 'Underlying APY 达上限');
  assert.equal(capYtAlertKindLabel('underlying_apy_low'), 'Underlying APY 触下限');
  assert.equal(capYtAlertKindLabel('dump_upbit_deposit_tx'), '主力单笔充 Upbit');
  assert.equal(capYtAlertKindLabel('dump_upbit_round_total'), '本轮累计充 Upbit');
  assert.equal(capYtAlertKindLabel('dump_safe_outflow'), 'Safe 多签大额转出');
  assert.equal(capYtAlertKindLabel('dump_eth_gas_funded'), '休眠分仓收到 Gas');
  assert.equal(capYtAlertKindLabel('dump_multi_wallet_split'), '多钱包并发充 Upbit');
  assert.equal(capYtAlertKindLabel('dump_upbit_bid_wall_drop'), 'Upbit 买盘承接异动');
  assert.equal(capYtAlertKindLabel('dump_high_positive_funding'), '横盘高正资金费率');
  assert.equal(capYtAlertKindLabel('dump_pump_negative_premium'), '拉升期 Upbit 负溢价');

  assert.equal(capYtAlertSeverityLabel('critical'), '严重');
  assert.equal(capYtAlertSeverityTone('critical'), 'err');
  assert.equal(capYtAlertSeverityLabel('recovery'), '恢复');
  assert.equal(capYtAlertSeverityTone('recovery'), 'ok');

  assert.equal(capYtAlertDeliveredLabel('sent'), '已推送');
  assert.equal(capYtAlertDeliveredTone('sent'), 'ok');
  assert.equal(capYtAlertDeliveredLabel('no_robot'), '未配机器人');
  assert.equal(capYtAlertDeliveredTone('no_robot'), 'warn');
  assert.equal(capYtAlertDeliveredLabel('failed'), '推送失败');
  assert.equal(capYtAlertDeliveredTone('failed'), 'err');
});

// 生产写路由 Step-Up 策略全覆盖显式豁免清单与可执行审计工具（docs/security-audit.md）：
// - 所有非 GET/HEAD/OPTIONS 的 /api/* 写路由必须二选一：命中 classifyHighRiskWrite()，或显式登记在 EXEMPT_WRITE_ROUTES 并附审查理由；
// - 不得同时命中高危规则与豁免规则，不得留存已下线/改名路由的死条目，原路径与 /api/trade-requests/v1/write/* 版本化路径策略必须完全一致。
import {
  classifyHighRiskWrite,
  HIGH_RISK_POLICY_ENTRIES,
  normalizeWritePath,
  type HighRiskMatch,
  type HighRiskPolicyEntry,
} from './step-up.ts';

export type WriteRouteMethod = 'POST' | 'PUT' | 'DELETE' | 'PATCH';

export type WriteRouteExemptReason =
  | 'readonly_preview'
  | 'readonly_query'
  | 'readonly_refresh'
  | 'step_up_self'
  | 'session_lifecycle'
  | 'safety_brake_only'
  | 'observe_or_paper'
  | 'monitor_control'
  | 'alert_preference'
  | 'bookkeeping_ledger'
  | 'ui_preference'
  | 'operational_metadata';

export interface ExemptWriteRoute {
  readonly id: string;
  readonly method: WriteRouteMethod;
  readonly path: `/api/${string}` | RegExp;
  readonly reason: WriteRouteExemptReason;
  readonly rationale: string;
}

export interface AuditedWriteRoute {
  readonly source: string;
  readonly method: WriteRouteMethod;
  readonly path: `/api/${string}`;
  readonly versionedPath?: `/api/${string}`;
}

export interface WriteRoutePolicyAuditReport {
  readonly ok: boolean;
  readonly totalRoutes: number;
  readonly highRiskCount: number;
  readonly exemptCount: number;
  readonly unclassified: readonly { source: string; method: string; path: string }[];
  readonly overlapping: readonly { source: string; method: string; path: string; highRiskCategory: string; exemptId: string }[];
  readonly duplicateExemptMatches: readonly { source: string; method: string; path: string; exemptIds: readonly string[] }[];
  readonly duplicateExemptIds: readonly string[];
  readonly versionMismatch: readonly { source: string; method: string; path: string; versionedPath: string; detail: string }[];
  readonly deadExemptRules: readonly string[];
  readonly deadHighRiskEntries: readonly string[];
}

function exempt(
  id: string,
  method: WriteRouteMethod,
  path: `/api/${string}` | RegExp,
  reason: WriteRouteExemptReason,
  rationale: string,
): ExemptWriteRoute {
  return { id, method, path, reason, rationale };
}

/** 经逐条审查、明确不触发高危二次校验的写路由清单（每一条均须对应至少一条真实服务端写路由）。 */
export const EXEMPT_WRITE_ROUTES: readonly ExemptWriteRoute[] = [
  // ---- HTTP 核心会话与只读令牌管理（src/http.ts、src/http-settings.ts） ----
  exempt('http:session_logout', 'POST', '/api/session/logout', 'session_lifecycle', '主动退出当前会话仅降低权限，不得被二次校验阻塞'),
  exempt('http:session_logout_all', 'POST', '/api/session/logout-all', 'session_lifecycle', '应急注销全部会话并吊销全部 Step-Up 授权，仅降权止损'),
  exempt('http:read_token_revoke', 'POST', '/api/read-token/revoke', 'session_lifecycle', '吊销只读令牌仅收紧权限，应急撤权不应受阻'),
  exempt('http:read_token_lookup', 'POST', '/api/read-token/lookup', 'readonly_query', '按脱敏别名反查映射表，零写副作用'),
  exempt('http:update_check', 'POST', '/api/update/check', 'readonly_query', '仅向 GitHub 查询新版本元数据，不修改部署或服务状态'),

  // ---- 安全模块自身签发、心跳、退模式与非敏感运维元数据（src/security/http.ts） ----
  exempt('security:step_up_issue', 'POST', '/api/security/step-up', 'step_up_self', '二次校验令牌/模式签发入口自身，自带持久防爆破与因子校验'),
  exempt('security:trading_mode_exit', 'POST', '/api/security/trading-mode/exit', 'session_lifecycle', '主动退出交易模式并撤销本会话二次校验授权，仅降权'),
  exempt('security:key_rotation_mark', 'POST', '/api/security/key-rotation/mark-rotated', 'operational_metadata', '仅更新密钥轮换提醒日期元数据，不读写私钥或密钥原文'),
  exempt('security:key_rotation_register', 'POST', '/api/security/key-rotation/register', 'operational_metadata', '登记脱敏轮换提醒条目（拒收私钥格式），不影响真实凭据'),
  exempt('security:key_rotation_remove', 'POST', '/api/security/key-rotation/remove', 'operational_metadata', '删除手工登记的轮换提醒条目，不影响真实凭据'),
  exempt('security:key_rotation_defaults', 'POST', '/api/security/key-rotation/defaults', 'operational_metadata', '调整轮换提醒默认周期（7–365 天）'),
  exempt('security:audit_verify', 'POST', '/api/security/audit/verify', 'readonly_query', '触发只读 SHA-256 哈希链全量完整性复验，零写副作用'),

  // ---- 通用执行预览与运维告警/偏好（src/http-execution.ts、src/http-operations.ts） ----
  exempt('exec:preview', 'POST', '/api/preview', 'readonly_preview', '双腿下单前只读预览与风控试算，不下单'),
  exempt('exec:four_leg_preview', 'POST', '/api/four-leg/preview', 'readonly_preview', '四腿下单前只读预览与风控试算，不下单'),
  exempt('ops:feishu_alerts_ack', 'POST', '/api/feishu-alerts/ack', 'alert_preference', '标记告警已人工确认，无资金或权限副作用'),
  exempt('ops:feishu_alerts_fallback_test', 'POST', '/api/feishu-alerts/fallback/test', 'alert_preference', '使用已保存的备用告警通道发送测试消息，不修改凭据'),
  exempt('ops:summary_interval', 'POST', '/api/summary/interval', 'alert_preference', '调整定时运行摘要推送间隔'),
  exempt('ops:summary_send', 'POST', '/api/summary/send', 'alert_preference', '立即触发一次只读定时摘要推送'),
  exempt('ops:ticker_tape_config', 'PUT', '/api/ticker-tape/config', 'ui_preference', '工作台底栏行情滚动条展示偏好设置'),

  // ---- 原油/海力士观察规则与海力士告警阈值（src/oil/module-http.ts、src/hynix/module-http.ts） ----
  exempt('oil:rules_create_observe', 'POST', '/api/oil/rules', 'observe_or_paper', '新建规则恒为只观察模式（不下单）；转实盘须走受 Step-Up 保护的 /:id/live'),
  exempt('oil:rules_stop_observe', 'POST', /^\/api\/oil\/rules\/[0-9a-f-]{36}\/stop$/i, 'observe_or_paper', '仅停止观察模式规则，后端对实盘规则直接返回 409 live_rule（实盘停用走受 Step-Up 保护的 /:id/disable）'),
  exempt('oil:rules_to_observe', 'POST', /^\/api\/oil\/rules\/[0-9a-f-]{36}\/observe$/i, 'observe_or_paper', '仅允许将已停用且无持仓的空闲实盘规则降级为只观察模式'),
  exempt('hynix:balance_settings', 'POST', '/api/hynix/balance/settings', 'alert_preference', '海力士失衡提示与飞书告警阈值设置，不触发自动下单'),

  // ---- 原生跨所只读查询与刷新（src/native-spread/module-http.ts） ----
  exempt('native:request_status', 'POST', '/api/native-spread/request-status', 'readonly_query', '按请求编号只读查询交易受理状态'),
  exempt('native:refresh', 'POST', '/api/native-spread/refresh', 'readonly_refresh', '手动刷新原生跨所账户持仓与行情缓存，不下单'),
  exempt('native:preview', 'POST', '/api/native-spread/preview', 'readonly_preview', '原生跨所下单前只读预览，不下单'),

  // ---- 行情监控只读查询、启停开关、告警偏好与模拟仓（src/monitor/http.ts） ----
  exempt('monitor:anthropic_control', 'POST', '/api/monitor/anthropic/control', 'monitor_control', '只读行情采集启停开关，不含交易执行或凭据'),
  exempt('monitor:oil_control', 'POST', '/api/monitor/oil/control', 'monitor_control', '只读行情采集启停开关，不含交易执行或凭据'),
  exempt('monitor:goldoil_control', 'POST', '/api/monitor/goldoil/control', 'monitor_control', '只读行情采集启停开关，不含交易执行或凭据'),
  exempt('monitor:hynix_control', 'POST', '/api/monitor/hynix/control', 'monitor_control', '只读行情采集启停开关，不含交易执行或凭据'),
  exempt('monitor:perpetual_control', 'POST', '/api/monitor/perpetual/control', 'monitor_control', '只读行情采集启停开关，不含交易执行或凭据'),
  exempt('monitor:perpetual_chain_arb_bg', 'POST', '/api/monitor/perpetual/chain-arb-background', 'monitor_control', '链上价差只读后台扫描配置'),
  exempt('monitor:perpetual_depth', 'POST', '/api/monitor/perpetual/depth', 'readonly_query', '合约价差公开盘口深度只读查询'),
  exempt('monitor:perpetual_exit', 'POST', '/api/monitor/perpetual/exit', 'readonly_preview', '合约价差平仓滑点只读估算'),
  exempt('monitor:perpetual_metrics', 'POST', '/api/monitor/perpetual/metrics', 'readonly_query', '合约价差 24h 成交量与持仓量批量只读查询'),
  exempt('monitor:perpetual_funding_history', 'POST', '/api/monitor/perpetual/funding-history', 'readonly_query', '合约价差历史资金费批量只读查询'),
  exempt('monitor:perpetual_scanner_data', 'POST', '/api/monitor/perpetual/scanner-data', 'readonly_query', '合约价差筛选汇总只读查询'),
  exempt('monitor:perpetual_price_history', 'POST', '/api/monitor/perpetual/price-history', 'readonly_query', '合约价差双腿小时收盘历史只读查询'),
  exempt('monitor:perpetual_quality', 'POST', '/api/monitor/perpetual/quality', 'readonly_query', '合约价差质量指标只读查询'),
  exempt('monitor:perpetual_depth_verify', 'POST', '/api/monitor/perpetual/depth-verify', 'readonly_query', '合约价差后台 2 万 U 往返深度只读复核'),
  exempt('monitor:perpetual_alerts', 'PUT', '/api/monitor/perpetual/alerts', 'alert_preference', '合约价差监控告警规则设置（复用既有告警通道）'),
  exempt('monitor:perpetual_alerts_reviews', 'POST', '/api/monitor/perpetual/alerts/reviews', 'alert_preference', '合约价差监控告警人工复核标记'),
  exempt('monitor:perpetual_paper', 'POST', '/api/monitor/perpetual/paper', 'observe_or_paper', '合约价差模拟盘持仓记账，不连接真实交易账户'),
  exempt('monitor:oil_alerts', 'POST', '/api/monitor/oil/alerts', 'alert_preference', '原油监控阈值告警配置'),
  exempt('monitor:oil_alerts_test', 'POST', '/api/monitor/oil/alerts/test', 'alert_preference', '原油监控测试告警推送'),
  exempt('monitor:goldoil_alerts', 'POST', '/api/monitor/goldoil/alerts', 'alert_preference', '金油比监控阈值告警配置'),
  exempt('monitor:goldoil_alerts_test', 'POST', '/api/monitor/goldoil/alerts/test', 'alert_preference', '金油比监控测试告警推送'),
  exempt('monitor:hynix_alerts', 'POST', '/api/monitor/hynix/alerts', 'alert_preference', '海力士监控阈值告警配置'),
  exempt('monitor:hynix_alerts_test', 'POST', '/api/monitor/hynix/alerts/test', 'alert_preference', '海力士监控测试告警推送'),

  // ---- 资产账本记账与只读同步（src/asset/http.ts） ----
  exempt('asset:assets_edit', 'POST', '/api/asset/assets/edit', 'bookkeeping_ledger', '个人资产账本手工记账条目编辑，不触及交易所凭据或下单'),
  exempt('asset:fx', 'POST', '/api/asset/fx', 'bookkeeping_ledger', '个人资产账本汇率设置'),
  exempt('asset:withdrawals_add', 'POST', '/api/asset/withdrawals/add', 'bookkeeping_ledger', '个人资产账本手工出金记账'),
  exempt('asset:withdrawals_edit', 'POST', '/api/asset/withdrawals/edit', 'bookkeeping_ledger', '个人资产账本手工出金记账编辑'),
  exempt('asset:withdrawals_delete', 'POST', '/api/asset/withdrawals/delete', 'bookkeeping_ledger', '个人资产账本手工出金记账删除'),
  exempt('asset:cash_flows', 'POST', '/api/asset/cash-flows', 'bookkeeping_ledger', '个人资产账本现金流记账'),
  exempt('asset:sync', 'POST', '/api/asset/sync', 'readonly_refresh', '触发资产账本只读同步刷新，不改凭据、不下单'),
  exempt('asset:evm_wallets_refresh', 'POST', '/api/asset/evm-wallets/refresh', 'readonly_refresh', '刷新 EVM 钱包只读链上余额'),
  exempt('asset:import', 'POST', '/api/asset/import', 'bookkeeping_ledger', '个人资产账本表格快照预览/导入（保留现有交易所连接，不读写密钥凭据）'),

  // ---- 期权预览、只读 AI 分析与 IV 监控告警（src/options/module-http.ts、src/options/iv-http.ts） ----
  exempt('options:custom_preview', 'POST', '/api/options/custom-preview', 'readonly_preview', '自定义期权组合只读风险试算，不下单'),
  exempt('options:plans', 'POST', '/api/options/plans', 'readonly_preview', '生成期权下单只读计划预览，真正执行须走受 Step-Up 保护的 POST /api/options/tasks'),
  exempt('options:ai_refresh', 'POST', '/api/options/ai/refresh', 'readonly_refresh', '手动触发只读期权 AI 分析（AI 永不自动下单）'),
  exempt('options:ai_cancel', 'POST', '/api/options/ai/cancel', 'monitor_control', '取消运行中的只读 AI 分析任务'),
  exempt('options:ai_settings', 'POST', '/api/options/ai/settings', 'monitor_control', '调整只读期权 AI 分析频率与展示配置'),
  exempt('options:ai_proposal_ignore', 'POST', /^\/api\/options\/ai\/proposals\/[0-9a-f]{16}\/ignore$/, 'ui_preference', '标记单条只读 AI 建议为忽略'),
  exempt('options_iv:alerts', 'POST', '/api/options/iv/alerts', 'alert_preference', 'Deribit 期权 IV 监控告警阈值设置'),
  exempt('options_iv:alerts_test', 'POST', '/api/options/iv/alerts/test', 'alert_preference', 'Deribit 期权 IV 监控测试告警推送'),

  // ---- Var 标的筛选关注列表（src/service/observer-http.ts） ----
  exempt('var_screener:watch', 'POST', '/api/var-screener/watch', 'ui_preference', '调整只读标的筛选页的盘口关注列表'),

  // ---- Var/Lighter DEX 只读回测、录制、模拟盘重置、返佣记账与领先监控（src/dex/host.ts、src/dex/trade-commands.ts） ----
  exempt('dex:accounts_refresh', 'POST', '/api/varlighter/accounts/refresh', 'readonly_refresh', '手动刷新 DEX 账户只读快照'),
  exempt('dex:backtest', 'POST', '/api/varlighter/backtest', 'readonly_query', '离线历史价差与剥头皮回测计算'),
  exempt('dex:recording', 'POST', '/api/varlighter/recording', 'monitor_control', '只读行情逐笔录制开关与保留周期设置'),
  exempt('dex:recording_retention_preview', 'POST', '/api/varlighter/recording/retention-preview', 'readonly_preview', '行情录制清理保留量只读预览'),
  exempt('dex:maker_reset_paper', 'POST', '/api/varlighter/maker/reset-paper', 'observe_or_paper', '重置预测挂单模拟盘账本，不触及实盘资金与订单'),
  exempt('dex:cmd_maker_reset_paper', 'POST', '/api/varlighter/commands/v1/maker-reset-paper', 'observe_or_paper', '重置预测挂单模拟盘账本（命令版本化路径，与直连路径一致）'),
  exempt('dex:arb_backtest', 'POST', '/api/varlighter/arb/backtest', 'readonly_query', '自适应参数离线回测计算'),
  exempt('dex:entropy_cost_sync', 'POST', '/api/varlighter/entropy-cost/sync', 'readonly_refresh', '同步 Entropy 成本只读统计'),
  exempt('dex:rebate_period', 'POST', '/api/varlighter/rebate-ledger/period', 'bookkeeping_ledger', '返佣对账周期人工记账'),
  exempt('dex:rebate_receipt', 'POST', '/api/varlighter/rebate-ledger/receipt', 'bookkeeping_ledger', '返佣对账凭证人工录入'),
  exempt('dex:rebate_receipt_correct', 'POST', '/api/varlighter/rebate-ledger/receipt/correct', 'bookkeeping_ledger', '返佣对账凭证人工更正'),
  exempt('dex:rebate_receipt_void', 'POST', '/api/varlighter/rebate-ledger/receipt/void', 'bookkeeping_ledger', '返佣对账凭证人工冲销'),
  exempt('dex:lead_watcher_add', 'POST', '/api/varlighter/lead/watchers/add', 'monitor_control', '新增领先指标只读观察项'),
  exempt('dex:lead_watcher_toggle', 'POST', '/api/varlighter/lead/watchers/toggle', 'monitor_control', '启停领先指标只读观察项'),
  exempt('dex:lead_watcher_remove', 'POST', '/api/varlighter/lead/watchers/remove', 'monitor_control', '移除领先指标只读观察项'),
  exempt('dex:lead_analyze', 'POST', '/api/varlighter/lead/analyze', 'readonly_query', '领先指标离线只读分析计算'),
  exempt('dex:lead_clear', 'POST', '/api/varlighter/lead/clear', 'monitor_control', '清空领先指标只读采样记录'),
  exempt('dex:lead_catalog', 'POST', '/api/varlighter/lead/catalog', 'readonly_refresh', '刷新领先指标标的目录'),
  exempt('dex:order_bench_clear', 'POST', '/api/varlighter/order-bench/clear', 'operational_metadata', '仅清空已结束测速延迟历史（运行中拒绝 409，不清除 pending 待核对风险记录）'),

  // ---- 资金费组合（纯规划与模拟盘，src/fundingbook/http.ts） ----
  exempt('fundingbook:settings', 'POST', '/api/fundingbook/settings', 'observe_or_paper', '资金费组合仅做规划求解与模拟盘记账，无实盘下单或凭据'),
  exempt('fundingbook:plan', 'POST', '/api/fundingbook/plan', 'observe_or_paper', '触发一次资金费组合求解规划，无实盘下单'),
  exempt('fundingbook:paper_reset', 'POST', '/api/fundingbook/paper/reset', 'observe_or_paper', '重置资金费组合模拟盘账本'),

  // ---- Apyx 只读监控刷新、告警、报价预览、取消自动续跑与解锁追踪（src/apyx/http.ts） ----
  exempt('apyx:refresh', 'POST', '/api/apyx/refresh', 'readonly_refresh', '刷新 Apyx 协议链上与行情只读监控快照'),
  exempt('apyx:alerts', 'POST', '/api/apyx/alerts', 'alert_preference', 'Apyx 监控飞书告警阈值设置'),
  exempt('apyx:alerts_test', 'POST', '/api/apyx/alerts/test', 'alert_preference', 'Apyx 监控测试告警推送'),
  exempt('apyx:exec_cancel_auto_resume', 'POST', '/api/apyx/exec/cancel-auto-resume', 'safety_brake_only', '仅在已停机态取消待执行自动续跑计划（运行/暂停态拒绝 409），仅降低风险'),
  exempt('apyx:fl_quote', 'POST', '/api/apyx/flash-loop/quote', 'readonly_preview', '循环贷链上路由只读报价试算'),
  exempt('apyx:fl_cancel_auto_resume', 'POST', '/api/apyx/flash-loop/cancel-auto-resume', 'safety_brake_only', '仅在已停机态取消循环贷待执行自动续跑计划，仅降低风险'),
  exempt('apyx:fl_live_test_preview', 'POST', '/api/apyx/flash-loop/live-test/preview', 'readonly_preview', '循环贷主网实盘试单只读预检，不发送链上交易'),
  exempt('apyx:fl_unlocks_track', 'POST', '/api/apyx/flash-loop/unlocks/track', 'readonly_refresh', '按 tokenId 只读查询并记录链上 UnlockReceipt 解锁状态，不发链上交易'),

  // ---- Cap YT、币种阶段研判、跨所资金费监控（纯只读监控与记账） ----
  exempt('cap_yt:refresh', 'POST', '/api/cap-yt/refresh', 'readonly_refresh', '刷新 Cap YT 只读链上与市场快照'),
  exempt('cap_yt:cost_basis', 'POST', '/api/cap-yt/cost-basis', 'bookkeeping_ledger', '录入个人 YT 投入成本与底息覆盖记账'),
  exempt('cap_yt:hedges_save', 'POST', '/api/cap-yt/hedges/save', 'bookkeeping_ledger', '录入外部手工空单对冲记账（无交易下单）'),
  exempt('cap_yt:hedges_delete', 'POST', '/api/cap-yt/hedges/delete', 'bookkeeping_ledger', '删除外部手工空单对冲记账'),
  exempt('cap_yt:alerts_config', 'POST', '/api/cap-yt/alerts/config', 'alert_preference', 'Cap YT 监控告警阈值设置'),
  exempt('cap_yt:alerts_test', 'POST', '/api/cap-yt/alerts/test', 'alert_preference', 'Cap YT 监控测试告警推送'),
  exempt('token_regime:sampling', 'POST', '/api/token-regime/sampling', 'monitor_control', '币种阶段研判只读后台采样开关'),
  exempt('token_regime:refresh', 'POST', '/api/token-regime/refresh', 'readonly_refresh', '刷新币种阶段研判只读数据'),
  exempt('token_regime:alpha_control_refresh', 'POST', '/api/token-regime/alpha-control/refresh', 'readonly_refresh', '刷新币种阶段研判 Alpha 45–90 天高控盘追踪只读快照'),
  exempt('token_regime:watchlist_save', 'POST', '/api/token-regime/watchlist/save', 'monitor_control', '保存币种阶段研判观察列表'),
  exempt('token_regime:watchlist_delete', 'POST', '/api/token-regime/watchlist/delete', 'monitor_control', '删除币种阶段研判观察项'),
  exempt('token_regime:tags_save', 'POST', '/api/token-regime/tags/save', 'monitor_control', '保存链上公开地址研究标签'),
  exempt('token_regime:tags_delete', 'POST', '/api/token-regime/tags/delete', 'monitor_control', '删除链上公开地址研究标签'),
  exempt('token_regime:unlocks_save', 'POST', '/api/token-regime/unlocks/save', 'monitor_control', '保存代币解锁日历研究记录'),
  exempt('token_regime:unlocks_delete', 'POST', '/api/token-regime/unlocks/delete', 'monitor_control', '删除代币解锁日历研究记录'),
  exempt('token_regime:alerts_config', 'POST', '/api/token-regime/alerts/config', 'alert_preference', '币种阶段研判异动告警配置'),
  exempt('token_regime:alerts_test', 'POST', '/api/token-regime/alerts/test', 'alert_preference', '币种阶段研判测试告警推送'),
  exempt('onchain_discount:refresh', 'POST', '/api/onchain-discount/refresh', 'readonly_refresh', '刷新 Top 100 链上折价与供给归因只读快照'),
  exempt('onchain_discount:sampling', 'POST', '/api/onchain-discount/sampling', 'monitor_control', '链上折价与超发监控只读后台采样开关'),
  exempt('onchain_discount:targets_save', 'POST', '/api/onchain-discount/targets/save', 'monitor_control', '保存链上折价监控标的或自定义公开合约'),
  exempt('onchain_discount:targets_delete', 'POST', '/api/onchain-discount/targets/delete', 'monitor_control', '删除链上折价监控的自定义公开合约'),
  exempt('onchain_discount:alerts_config', 'POST', '/api/onchain-discount/alerts/config', 'alert_preference', '链上折价与超发飞书告警配置'),
  exempt('onchain_discount:alerts_test', 'POST', '/api/onchain-discount/alerts/test', 'alert_preference', '链上折价与超发测试告警推送'),
  exempt('funding_arb:backfill_retry', 'POST', '/api/funding-arb/backfill/retry', 'readonly_refresh', '重试历史资金费只读归档回补'),
  exempt('funding_arb:refresh', 'POST', '/api/funding-arb/refresh', 'readonly_refresh', '刷新跨所资金费只读快照'),
  exempt('funding_arb:watchlist_save', 'POST', '/api/funding-arb/watchlist/save', 'monitor_control', '保存跨所资金费自选跟踪对'),
  exempt('funding_arb:watchlist_delete', 'POST', '/api/funding-arb/watchlist/delete', 'monitor_control', '删除跨所资金费自选跟踪对'),
  exempt('funding_arb:alerts_config', 'POST', '/api/funding-arb/alerts/config', 'alert_preference', '跨所资金费监控告警配置'),
  exempt('funding_arb:alerts_test', 'POST', '/api/funding-arb/alerts/test', 'alert_preference', '跨所资金费监控测试告警推送'),

  // ---- CrossEx 预览与未送达原号封存（src/crossex/module.ts） ----
  exempt('crossex:preview', 'POST', '/api/crossex/preview', 'readonly_preview', 'CrossEx 开平仓计划只读预览，不下单'),
  exempt('crossex:balance_preview', 'POST', '/api/crossex/balance-preview', 'readonly_preview', 'CrossEx 一键平衡只读预览，不下单'),
  exempt('crossex:rebalance_preview', 'POST', '/api/crossex/rebalance-preview', 'readonly_preview', 'CrossEx 调仓只读预览，不下单'),
  exempt('crossex:seal', 'POST', '/api/crossex/seal', 'safety_brake_only', '原子封存未送达执行器的交易请求编号以防重放，且在 Step-Up 取消后调用，绝不可要求二次校验'),

  // ---- 除息套利刷新与只读预览（events 增删改已纳管 live_start，src/exdiv-arb/http.ts） ----
  exempt('exdiv:refresh', 'POST', '/api/exdiv-arb/refresh', 'readonly_refresh', '刷新除息套利盘口与行情缓存'),
  exempt('exdiv:preview_cross', 'POST', '/api/exdiv-arb/preview/cross', 'readonly_preview', '除息套利 CrossEx 路由只读预览，不下单'),
  exempt('exdiv:preview_open', 'POST', '/api/exdiv-arb/preview/open', 'readonly_preview', '除息套利开仓只读预览，不下单'),
  exempt('exdiv:preview_close', 'POST', '/api/exdiv-arb/preview/close', 'readonly_preview', '除息套利平仓只读预览，不下单'),
  exempt('exdiv:preview_rebalance', 'POST', '/api/exdiv-arb/preview/rebalance', 'readonly_preview', '除息套利配平只读预览，不下单'),
  exempt('exdiv_bg:refresh', 'POST', '/api/exdiv-arb/bitget-koru/refresh', 'readonly_refresh', '刷新 Bitget 50× 四腿行情快照'),
  exempt('exdiv_bg:preview_plan', 'POST', '/api/exdiv-arb/bitget-koru/preview/plan', 'readonly_preview', 'Bitget 50× 四腿计划只读预估，不下单'),
  exempt('exdiv_bg:preview_open', 'POST', '/api/exdiv-arb/bitget-koru/preview/open', 'readonly_preview', 'Bitget 50× 四腿开仓只读预览，不下单'),
  exempt('exdiv_bg:preview_close', 'POST', '/api/exdiv-arb/bitget-koru/preview/close', 'readonly_preview', 'Bitget 50× 四腿平仓只读预览，不下单'),
  exempt('exdiv_bg:preview_rebalance', 'POST', '/api/exdiv-arb/bitget-koru/preview/rebalance', 'readonly_preview', 'Bitget 50× 四腿调平只读预览，不下单'),
  exempt('exdiv_bg:preview_repair', 'POST', '/api/exdiv-arb/bitget-koru/preview/repair', 'readonly_preview', 'Bitget 50× 四腿修复只读预览，不下单'),

  // ---- AI 每日汇报只读运行与已存机器人推送（凭据增删已纳管 alert_fallback，src/daily-report/http.ts） ----
  exempt('daily_report:run', 'POST', '/api/daily-report/run', 'readonly_refresh', '手动触发一次只读 AI 每日汇报生成'),
  exempt('daily_report:cancel', 'POST', '/api/daily-report/cancel', 'monitor_control', '取消运行中的只读 AI 每日汇报任务'),
  exempt('daily_report:settings', 'POST', '/api/daily-report/settings', 'monitor_control', '调整 AI 每日汇报定时排程设置，不更改 Webhook 凭据'),
  exempt('daily_report:robot_test', 'POST', '/api/daily-report/robot/test', 'alert_preference', '向已保存的日报机器人发送测试卡片，不修改凭据'),
  exempt('daily_report:resend', 'POST', /^\/api\/daily-report\/reports\/[0-9A-Za-z_-]{8,64}\/resend$/, 'alert_preference', '向已保存的日报机器人重发历史只读日报卡片'),

  // ---- 离线回放与外部套利只读同步（src/replay/http.ts、src/service/analytics/http.ts） ----
  exempt('replay:run', 'POST', '/api/replay/run', 'observe_or_paper', '纯离线历史行情回放与多策略模拟计算，不联网、不下单'),
  exempt('analytics:external_arb_sync', 'POST', '/api/analytics/external-arb/sync', 'readonly_refresh', '触发外部与链上套利只读归因数据同步（不改观察钱包列表）'),
];

function routePatternMatches(pattern: string | RegExp, canonicalPath: string): boolean {
  return typeof pattern === 'string' ? pattern === canonicalPath : pattern.test(canonicalPath);
}

/** 查询与某写路由匹配的显式豁免条目（对版本化与含点段写入口先规范化）。 */
export function matchExemptWriteRoutes(
  method: string,
  rawPath: string,
  exemptRoutes: readonly ExemptWriteRoute[] = EXEMPT_WRITE_ROUTES,
): ExemptWriteRoute[] {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') return [];
  const canonicalPath = normalizeWritePath(rawPath);
  return exemptRoutes.filter(rule => rule.method === upper && routePatternMatches(rule.path, canonicalPath));
}

export interface AuditWriteRoutePolicyOptions {
  readonly classify?: (method: string, path: string) => HighRiskMatch | null;
  readonly exemptRoutes?: readonly ExemptWriteRoute[];
  readonly highRiskEntries?: readonly HighRiskPolicyEntry[];
  readonly checkDeadHighRiskEntries?: boolean;
}

/**
 * 审计服务端实际注册的全部写路由：
 * 1. 每条写路由必须恰好命中高危规则或显式豁免规则之一（既不能未分类，也不能双边冲突）；
 * 2. 原路径与版本化写路径（/api/trade-requests/v1/write/*）的分类、规范路径和 2FA 要求必须完全一致；
 * 3. 豁免清单与高危策略清单均不得存在未命中任何真实路由的死条目。
 */
export function auditWriteRoutePolicy(
  routes: readonly AuditedWriteRoute[],
  options: AuditWriteRoutePolicyOptions = {},
): WriteRoutePolicyAuditReport {
  const classify = options.classify ?? classifyHighRiskWrite;
  const exemptRoutes = options.exemptRoutes ?? EXEMPT_WRITE_ROUTES;
  const highRiskEntries = options.highRiskEntries ?? HIGH_RISK_POLICY_ENTRIES;
  const checkDeadHighRisk = options.checkDeadHighRiskEntries ?? true;

  const seenExemptIds = new Set<string>();
  const duplicateExemptIds: string[] = [];
  for (const rule of exemptRoutes) {
    if (seenExemptIds.has(rule.id)) duplicateExemptIds.push(rule.id);
    else seenExemptIds.add(rule.id);
  }

  const hitExemptIds = new Set<string>();
  const hitHighRiskIds = new Set<string>();
  const unclassified: { source: string; method: string; path: string }[] = [];
  const overlapping: { source: string; method: string; path: string; highRiskCategory: string; exemptId: string }[] = [];
  const duplicateExemptMatches: { source: string; method: string; path: string; exemptIds: readonly string[] }[] = [];
  const versionMismatch: { source: string; method: string; path: string; versionedPath: string; detail: string }[] = [];

  let highRiskCount = 0;
  let exemptCount = 0;

  for (const route of routes) {
    const canonical = normalizeWritePath(route.path);
    const highRisk = classify(route.method, route.path);
    const exemptHits = matchExemptWriteRoutes(route.method, route.path, exemptRoutes);
    for (const hit of exemptHits) hitExemptIds.add(hit.id);

    if (checkDeadHighRisk && highRisk) {
      for (const entry of highRiskEntries) {
        if (entry.category === highRisk.category && routePatternMatches(entry.path, canonical)) {
          hitHighRiskIds.add(entry.id);
        }
      }
    }

    if (exemptHits.length > 1) {
      duplicateExemptMatches.push({
        source: route.source,
        method: route.method,
        path: route.path,
        exemptIds: exemptHits.map(item => item.id),
      });
    }

    if (highRisk && exemptHits.length > 0) {
      overlapping.push({
        source: route.source,
        method: route.method,
        path: route.path,
        highRiskCategory: highRisk.category,
        exemptId: exemptHits[0]!.id,
      });
    } else if (!highRisk && exemptHits.length === 0) {
      unclassified.push({ source: route.source, method: route.method, path: route.path });
    } else if (highRisk) {
      highRiskCount += 1;
    } else {
      exemptCount += 1;
    }

    if (route.versionedPath) {
      const versionedHighRisk = classify(route.method, route.versionedPath);
      const versionedExempt = matchExemptWriteRoutes(route.method, route.versionedPath, exemptRoutes);
      const hrSame = (highRisk === null && versionedHighRisk === null) || (
        highRisk !== null
        && versionedHighRisk !== null
        && highRisk.category === versionedHighRisk.category
        && highRisk.canonicalPath === versionedHighRisk.canonicalPath
        && highRisk.requireTotpWhen2fa === versionedHighRisk.requireTotpWhen2fa
      );
      const exSame = exemptHits.map(item => item.id).join(',') === versionedExempt.map(item => item.id).join(',');
      if (!hrSame || !exSame) {
        versionMismatch.push({
          source: route.source,
          method: route.method,
          path: route.path,
          versionedPath: route.versionedPath,
          detail: `原路径(${highRisk?.category ?? exemptHits[0]?.id ?? 'unclassified'}) 与版本化路径(${versionedHighRisk?.category ?? versionedExempt[0]?.id ?? 'unclassified'}) 策略不一致`,
        });
      }
    }
  }

  const deadExemptRules = exemptRoutes.filter(rule => !hitExemptIds.has(rule.id)).map(rule => rule.id);
  const deadHighRiskEntries = checkDeadHighRisk
    ? highRiskEntries.filter(entry => !hitHighRiskIds.has(entry.id)).map(entry => entry.id)
    : [];

  const ok = unclassified.length === 0
    && overlapping.length === 0
    && duplicateExemptMatches.length === 0
    && duplicateExemptIds.length === 0
    && versionMismatch.length === 0
    && deadExemptRules.length === 0
    && deadHighRiskEntries.length === 0;

  return {
    ok,
    totalRoutes: routes.length,
    highRiskCount,
    exemptCount,
    unclassified,
    overlapping,
    duplicateExemptMatches,
    duplicateExemptIds,
    versionMismatch,
    deadExemptRules,
    deadHighRiskEntries,
  };
}

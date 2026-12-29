# Alpha 老币二次窒息洗盘补充池与非 EVM 轻量晋级审查与验收

2026-12-30。风险等级 R2（扩展 `#/token-regime` 只读公开追踪范围与轻量晋级判断、无 SQLite 表结构迁移、新增默认关闭的飞书告警开关，不涉及实盘下单、凭据边界、写路由鉴权或部署脚本）。回滚基线为已签名发布的 [v0.414.1](https://github.com/hxx344/trading-platform/releases/tag/v0.414.1)（`eb549886`）；新增 JSON 字段与 `non_evm_light` 穿透状态均对旧版向后兼容，旧版忽略未知键并将未知穿透状态安全降级为 `unpenetrated`。

## 范围和证据

- 覆盖区间 `eb549886..97d14b58`（两笔实现与修复提交，共 21 个文件）：
  - `d3103f2c`：落地升级 1（`>180d` 老币二次窒息洗盘补充池，`ALPHA_CONTROL_OLD_WASHOUT_MAX_TRACKED = 20`，不挤占 `0–180d` 80 槽核心池，45–90d 优先防饥饿调度、K 线先行短路、`H7_OLD_WASHOUT_CYCLE`、`pruneAndCheckpoint` 改为 `discovered_at < ? AND updated_at < ?`、前端「老币洗盘 (>180天)」页签与 `alphaControlOldWashoutEnabled` 默认关闭告警）与升级 2（`sui`/`solana` 轻量晋级状态 `non_evm_light` + `nonEvmManualReview: true`，严格要求 OKX Web3 Top100 完整且活仓总和 `<=105%`、`top50 >= 95%`、极低韩所/国际所/桥/DEX LP、修复 GoPlus Sui/Solana 缺关键权限字段误判 `CLEAN`、零伪造 EVM 合约/EOA 拆分，在类型、前端、飞书卡片显式标注「非 EVM 需人工复核」）。
  - `97d14b58`：收敛首轮独立只读 R2 审查 6 项 P2 与全部 5 项 P3，并修复 `alerts.ts` 误引 `alpha-control-rules.ts` 导致 `TokenRegimePage-*.js` 触犯 `test/cap-yt-dump.test.ts` 零地址隔离门禁的缺陷。
- 主要涉及文件：`src/token-regime/alpha-control-{types,rules,clients,scanner}.ts`、`src/token-regime/{alerts,feed,store}.ts`、`src/read-projections.ts`、`scripts/dev-token-regime.ts`、`web/src/token-regime/{token-regime-form.ts,TokenRegimeAlphaControlPanel.tsx,TokenRegimeAlertsPanel.tsx,TokenRegimeHeader.tsx,TokenRegimePage.tsx}`、`test/{token-regime-alpha-control,token-regime-alerts,read-token}.test.ts`、`web/test/token-regime-form.test.mjs`、`web/browser/token-regime.test.mjs` 与 `docs/{token-regime,module-index}.md`。

## 独立只读审查

两轮审查均由上下文与作者完全隔离的独立只读子代理完成；首轮全量审查 `eb549886..d3103f2c`，二轮由全新只读审查员仅增量核查 `d3103f2c..97d14b58`。

| 轮次及范围 | 等级 | 发现与处理 |
| --- | --- | --- |
| 首轮全量 `eb549886..d3103f2c` | P0 / P1 | **0 / 0**（已核实非 EVM 零伪造拆分、`rawTop100LiveSum <= 105%`、`>180d` 严格边界、KPI 隔离、45–90d 防饥饿、`anySignal`/L089、零地址契约、飞书路由正则 `token-regime-progress`）。 |
| 首轮全量 | P2（已修复 6） | ① `inRejectCooldown` 补 `!prev.cycle.isSuffocatedWashout`（`97d14b58`）；② 日线瞬时 `null` 复用旧快照保留原 `deepScannedAt`、重算 `hiddenKoreanColdWalletSuspected` 并加 `oldWashoutKlineRetryAt` 30m 退避（`97d14b58`）；③ `preferFullHistory` 改为第 1 槽现货、第 2 槽优先 `bn_fut`（`97d14b58`）；④ 老币池徽章分子分母统一为全池口径 `candidateInOldWashout / oldWashoutTrackedCount`（`97d14b58`）；⑤ 抽出 `emitAlphaControlCard` 并从零地址 `alpha-control-types.ts` 导入 `isOldWashoutAlphaRecord`（`97d14b58`）；⑥ 补齐 `ageDays=180`、`sorted.length=79/80`、`rawTop100LiveSum` 临界、`Pump.fun` 正则与 `deepScanBatchSize=1` 等边界断言及本文档。 |
| 首轮全量 | P2（已登记 2） | ① **P2-4**：`read-projections.ts` / `alerts.ts` 的 `PUBLIC_LONG_HEX_RE` 未截断文本内嵌 Solana Base58 长地址（公开 Mint 非凭据，不碰全局正则以避免影响 `alphaKey` 或其他模块标识）；② **P2-6**：`parseGoPlusSolanaPayload` 未将 `transfer_fee_upgradable === null` 判为 `UNKNOWN`（未跑实盘 `probes/`，避免误杀缺 Token-2022 字段的经典 SPL 代币，待实盘样本核实后再收紧）。 |
| 首轮全量 | P3（已修复 5） | 删除未用 `oldWashoutPoolCount`；补 `validFdv > 0` 守卫；`pump\.?fun`；H1 兜底文案补 `krw/perp/unlock`；区分 Sui 与非 Sui 韩所冷仓种子提示及老币池空态 `H1–H7`。 |
| 二轮增量 `d3103f2c..97d14b58` | P0 / P1 | **0 / 0**（无需升级深审；修复项闭环且 `alerts.ts` 零地址隔离由 `test/cap-yt-dump.test.ts` 验证）。 |
| 二轮增量 | P2 / P3（收尾补齐与登记） | ① 修复后同实例 `oldWashoutKlineRetryAt` 30m 退避与到期恢复测试断言已补入 `test/token-regime-alpha-control.test.ts` 并实测通过；② 登记 3 项低风险 P3（`pendingDeepScanCount` 未扣减退避项、`oldWashoutKlineRetryAt` 仅随 20 槽轮替极慢增长、`reusePriorHoldersAndSecurity` 时仍推进 `meta.lastDeepScanAt` 且有 24h 告警冷却兜底）。 |

## 验证及限制

- **Windows 原生检查（未用 WSL）**：
  - `d3103f2c`：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`pnpm build:web`、`test/token-regime-{alpha-control,alerts}.test.ts`、`test/read-{token,view}.test.ts`、`test/cap-yt-dump.test.ts`、`test/security-audit.test.ts`、`web/test/token-regime-form.test.mjs`、`web/browser/token-regime.test.mjs`（11/11，1280×800 与 390×844）与 `git diff --check` 全部通过。
  - `97d14b58`：`pnpm check`（5/5）、`pnpm build:web`（`✓ built in 959ms`）、`test/cap-yt-dump.test.ts`、`test/token-regime-alerts.test.ts`、`test/token-regime-alpha-control.test.ts`、`web/browser/token-regime.test.mjs`（11/11，同一 UI 代码于 `alerts.ts` 导入路径调整前通过）与 `git diff --check` 全部通过。
  - 审查记录与退避断言补齐提交：`test/token-regime-alpha-control.test.ts` 定向复测与 `git diff --check` 通过。
- **未运行与待观察项**：
  - 全量 `pnpm test`、全量浏览器分片与 Linux 平台专项验收交由主线 GitHub Actions CI（`ci.yml`）与签名发布工作流（`release.yml`）执行。
  - 未在本地向真实外网 Binance Alpha / GoPlus / OKX Web3 / Bitget / Gate / Upbit / Bithumb 发起实盘抓取；服务器升级后建议观察老币补充池实际命中率、K 线先行短路跳过比例及 Solana 经典 SPL vs Token-2022 的 GoPlus 返回字段（对应 P2-6）。

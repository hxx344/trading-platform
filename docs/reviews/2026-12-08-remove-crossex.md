# 彻底移除 Gate CrossEx 模块两轮独立 R3 审查记录

2026-12-08，**R3 高风险**（涉及生产配置/密钥与 `disabledModules` 校验边界、执行面与行情服务模块装配、只读令牌白名单与脱敏、工作台导入与合约价差监控、每日汇报采集、前端页面与样式，以及 `deploy/install.sh`、`deploy/component-digests.mjs`、`deploy/test-install.sh` 与 `deploy/test-platform-systemd.sh` 部署验收脚本）。

- **提交范围**：`702b22b6..3ae800a8`（已变基至 `origin/main` `v0.213.0`）
- **删除文件**：`src/crossex/`（5 个文件）、`src/vendor/crossex/`（迁出 `node-ws.mjs` 后 39 个文件）、`src/service/{crossex,crossex-config,import-crossex}.ts`、`src/monitor/perpetual-crossex-store.ts`、`src/vendor/perpetual-{crossex-*,spot-transfer.*,opportunities*}`（11 个文件）、`src/market/{venue-feeds,venue-protocol}.ts`、`src/service/remote-venue-feeds.ts`、`web/src/crossex/`（迁出 `decimal.d.mts` 后 60 个文件）、`web/src/{CrossExImportButton.tsx,PerpetualCrossExSettings.tsx,PerpetualPushToggle.tsx,crossex-import.ts,use-perpetual-crossex-settings.ts}`、`test/crossex/`（19 个文件）、`web/test/crossex/`（13 个文件）、`test/{crossex-service,crossex-display-depth,venue-feeds}.test.ts`、`test/perpetual/{perpetual-crossex-filter,perpetual-crossex-v2,perpetual-opportunities,opportunity-integration}.test.mjs`、`web/test/perpetual/crossex-import.test.mjs`、`scripts/dev-crossex.ts`、`docs/crossex.md`
- **迁移与保留**：
  - `web/src/crossex/decimal.d.mts` 迁至 `src/vendor/decimal.d.mts`（保留 `src/vendor/decimal.mjs` 供 `chain-arb` 使用）；
  - `src/vendor/crossex/node-ws.mjs` 迁至 `src/vendor/node-ws.mjs`（更新 `src/vendor/perpetual-depth.mjs` 导入）；
  - 保留 `src/vendor/gate.{mjs,d.mts}`、`src/vendor/perpetual-exchanges.mjs` 中 Bybit `identityVerified` 判定集合（重命名为 `STANDARD_CRYPTO`）、`crossExchange`（双腿跨所）与 `crossExpiry`（期权跨期）、以及历史留痕 `docs/reviews/**` 与 `LESSONS.md`。
- **回滚版本**：`v0.213.0`（`sudo bash install.sh --version v0.213.0`）。不自动删除服务器数据目录中的历史 `crossex.sqlite`、`perpetual-crossex-settings.json` 与 `notify.sqlite` 旧 `crossex-*` 行（`openAlertSettings` 已对未知类别静默忽略保留）。

## 关键设计与兼容边界

1. **配置与密钥 fail-closed 边界**：
   - `src/service/config.ts` 移除 `crossex` 与 `secrets.gate`（全仓核实 `secrets.gate` 仅 CrossEx 使用，`asset` 与 `chain-arb` 均不读取），保留严格校验并对残留 `config.crossex`、`disabledModules` 含 `'crossex'`、`secrets.gate` 抛出明确中文清理提示；保留主线 `v0.212.0` 对历史 `ondo` 配置的平滑忽略兼容。
   - `parseServiceSecrets` 同步收敛为 5 参签名并全仓对齐。
2. **合约价差监控与前端样式迁移**：
   - 彻底移除 CrossEx 筛选、现货充提核验、推送开关及 `/api/monitor/perpetual/{crossex-settings,opportunities,opportunities-v2}`，保留排名/全部报价、筛选、浏览器端自选与组合屏蔽（`blockedPairs`）、机会提醒、图表、持仓跟踪与「原生套利」导入按钮。
   - `MonitorPerpetual.tsx` 与 `perpetual.css` 将交易入口列标识统一迁移至 `data-column="tradeEntry"` 与 `.scanner-native-import`，列宽收敛为单入口 `114px`（`104px` 轨道）。
3. **部署与 CI 清理**：
   - `deploy/install.sh` 移除 `--crossex`；`deploy/component-digests.mjs` 移除 CrossEx 映射与 `import-crossex`；`deploy/test-install.sh` 改用 `opportunity-alerts.json` 验证 `--monitor-settings` 交接与重复导入保护；`deploy/test-platform-systemd.sh` 与 `.github/workflows/ci.yml` 移除 `vendor/crossex/*` 项；`src/market/{venue-feeds,venue-protocol}.ts` 与 `src/service/remote-venue-feeds.ts` 在 Ondo 与 CrossEx 均移除后无运行时调用方，一并清理。

## 独立只读审查记录

- **首轮两路独立 R3 审查（高深度模型，`532d2c52..c16632fc`）**：
  - 后端/部署/鉴权路与前端/文档路均确认本次 CrossEx 删除代码本身无 P0/P1 逻辑缺陷。
  - 发现 **1 项 P1**（分支基线落后推进至 `v0.213.0` 的 `origin/main`，且部分测试桩沿用了主线已删的 `ondo`）、**1 项 P2**（`docs/frontend.md` 合约价差节仍残留「屏蔽币种」与「跨所对冲预填」）与 **4 项 P3**（`src/monitor/perpetual.ts` 无用 `fxTimer`/`refreshFx`/`fxRefreshMs`、`test/read-token.test.ts` 补 `crossex-settings` 显式拒绝断言、`node-ws.mjs`/`decimal.d.mts` 注释残留、`docs/feishu-alerts.md` 类别计数过时）。
  - 全部问题已在变基至 `702b22b6`（`v0.213.0`）的 `3ae800a8` 中闭环修复，同时联动清理主线新增 `daily-report` 中的 CrossEx 采集项及无调用方的 `venue-feeds` 文件组。
- **二轮增量独立只读复审（`702b22b6..3ae800a8`）**：
  - 逐项核实一轮 P1/P2/P3 闭环、主线 `v0.210.0–v0.213.0` 改动与 Ondo 兼容完好、`daily-report` 联动与脱敏断言迁移、`venue-feeds` 删除零残留、`parseServiceSecrets` 全仓 5 参对齐、`docs/mcp.md` 回滚锚点原句保留，确认 **P0=0 / P1=0 / P2=0**，通过。

## 已运行

- 本机 Windows 原生：`pnpm check`；`pnpm build:web`；22 个核心受影响单测（241 项，含 `daily-report-collector`、`module-switch`、`read-token`、`rollback-preview`、`mcp-readonly`、`control-transport`、`monitor-perpetual`、`trading-module-manifest`、`alert-integration`、`web/test/api.test.mjs` 等）+ `test/service.test.ts`（配置/装配/Ondo 兼容/CrossEx fail-closed 10 项）+ `test/perpetual/*.test.mjs`、`web/test/*.test.mjs`、`test/chain-arb*.test.ts` 全部通过。
- 浏览器验收：Playwright 回归（`web/browser/{monitor,loading,monitor-loading}.test.mjs` 8 项）+ Chrome 1280×800 与 390×844 替身预览（`scripts/dev-monitor.ts`、`scripts/dev-settings.ts` 核实合约价差页、`tradeEntry` 按钮列、设置页与 `#/crossex` 兜底路由无报错且零 CrossEx 残留）。

## 未运行（交由 Ubuntu CI 验证）

- Windows 不支持的 POSIX 权限/`symlink`/`fsync`/`flock` 单测、`deploy/test-install.sh`（8 组）与 `deploy/test-platform-systemd.sh`（9 组真实 systemd 服务验收），推送前先在分支触发 `ci.yml -f install_full=true` 全量通过后再原子推 `main` 与发布标签。

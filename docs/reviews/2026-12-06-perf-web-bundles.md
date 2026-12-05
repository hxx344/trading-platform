# R2 独立代码审查记录：多页前端拆包、图标合包与 MAX_ASSETS 扩容

- **日期**：2026-12-06
- **范围**：工作树 `D:\trading-platform-perf-bundles`（分支 `perf/web-bundles`，基线 `1202f463` `v0.184.0`）全部改动：
  - 构建与服务端资源限制：`web/vite.config.ts`、`src/web-assets.ts`、`test/web.test.ts`
  - 共享模块抽离与组件边界：`web/src/trading-shared.tsx`（新增）、`web/src/LazyBoundary.tsx`、`web/src/asset-connection-form.ts`、`web/src/asset-import-gate.ts`
  - 业务页面拆包与按需加载：`web/src/OilPage.tsx`、`web/src/HynixPage.tsx`、`web/src/HynixBalance.tsx`、`web/src/GoldOilPage.tsx`、`web/src/NativeSpreadPage.tsx`、`web/src/OptionsPage.tsx`、`web/src/MonitorPerpetual.tsx`、`web/src/PerpetualQuality.tsx`、`web/src/crossex/CrossexPage.tsx`、`web/src/AssetPage.tsx`、`web/src/AssetConnections.tsx`、`web/src/AssetImport.tsx`
  - 审查记录：`docs/reviews/2026-12-06-perf-web-bundles.md`（本文件）
- **等级与审查方式**：**R2**。不涉及实盘下单逻辑、凭据鉴权、安装激活脚本或数据库表结构变更，主要影响前端拆包、图标独立分包、静态资源上限与动态加载边界。采用「作者自审 + `research` 独立只读子代理对照 `docs/code-review.md` D1–D7 审查 + 问题修复后复验」。
- **回滚版本**：`v0.186.0`（合入发布版本 `v0.186.1`，执行 `sudo bash install.sh --version v0.186.0` 即可无损回滚，无需迁移配置或数据；四路全量合入后 `web/dist/assets` 总文件数为 `104 / 192`）。

## 一、独立审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0（2 项已修复），P3 = 0（2 项已修复）**，满足 R2 合并门槛。

### 已核实的正确项

1. **`web/vite.config.ts` 图标合包与 CSP 一致性**：新增 `{ name: 'vendor-icons', test: /[\\/]node_modules[\\/]lucide-react[\\/]/ }`，与 `vendor-react` 口径一致；`assetsInlineLimit: 0` 与 `modulePreload: { polyfill: false }` 保持不变，产物不含内联脚本或样式，满足 CSP。
2. **`src/web-assets.ts` 资源扩容与静态安全边界**：`MAX_ASSETS` 从 `96` 调整至 `192`，适配多页拆包后产出的 `97` 个文件；`MAX_INDEX_BYTES`（`64 * 1024`）、`MAX_ASSET_BYTES`（`4 * 1024 * 1024`）、`MAX_TOTAL_BYTES`（`16 * 1024 * 1024`）及文件类型/普通文件校验保持不变。
3. **`web/src/trading-shared.tsx` 共享抽离与四市场语义一致**：从 `OilPage.tsx` 抽离 `PositionsPanel`、`FourLegPreviewCard`、`FourLegInputs`、`JobsSection`、`SyncLine`、`Choice`、`staleness` 等共享逻辑，四市场（`oil`、`hynix`、`goldoil`、`native`）各自独立显式引入 `./trading.css`，切断 `HynixPage`、`HynixBalance`、`GoldOilPage`、`NativeSpreadPage` 对 `OilPage` 的静态依赖。
4. **全部懒加载边界与状态安全**：
   - `OilPage` 懒加载 `OilRules`、`OilPnl`；`HynixPage` 懒加载 `OilRules`；`NativeSpreadPage` 懒加载 `MonitorVariationalSession`。
   - `OptionsPage` 懒加载 `PerformancePane`、`RfqPane`、`IvPane`，彻底隔离 `crypto-*` 至 `OptionsRfq`；`OptionsRfq` 保持不套 `memo` 以保留 2s 报价过期倒计时刷新。
   - `MonitorPerpetual` 懒加载 `QualityEvidence`、`PerpetualFeeSettings`、`PerpetualExecution`、`PerpetualExit`、`PerpetualManualPairs`、`PerpetualCrossExSettings`、`PerpetualPreferencesTransfer`、`PerpetualHealth`、`PerpetualAlerts`、`PerpetualChart`、`PerpetualPaper`、`FundingRanking`，折叠工具区按 `toolsVisited` 延后挂载并随 `openTool` / `configureAlert` / `<details>` 展开联动激活。
   - `CrossexPage` 懒加载 `TradingTerminal`、`ManualHedgePanel`、`SettingsForm`、`HistoryPanel`、`TradeReview`、`CancelReview`。
   - `AssetPage` 经由 `asset-connection-form.ts`、`asset-import-gate.ts` 解耦纯常量与门控工具后，懒加载 `ConnectionsView` 与 `ImportPanel`。
5. **待核实事项闭合**：独立审查提及的浏览器双视口验证已由主代理在 `127.0.0.1:4742` 三路替身完成（详见第三节）；`docs/frontend.md` 依本次并行收尾范围约定保持不变。

### 问题与处理

| 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- |
| P2 | `web/src/crossex/CrossexPage.tsx`、`web/src/LazyBoundary.tsx` | `TradeReview`/`CancelReview` 的 `<LazyBoundary><Suspense fallback={null}>` 放在 `.crossex-main` 和 `<footer>` 之外，分块加载中无反馈，加载失败时错误提示落在页脚下方且缺少清除 `preview`/`cancelSelection` 以解除持仓平仓禁用的出口 | 已修复：`LazyBoundary` 增加可选 `onDismiss`/`dismissLabel`，并将两个弹窗边界移入 `.crossex-main` 顶部通知区，补充可取消的加载提示条与「关闭」恢复按钮 |
| P2 | `web/src/AssetPage.tsx` | 点击开启「原表导入面板」后在 `ImportPanel` 分块异步挂载执行 `gate.hold()` 前的窗口期（或分块加载失败滞留期间），60s 自动轮询仅检查 `!gate.held` 而未同步检查 `importOpen` 状态 | 已修复：增加 `importOpenRef` 并在打开/关闭/切页时同步维护，自动轮询 `refresh()` 改为同时检查 `!importOpenRef.current && !gate.held` |
| P3 | `web/src/MonitorPerpetual.tsx`、`web/src/PerpetualQuality.tsx` | `QualityCell` 在两文件中存在重复定义 | 已修复：移除 `PerpetualQuality.tsx` 中已不再被外部使用的 `QualityCell` 导出并更新文件头注释 |
| P3 | `test/web.test.ts` | `checkIsolation` 仅校验 1 跳直接静态导入且缺少 `MAX_ASSETS = 192` 上限加载/拒收边界测试 | 已修复：`checkIsolation` 改为 BFS 传递闭包全量静态依赖扫描，并补充 192 个资源允许加载、193 个资源抛出 `页面文件过多（193 个）` 拒绝的边界测试 |

## 二、构建产出与 Chunk 体积（修复后终版）

- **`web/dist/assets` 总文件数**：`97` 个（低于 `MAX_ASSETS = 192`；此前旧上限 `96` 已不足），`web/dist/index.html` `0.78 kB`（gzip `0.40 kB`）。
- **基础与共享分包**：
  - `index-BvK9A1EV.js`：`210.51 kB`（gzip `68.13 kB`）
  - `vendor-react--p0Rz6-5.js`：`189.52 kB`（gzip `59.59 kB`）
  - `vendor-icons-CYsglyZt.js`：`17.09 kB`（gzip `6.12 kB`）
  - `trading-DpT4iwLh.js`：`35.10 kB`（gzip `11.74 kB`），`trading-Cg_IWuEL.css`：`33.12 kB`（gzip `5.58 kB`）
- **目标页面主 Chunk 与懒加载 Chunk**：
  - `OilPage`：主块 `OilPage-CI1aPztS.js` `27.73 kB`（gzip `8.72 kB`）；懒加载 `OilRules-D7afImxv.js` `22.96 kB`（gzip `8.81 kB`）、`OilPnl-B0C502yV.js` `13.61 kB`（gzip `4.64 kB`）
  - `HynixPage`：主块 `HynixPage-il9gbSox.js` `55.05 kB`（gzip `15.44 kB`）；共用懒加载 `OilRules-D7afImxv.js` `22.96 kB`
  - `GoldOilPage`：主块 `GoldOilPage-3QCPiNnV.js` `31.20 kB`（gzip `10.30 kB`）
  - `NativeSpreadPage`：主块 `NativeSpreadPage-CVLfpX8v.js` `65.76 kB`（gzip `19.32 kB`）；懒加载 `MonitorVariationalSession-BqUq5ucw.js` `16.36 kB`（gzip `6.14 kB`）
  - `OptionsPage`：主块 `OptionsPage-qx9KcAYI.js` `63.01 kB`（gzip `19.95 kB`）；懒加载 `OptionsPerformance-cC4CRAtY.js` `8.68 kB`（gzip `3.77 kB`）、`OptionsRfq-BSh01FPC.js` `13.61 kB`（gzip `5.42 kB`，隔离 `crypto-D8zagqNs.js` `12.66 kB` / gzip `6.08 kB`）、`OptionsIv-D3spQ7FO.js` `29.22 kB`（gzip `8.76 kB`）
  - `MonitorPerpetual`：主块 `MonitorPerpetual-C6cE3PiZ.js` `148.41 kB`（gzip `48.14 kB`）；懒加载 `PerpetualQuality-ChD_Y-Pc.js` `14.24 kB`、`PerpetualFeeSettings-C3Cfe4z-.js` `2.07 kB`、`PerpetualExecution-D1QaMULz.js` `5.66 kB`、`PerpetualExit-DRbGP-yW.js` `10.84 kB`、`PerpetualManualPairs-BQx-0thJ.js` `7.67 kB`、`PerpetualCrossExSettings-DDE02SSJ.js` `4.01 kB`、`PerpetualPreferencesTransfer-COlPguFg.js` `7.14 kB`、`PerpetualHealth-C8rLIhrB.js` `5.36 kB`、`PerpetualAlerts-Cu-suD2p.js` `12.24 kB`、`PerpetualChart-BXcAjXZl.js` `35.35 kB`、`PerpetualPaper-DPlnNvGt.js` `21.70 kB`、`FundingRanking-B2qa7DnE.js` `5.25 kB`、`PerpetualHolding-fMP9t3Xg.js` `3.54 kB`、`PerpetualTrend-DC9roKeY.js` `2.74 kB`
  - `CrossexPage`：主块 `CrossexPage-BibXtRTF.js` `106.81 kB`（gzip `33.90 kB`）；懒加载 `TradingTerminal-CNTLCuHW.js` `24.59 kB`、`ManualHedgePanel-BQ0BtdY6.js` `35.33 kB`、`HistoryPanel-Db1ydoFY.js` `4.98 kB`、`SettingsForm-D1QCo-jM.js` `5.74 kB`、`TradeReview-GT0l3O-k.js` `9.45 kB`
  - `AssetPage`：主块 `AssetPage-Bhm-H2e1.js` `61.50 kB`（gzip `18.17 kB`）；懒加载 `AssetConnections-CZzLTkI-.js` `15.59 kB`（gzip `5.49 kB`）、`AssetImport-o2vr_Ulf.js` `3.37 kB`（gzip `1.82 kB`）

## 三、验证汇总

### 已运行

- **类型检查与页面构建（修复后终版复验）**：`pnpm check` 与 `pnpm build:web`（Vite 8.2.2，520ms）通过，`web/dist/assets` 共 97 个文件。
- **前端与静态资产快速单测（修复后终版复验）**：
  - `test/web-css.test.ts`、`test/hynix-balance-page.test.ts`、`test/oil-form.test.ts`、`test/oil-rules-form.test.ts`、`test/options-form.test.ts`、`test/asset-format.test.ts`、`test/architecture.test.ts` 及 `web/test/*.test.mjs`、`web/test/crossex/*.test.mjs`、`web/test/perpetual/*.test.mjs`：**502 项全通过**（0 失败，0 跳过）。
  - `node --test --test-reporter=dot test/web.test.ts`：**14 项中 13 项通过**（含新增 `MAX_ASSETS = 192` 上限测试、公共提取与传递闭包分包隔离检查），1 项因 Windows 非管理员 `symlinkSync EPERM` 按预期失败。
- **本地替身双视口浏览器验收（`playwright-cli` 监听 `127.0.0.1:4742`，`1280×800` 与 `390×844`；执行于审查问题修复前最终核心代码）**：
  1. `node scripts/dev-monitor.ts --seed-native --port 4742`：
     - `#/native-spread` 首屏不加载 `MonitorVariationalSession` / `OilPage`；点击「配置 Var token」后按需加载 `MonitorVariationalSession`；切入 `?monitor=perpetual#/monitor` 首屏不含工具区懒加载块，展开「监控工具与设置」后按需加载 `PerpetualManualPairs` / `PerpetualCrossExSettings` / `PerpetualPreferencesTransfer` / `PerpetualFeeSettings`。双视口均零整页横向溢出（`scrollWidth === innerWidth`），零 JS/React/CSP 报错（控制台仅替身未挂的 `/api/update`、`/api/host`、`/api/read-token` 等可选接口 404/503）。
  2. `node scripts/dev-options-iv.ts --port 4742 --with-desk`：
     - `#/options`、`#/options/positions`、`#/options/orders` 仅加载 `OptionsPage` 主块；切换至 `收益`、`组合询价`、`IV 监控` 时分别按需加载 `OptionsPerformance`、`OptionsRfq`（含 `crypto-*`）、`OptionsIv`。双视口六页签全部零横向溢出，零 JS/React/CSP 报错。
  3. `node scripts/asset-demo.ts --data-dir <temp> --port 4742`：
     - `#/asset` 首屏不加载 `AssetConnections`、`AssetImport`、`MonitorVariationalSession`；切换至「交易所连接」按需加载 `AssetConnections` 与 `MonitorVariationalSession`（因 `asset-demo.ts` 导入模拟账本 `dataKind` 非 `example`，界面不展示示例数据「导入原表数据」入口，`AssetImport` 由静态隔离单测覆盖）。双视口四视图（总览、历史、出金、连接）全部零横向溢出，零 JS/React/CSP 报错。

### 未在本机运行

- `test/web.test.ts` 第 50 行符号链接拒绝用例（Windows 非管理员 `symlinkSync EPERM`，交由 Linux CI 验证）。
- 全量后端交易/同步锁/Python 测试（避免在 Windows 上触发长耗时锁与兼容挂起）及 Ubuntu `install.sh` / systemd 验收（交由 Linux CI 验证）。
- `CrossexPage` 与 `AssetImport` 真实渲染分支的交互式弹窗/导入点击（未修改源码构造强制失败/example 态，已通过源码静态检查、构建产物传递闭包测试及 `pnpm check` 覆盖；R2 审查修复仅涉及失败回退位置、门控 ref 与测试去重，浏览器基线已在修复前通过）。

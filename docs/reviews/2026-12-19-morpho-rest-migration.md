# Cap YT Morpho 降级修复与 Cap YT / Apyx Morpho REST Read API 迁移

2026-12-19，R2。回滚版本为 **`v0.328.2`**（基线 `5a4372a7`，无 SQLite DDL、配置文件或实盘执行器改动，可无损直接回退）。

## 范围与审查

- **提交区间与文件**：
  - 实际代码区间：`5a4372a7..309f717b`，其中首审基线 `5a4372a7..f659ed68`（`R1_SHA` = `f659ed68`），首审缺陷修复 `f659ed68..309f717b`（`FIX1_SHA` = `309f717b`），外加本审查记录提交。
  - 涉及文件：`src/eth/morpho-rest.ts`、`src/cap-yt/{contracts,model,clients,feed,alerts}.ts`、`src/apyx/{contracts,model,morpho,feed,alerts,abi,flash-loop-wallet}.ts`、`web/src/ApyxPage.tsx`、`scripts/{dev-cap-yt,dev-apyx}.ts`、`test/morpho-rest.test.ts`、`test/{cap-yt,cap-yt-alerts,apyx,apyx-page,apyx-alerts}.test.ts`、`test/helpers/apyx-fixtures.ts`、`web/browser/cap-yt.test.mjs`、`docs/{cap-yt,apyx}.md` 及本审查记录。
- **方案边界**：
  - 根因修复：`cap-yt` 原查询已弃用 GraphQL 端点（`blue-api.morpho.org/graphql`，2027-01-31 退役）中不存在的 `Market.oracleAddress` 字段导致持续 HTTP 400 并长期触发「链上核心池（GraphQL 降级）」告警。
  - 链上补齐：`cap-yt` 同块 Multicall3 补齐核心池 `AdaptiveCurveIrm.rateAtTarget(coreId)`（槽位 `[4]`，钱包余额移至 `i + 5`），离线复算核心池借贷 APY，使纯链上兜底不再缺失利率。
  - REST 迁移：新建零依赖共享只读客户端 `src/eth/morpho-rest.ts`，将 `cap-yt` 与 `apyx` 统一迁至官方 Morpho REST Read API（`https://api.morpho.org/v0`），含游标分页与 `listed=true` 白名单流（遵守 L093 不前进与上限检测）、`/state` 离线 IRM 复算、`/tokens/{selector}` 与 `/price` 有界缓存及 404/null 合法无价区分、单轮共享 `anySignal` 超时预算（L206）、HTTP 429 队列短路与 `Retry-After` 冷却、空未收录池跳过缓存及 `refreshNow` 穿透。
  - 范围外：未触及 `src/apyx/exec/*`、`src/apyx/flash-loop/*`、SQLite 表结构、凭据管理、`config.json`、`install.sh` 或服务器部署脚本。
- **两轮独立只读审查**：
  1. **首轮 R2 独立审查**（独立只读子代理，隔离作者上下文，审查 `5a4372a7..f659ed68`）：发现 **0 P0、3 P1、2 P2、3 P3**。
  2. **第二轮增量复审**（新开独立只读子代理，严格按增量模板复审 `f659ed68..309f717b`、8 项闭环清单、共享契约直接调用方与新增失败路径测试）：全部 8 项确认真实闭环，共享契约直接调用方无回归，本轮新增问题 **0 P0、0 P1、0 P2、0 P3**，无需升级深审，满足 R2 合入门槛。

## 发现与处置

| 级别与编号 | 触发与风险 | 修复与失败路径验证 |
| --- | --- | --- |
| P1-1 | `src/eth/morpho-rest.ts` `runBounded` 在阶段间/批次间遇 `roundSignal.aborted` 直接早退且未调用 `recordError`，导致 `firstError` 仍为 `null`、将半加载（`stateLoaded: false`）结果静默判为 `complete: true` | `src/eth/morpho-rest.ts:L487-L500` 拆分 `rateLimitState.err` 与 `roundSignal.aborted`，超时路径显式调用 `recordError('Morpho REST API 请求超时')`。覆以 `test/morpho-rest.test.ts`（`t.mock.timers` 阶段间超时用例，验证 `stateHits === 0`、`complete === false` 与超时文案） |
| P1-2 | `src/apyx/morpho.ts` `mergeMorphoMarkets` 在 `oc.source === 'onchain_fallback'` 且 REST `/blue/markets` 成功但 `/state` 失败时，以全 `null` 的 `restItem` 覆写新鲜链上余额与利用率并误标 `source: 'rest'` | `src/apyx/morpho.ts:L201-L228` 在 `restItem.supplyAssets === null && restItem.borrowApy === null` 时保留 `oc` 与 `onchain_fallback`；其余分支按 `restItem.X ?? oc.X` 兜底非空余额与利用率。覆以 `test/apyx.test.ts`（`onchain_fallback` + `/state` 500 保留链上余额/利用率与降级提示用例） |
| P1-3 | `src/eth/morpho-rest.ts` 先对资产数量四舍五入至 2 位再乘美元单价，导致高单价非稳定币（如 WBTC/WETH）小额持仓（`0.0049 WBTC = $490`）归零并在 `apyx` 被误滤，或 `0.996 WBTC` 跳变为 `$100,000` 误触告警 | `src/eth/morpho-rest.ts:L183-L187, L890-L920` 改用 `scaleBigInt(..., 8)` 高精度直算 USD，展示数量由 `roundAssetAmount` 对 `<1` 保留 6 位；`src/apyx/morpho.ts:L173-L179` 补齐 `(m.borrowAssets ?? 0) <= 0`。覆以 `test/morpho-rest.test.ts` 与 `test/apyx.test.ts` WBTC 精度及防误滤用例 |
| P2-1 | `src/cap-yt/clients.ts` 对发现结果硬截断 `.slice(0, 50)`，池数超过 50 时静默丢池而不标 `discoveryComplete: false` | `src/cap-yt/clients.ts:L1157` 移除 `.slice(0, 50)`，交由 `morphoRest` 分页上限统一约束并显式标记不完整 |
| P2-2 | 缺少阶段间超时、WBTC 精度、`onchain_fallback` `/state` 失败、`refreshNow` 透传 `bypassEmptyCache`、`Retry-After` HTTP-date/夹紧及错误脱敏测试 | 分别在 `test/morpho-rest.test.ts`、`test/apyx.test.ts`、`test/apyx-page.test.ts` 补齐 5 类回归与失败路径单测并全部运行通过 |
| P3-1 | `tokenMetaCache` FIFO 淘汰可能驱逐 `permanent: true` 的预置 `knownTokens` | `src/eth/morpho-rest.ts:L345-L361, L708-L714` 为 `setBounded` 增加 `canEvict` 跳过永久项 |
| P3-2 | 单轮快速正常完成时未立即清理 `anySignal` 超时计时器 | `src/eth/morpho-rest.ts:L435-L443, L992-L1035` 抽出 `roundRunner.execute` 并用 `try / finally { rateLimitAbort.abort(); }` 及时释放计时器与信号引用 |
| P3-3 | `src/apyx/morpho.ts` 外层 `catch` 未复用统一的地址/URL 脱敏函数 | `src/apyx/morpho.ts:L6, L335-L338` 改用 `formatMorphoRestError(error)` |

## 验收结果与未验证项

环境：Windows 原生 Node / pnpm 11.25.0（未启用 WSL）。

### 1. 实际运行并已通过的检查

- `pnpm check`：通过（`309f717b` 及本审查记录提交，含 TypeScript 类型检查与文档校验）
- `pnpm lint:ts`：通过（`309f717b`，生产文件 1181 个、测试文件 520 个，0 违规）
- `node --test --test-reporter=dot test/morpho-rest.test.ts test/cap-yt.test.ts test/cap-yt-alerts.test.ts test/apyx.test.ts test/apyx-page.test.ts test/apyx-alerts.test.ts`：全部通过（`309f717b`）
- `pnpm build:web`：通过（`f659ed68`，后续未改动 `web/`）
- `node --test --test-reporter=dot test/apyx-abi.test.ts test/apyx-flash-loop-engine.test.ts test/any-signal.test.ts web/test/cap-yt-form.test.mjs web/test/cap-yt-alerts-form.test.mjs web/test/apyx-exec-form.test.mjs`：全部通过（`f659ed68`，后续未改动对应源码）
- 无头 Chrome 浏览器验收（Windows 原生，1280 / 390 严格 CSP）：`web/browser/cap-yt.test.mjs` 与 `web/browser/apyx-vault-binding.test.mjs` 全部通过（`f659ed68`，后续未改动 `web/`）
- 外部接口探活：使用 `curl.exe` 实测 `https://api.morpho.org/v0/blue/markets`（`collateral_token`、`collateral_tokens`、`loan_token=1:<addr>`、`listed=true`）、`/state`、`/tokens/1:<addr>` 与 `/price` 响应字段及参数行为

### 2. 未验证项与边界说明

- **Linux 全量回归与部署测试**：本机为 Windows，未执行全量 `pnpm test` 及 POSIX / `install.sh` / systemd 专项检查，交由发布提交对应的 GitHub Actions 主线 CI（`ci.yml`）与签名发布工作流（`release.yml`）验证。
- **线上服务运行验收**：本次未连接或改动生产服务器，发布正式版后由用户自行更新服务器，并确认 `cap-yt` 健康卡片 Morpho 恢复绿色正常状态。

### 3. `v0.328.3` 主线 CI 检出架构基线环与 `v0.328.4` 补充修复

- `v0.328.3`（`dc96b231`）主线 CI（运行 `50497066029`）除 `test (6)` 的 `test/architecture.test.ts` 外其余任务全部通过；该用例检出跨模块运行期循环边 `src/apyx/abi.ts -> src/apyx/contracts.ts -> src/eth/morpho-rest.ts -> src/apyx/abi.ts`（因此 `v0.328.3` 未创建正式版附件）。
- 补充修复（R1，零逻辑变更）：将纯无依赖的 Morpho AdaptiveCurveIrm 利率公式与 `scaleBigInt` / `parseRawBigInt` 抽离至 `src/eth/morpho-irm.ts`，由 `src/eth/morpho-rest.ts` 直接引用、`src/apyx/abi.ts` 原样重导出，彻底消除 `src/eth/` 对 `src/apyx/` 的反向依赖；本地验证 `node --test test/architecture.test.ts test/morpho-rest.test.ts test/apyx-abi.test.ts test/cap-yt.test.ts test/apyx.test.ts`、`pnpm check` 与 `pnpm lint:ts` 全部通过，以新版本 **`v0.328.4`** 发布（回滚版本仍为 **`v0.328.2`**）。

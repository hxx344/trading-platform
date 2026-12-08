# 海力士单所名义平衡：剔除跨所同合约对冲仓位与调平护栏（v0.215.0）审查记录

- **日期**：2026-12-08
- **基线与提交**：相对 `origin/main`（`b6a60c9c`，`v0.214.0`）；首轮功能基线提交 `1403d93d`，首轮审查修复提交 `ba68b721`。
- **范围**：`src/legs/pair-balance.ts`、`src/legs/rebalance-policy.ts`、`src/legs/executor.ts`、`src/legs/acceptance.ts`、`src/dual-leg/native-portfolio.ts`、`src/native-spread/executor-runtime.ts`、`src/hynix/balance.ts`、`src/hynix/market.ts`、`src/hynix/balance-alert.ts`、`src/hynix/execution-module.ts`、`src/service/oil.ts`、`src/service/main.ts`、`src/service/daily-report-wiring.ts`、`web/src/oil-types.ts`、`web/src/hynix-balance.ts`、`web/src/HynixBalance.tsx`、`scripts/dev-hynix.ts`、`docs/hynix.md`，以及 `test/hynix-balance.test.ts`、`test/hynix-balance-service.test.ts`、`test/hynix-balance-page.test.ts`、`test/hynix-rebalance.test.ts`、`web/browser/hynix.test.mjs`。
- **等级与审查方式**：**R3（高风险）** — 涉及海力士单所手动调平的预览、确认写事务与发送前资金安全护栏（L205）、外部原生场所凭据失效时的 fail-closed / fail-safe 兜底，以及跨交易所同合约净额抵扣。执行了两轮独立只读子代理审查：首轮全量 R3 审查发现 P0 × 1、P1 × 2、P2 × 2、P3 × 1；全部修复并补齐回归测试后，二轮增量复审确认 6 项问题均彻底关闭且无新增问题。
- **回滚版本**：`v0.214.0`（`sudo bash install.sh --version v0.214.0`，不修改任何 SQLite 表结构、配置文件或落盘任务 JSON）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0，P3 = 0**，满足 R3 合并门槛。

### 已核实维度（D1–D7）

- **意图与范围**：通用两阶段抵扣算法沉淀在 `src/legs/pair-balance.ts`（兼容海力士 `['SKHYUSDT', 'SKHYNIXUSDT']` 与未来原油 `['CLUSDT', 'BZUSDT']`），端到端接入海力士读数、飞书告警、前端面板与三道调平护栏；原油与金油当前无单所名义平衡告警，未做越界改动。
- **D1 数据与口径**：按基准数量（`quantity × contractSize`）抵扣；全品种阶段 1 优先抵扣非同所成对交易所，随后全量重算 `sameVenuePaired` 再执行全品种阶段 2，严禁两家同所成对交易所（四腿）互相抵扣；同所多保证金模式（`cross` / `isolated`）先按 `(venue, symbol, side)` 累加。
- **D2 状态、时效与资金护栏（L110 / L205）**：
  - 读数与告警：纯跨所对冲归为 `none / ok`（恢复文案写明「已跨所对冲，无单所敞口」）；部分跨所对冲仅残余报警；混合持仓展示残余与已剔除跨所明细并禁用一键调平。对家未首读、失败、过期，或已配置/已绑定的外部场所因凭据失效从 `nativePortfolio` 消失时，产出 `holdings: null` 使平衡视图 fail-safe 标为 `unavailable`（L110 保持原告警态，不误报也不盲化无关零仓对家断线）。
  - 执行器三道护栏：`previewRebalance`（实读后）、`confirmInTransaction`（写事务内，复用 `RebalancePreview` 内部 `counterContractSize`，`publicPreview` 与落盘 `RebalanceJob` 保持旧版四字段）、`guardRebalance`（发送前）同步校验 `checkCrossRebalance`，对家不可读或凭据失效均 `503 rebalance_cross_unavailable` fail-closed，检测到跨所对冲均 `409 rebalance_cross_conflict` 阻断发单。
- **D3 失败路径与数据源去重**：`oil` 执行账户内的 CEX（Binance / Bybit / OKX）以 `oil.hynix.positionsView()` 为唯一权威，`nativePortfolioHynixPeers` 跳过全部 `isCexVenue` 槽位以防历史废弃 CEX 报错污染其余场所；采用轻量内存快照 `executor.nativePortfolioAccounts()` 避免事务内重复查询全量任务与规则。
- **D4 安全与前端边界**：前端新增 `crossOffsets` 透明展示与禁用态按钮，零内联 `style=`，严格遵守 CSP，桌面 1280 与移动端 390 无横向溢出。
- **D5–D7 文档与回滚**：`docs/hynix.md` 7.7 节已回填行为、算法、三道护栏、Hyperliquid (`''`/`'io'`) 与 Aster (`USDT`) 覆盖边界及回滚基线 `v0.214.0`。

### 首轮发现与二轮关闭核实

| 级别 | 位置 | 问题摘要 | 处理与二轮复审结论 |
| --- | --- | --- | --- |
| P0 | `src/service/oil.ts`、`src/service/main.ts` | 外部原生场所凭据过期/连接不可用（`available() === false`）时从 `activeNativeBindings` / `nativePortfolio.accounts` 消失，导致调平护栏 fail-open 与单腿误报 | `nativePortfolioHynixPeers` 增加 `expectedExternalVenues` 兜底产出 `ok: false / holdings: null`；`executorHynixPeers` 合并 `executor.accounts()` 与 `configuredExternalVenues()` 并接入 `wireService` 与轮询/视图；二轮复审确认已彻底关闭并有真实 `Executor` 回归测试覆盖 |
| P1 | `src/service/oil.ts` | 已从 `config.oil` 移除但残留在 SQLite `accounts` 的历史 CEX（如 `okx`）报错污染其余场所平衡与调平 | 统一跳过全部 `isCexVenue(venue)` 槽位；二轮复审确认已关闭并补齐回归测试 |
| P1 | `src/legs/pair-balance.ts` | 阶段 1 后未重算 `sameVenuePaired` 且单品种内交错运行阶段 1/2，对冲模式与四腿并存时误抵扣四腿对家 | 拆分为全品种阶段 1 → 全量重算 `sameVenuePaired` → 全品种阶段 2；二轮复审确认已关闭并覆盖双合约回归测试 |
| P2 | `src/legs/executor.ts`、`src/legs/acceptance.ts` | `confirmInTransaction` 未透传另一腿 `contractSize`，依赖 10 分钟规则缓存 | `RebalancePreview` 内部增加 `counterContractSize` 并在 `publicPreview` 与持久化 `RebalanceJob` 中剥离；二轮复审确认无泄漏且缓存为空时仍准确校验 |
| P2 | `docs/hynix.md` | 7.7 节高估 Hyperliquid（不含 `xyz:`）与 Aster（不含 `SKHYNIXUSD1`）覆盖范围 | 已在 7.7 节与「本次不做」写明精确边界；二轮复审确认已关闭 |
| P3 | `src/dual-leg/native-portfolio.ts`、`src/native-spread/executor-runtime.ts` | `checkHynixRebalance` 与轮询反复调用全量 `executor.nativeState()` | 新增轻量内存快照 `accountsSnapshot()` / `nativePortfolioAccounts()` 供 `executorHynixPeers` 使用；二轮复审确认已关闭 |

## 已运行与未运行

- **已运行（本机 Windows）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - 定向测试：`test/hynix.test.ts`、`test/hynix-balance.test.ts`、`test/hynix-balance-service.test.ts`、`test/hynix-balance-page.test.ts`、`test/hynix-rebalance.test.ts`、`test/hynix-rules.test.ts`、`test/architecture.test.ts`、`test/daily-report-collector.test.ts`、`test/read-token-markets.test.ts`、`test/native-spread.test.ts`（全部通过）
  - 浏览器验收：`node --test web/browser/hynix.test.mjs`（6/6 通过，含 1280 桌面与 390 移动端跨所对冲、混合持仓禁用调平与零横向溢出检查）
  - `git diff --check`（通过）
- **未运行（交由 Linux CI 验证）**：
  - Windows 上因 `fsync`/POSIX 平台差异跳过的 `test/oil.test.ts`、`test/live-wiring.test.ts`、`deploy/test-install.sh` 及 systemd 验收（由主线推送触发的 GitHub Actions Linux CI 覆盖）；真实交易所账户实测须另行授权。

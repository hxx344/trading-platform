# Wave 4：类型安全加固与 Wave 3 公共底座推广（w4-ts-hardening）

2026-12-18，R2（后端/工具类型加固、Layer 0 公共底座推广与 `tsconfig.json` 严格选项加固；零 SQLite 表结构变更、零主执行库触碰）。回滚基线：**`v0.312.0`**（`2686ae21`）。本批不改动 `executor-live.sqlite`、配置文件格式、前端产物或跨进程 IPC 协议，必要时可直接无损回退至 `v0.312.0`。

## 范围与提交

- **提交区间**：`2686ae21..ff112dac`（单次干净基线提交 `ff112dace4eaded3f904113ba7607b5857ce6dc6`，共 66 文件 `+2174/-853`）。
- **零冲突边界**：未触碰 `src/apyx/**`、`src/service/main.ts`、`src/service/module-*`、`src/service/import-helper.ts`、`src/service/config.ts`、`src/store.ts`、`web/**`、`package.json`；`scripts/lint-ts.mjs` 仅移除本切片清零的 47 条 `as unknown as` 与 1 条 `explicit any` 基线，完整保留其他切片边界条目。
- **核心改动**：
  - `src/core/sqlite-base.ts` 新增 `queryRows`、`queryOne` 与 `expectSqlite{String,NullableString,Number,NullableNumber,Enum,NullableEnum}` 严格解码原语（结构或有限数值不符立即抛 `TypeError`）。
  - 7 个独立 SQLite 存储迁至 `sqlite-base.ts`：`src/monitor/{store,settlement-store}.ts`、`src/service/dependency-history.ts`、`src/fundingbook/store.ts`、`src/token-regime/store.ts`、`src/options/iv-store.ts`、`src/daily-report/store.ts`。
  - 2 个外部采集器迁至 `http-guard.ts`：`src/monitor/settlement-collector.ts`、`src/var-screener/external-funding.ts`（同步为 `src/vendor/perpetual-fees.ts` 提供结构化 `TakerFeeQuote`）。
  - 2 个告警引擎迁至 `alert-hysteresis.ts`：`src/cap-yt/alerts.ts`（全部 6 条阈值规则）、`src/funding-arb/alerts.ts`（2d 价差规则）。
  - 类型安全加固：消除范围外后端+工具全部 89 处 `as unknown as`（47 → 0 文件，全仓基线 114 → 25）与 `src/asset/sources/http.ts` 1 处 `explicit any`（2 → 1，保留上游 `src/vendor/decimal.d.mts`）；`src/live/low-latency-ws.ts` 新增 `adaptNativeWebSocket` 与真实类 `LowLatencyWebSocket implements LowLatencyEventSocket`；`src/core/lighter-signer.ts` 改为 `Reflect` + 运行时守卫；`tsconfig.json` 新增 `noImplicitOverride`、`forceConsistentCasingInFileNames`、`allowUnreachableCode: false`、`allowUnusedLabels: false`。
  - 测试与文档：更新 `test/lint-ts.test.ts`、`test/shared-primitives.test.ts` 与 `docs/shared-primitives.md` §6。

## 审查结论

首轮独立零信任审查一次性通过，**P0 = 0、P1 = 0、P2 = 0**：

- **类型替换真实性**：逐文件核查全部 47 个清零文件及 `src/asset/sources/*`，无静默 `catch` 吞错、无掩盖损坏数据的宽泛默认值；`crowdsec-collector.ts` SQL 已前置过滤 `d.origin IN ('crowdsec','cscli')`，`scalp-live.ts` 恢复守卫仅要求 `ScalpLivePosition` 既有必选字段（不拒绝缺可选字段的旧记录），`tools/varlighter/backtest.ts` 显式区分 SQLite 严格解码与本机早期稀疏样本（`allowSparse: true`）。
- **底座迁移兼容性**：7 个 SQLite 存储的 PRAGMA（`busy_timeout`/`cache_size`/`WAL`/`NORMAL`/`FILE`/`foreign_keys`）、表结构、`ensureColumns`、事务回滚/SAVEPOINT、L214 提交后水位更新与坏库 503 降级语义 100% 保持；2 个 HTTP 采集器准确复刻原冷却窗口、L206 中止信号清理、流式字节上限与 L207/L215 脱敏；2 个告警引擎完整保留既有持久化状态快照兼容与 L228/L230 守卫。

## 已运行

- `pnpm check`：通过（exit 0）。
- `pnpm run lint:ts -- --report`：通过（exit 0，生产 1,172 / 测试 518，0 违规，`as unknown as 25/25`，`explicit any 1/1`，`暂无可收紧条目`）。
- 核心不变量套件（`test/lint-ts.test.ts`、`test/shared-primitives.test.ts`、`test/architecture.test.ts`、`test/any-signal.test.ts`）：**40/40 通过**。
- 受影响模块单测（Windows PowerShell 5.1，共 106 文件）：
  - 组 1（11 文件，`monitor-*` / `settlement-archive` / `dependency-history` / `fundingbook-engine` / `token-regime*` / `options-iv` / `options`）：**241/243 通过**（仅 `test/monitor-variational.test.ts:226,253` 两项既有 Windows POSIX `0o600` 权限断言）。
  - 组 2（38 文件，`var-screener*` / `funding-arb*` / `cap-yt*` / `cex-wick-recording*` / `varlighter*` / `asset-*` / `mcp*` / `crowdsec*` / `feishu*` / `lighter*` / `mev-*` / `news*` / `low-latency-ws*`）：**534/534 通过**（1 跳过 Linux-only）。
  - 组 3（57 文件，`daily-report*` / `monitor-*` / `executor*` / `cex-wick*` / `eth-*` / `oil*` / `goldoil*` / `test/perpetual/*.test.mjs`）：**761/762 通过**（仅 `test/oil.test.ts:196` 既有 Windows 目录 `fsyncSync EPERM`）。
- `git diff --check 2686ae21..ff112dac`：通过（exit 0）。

## 未运行

- Linux 环境全量 `pnpm test`、Windows 无法断言的 POSIX `0o600` 文件权限与目录 `fsync` 用例、`deploy/test-install.sh` 与 `platform-systemd` 验收（待统一合入分支后由 Linux CI 覆盖）。

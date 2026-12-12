# R3 独立审查记录：独立「交易账户」模块与 OKX 页面账户配置（`v0.269.0`）

- **日期**：2026-12-12
- **风险等级**：R3（交易所凭据与鉴权、执行器 `accounts` 唯一写者边界、静态 `config.oil` 与页面动态 OKX 共存、回滚预览规则）
- **回滚基线**：`v0.268.0`（详见 [native-spread.md](../native-spread.md) 与 [README.md](../../README.md)《回退到旧版本》`v0.269.0` 行）

## 1. 首轮高深度档独立审查结论

首轮独立审查无 P0，发现 **1 项 P1 阻断**、**3 项 P2 应修**与 **4 项 P3 建议**：

| 级别 | 位置 | 问题描述 | 处置结果 |
| --- | --- | --- | --- |
| P1 | `src/service/main.ts:1153` | `nativeDetails` 漏传动态 `okxConnector`，无 `oil` 配置时详情面板丢失 OKX 持仓与合约品类 | 已修复：`connectors` 纳入 `...(okxConnector ? [okxConnector] : [])`，并补 `test/live-okx-account.test.ts` 回归测试 |
| P2 | `web/src/NativeVenueAccount.tsx` | 已配置逐仓（`isolated`）OKX 账户轮换密钥时，下拉框默认回落全仓（`cross`） | 已修复：新增 `selectDefaults` / `dirtySelects` 按已加载视图同步默认选项并保留 L089 脏草稿保护；补 `web/browser/native-accounts.test.mjs` 回归验收 |
| P2 | `src/service/rollback-rules.ts` | `config.oil` 托管 OKX 且磁盘残留已忽略的 `okx-account.json` 时，回滚预览误阻断并给出不可执行的页面移除步骤 | 已修复：`nativeOkxPageAccount` 在 `row !== true && oilManagesOkx` 时判 `holds: false` 并注明旧文件已忽略；补 `test/rollback-preview.test.ts` 用例 |
| P2 | `web/src/NativeSpreadDetails.tsx:87` | Variational 未登录提示仍指向已移除的上方卡片 | 已修复：改为直达 `#/native-accounts/variational` 链接 |
| P3 | `src/live/okx-account.ts:20` | `OKX_USER_ID` 与 `src/live/okx.ts:246` 正则口径不一致 | 已修复：统一为 `/^[1-9]\d{0,39}$/` 并补拒绝用例 |
| P3 | `scripts/dev-var-screener.ts`、`web/browser/native-accounts.test.mjs` | 替身 `cexAccounts.okx` 与生产仅反映 `oil` 静态托管的口径不一致 | 已修复：双侧口径对齐 |
| P3 | `src/service/rollback-rules.ts` | `v0.268.0` 四所回滚步骤文案仍写「原生跨所套利」页 | 已修复：同步为「交易账户」页 |
| P3 | `src/service/main.ts` | `configuredExternalVenues` 含冗余的 `'okx'` | 已修复：移除冗余项 |

## 2. 二轮独立增量复审结论

- **结论**：**通过**（全部 1 项 P1、3 项 P2 与 4 项 P3 均已修复闭环，未发现新引入的 P0/P1/P2 缺陷）。

## 3. 验证记录

- **已运行（本机 Windows）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - 定向单测：`test/live-okx-account.test.ts`、`test/native-spread-venues.test.ts`、`test/workspace-nav.test.ts`、`test/rollback-preview.test.ts`、`test/architecture.test.ts`、`web/test/native-venue-account.test.mjs`、`web/test/native-spread-form.test.mjs`（全部通过）
  - 无头 Chrome 真实浏览器验收（1280×800 / 800×600 / 390×844）：`web/browser/sidebar.test.mjs`（2/2 通过）、`web/browser/native-accounts.test.mjs`（2/2 通过）、`web/browser/loading.test.mjs`（3/3 通过）
- **未运行（本机环境限制，由 Linux CI 与实盘验证覆盖）**：
  - POSIX `0600` 权限位校验、`fsyncSync` 数据目录锁定与 Linux abstract socket 账户进程锁（Windows 跳过/不支持，以 Linux CI 为准）
  - 真实 OKX 实盘 API Key 核验与下单（待生产账户实测）

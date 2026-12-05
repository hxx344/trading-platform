# R2 独立代码审查记录：后端只读缓存与 SQLite 热路径优化（并行战线 B）

- **日期**：2026-12-06
- **分支与基线**：`perf/backend-read-cache`（基于 `origin/main` `1202f463` / `v0.184.0`，合入至 `v0.186.0` 并发布为 `v0.186.1`；合入 `v0.186.0` Aster 接针页面配置向导后，`web/src/AsterWickPage.tsx` 保留 `state !== null && tab === 'overview'` 隔离保护，并补齐 `/api/apyx/exec/*` 与 `/api/aster-wick/setup*` 红线断言）
- **回滚版本**：`v0.186.0`（执行 `sudo bash install.sh --version v0.186.0`；本批不涉及数据库表结构、配置项或安装脚本迁移）
- **风险等级**：**R2**（展示接口 `ReadViewCache` 范围扩展、只读时间戳锚定、SQLite 语句预编译与汇总读缓存、前端页签订阅范围收敛；不触碰实盘下单、风控强平、凭据鉴权、`src/varlighter/*`、`src/http.ts`、`install.sh` 及表结构）
- **改动范围**：
  - 服务端：`src/read-view.ts`、`src/apyx/store.ts`、`src/apyx/feed.ts`、`src/fundingbook/engine.ts`、`src/mev/store.ts`、`src/mev/engine.ts`、`src/aster-wick/store.ts`、`src/aster-wick/engine.ts`
  - 前端：`web/src/AsterWickPage.tsx`
  - 单测：`test/read-view.test.ts`、`test/apyx.test.ts`、`test/apyx-page.test.ts`、`test/fundingbook-engine.test.ts`、`test/mev-engine.test.ts`、`test/aster-wick.test.ts`
  - 文档：`docs/apyx.md`、`docs/mev.md`、`docs/aster-wick.md`、`docs/reviews/2026-12-06-perf-backend-cache.md`

## 一、独立审查结论（两轮独立只读 `research` 子代理，对照 `docs/code-review.md` D1–D7）

- **第一轮全量审查结论**：`P0 = 0`、`P1 = 2`、`P2 = 2`、`P3 = 2`。
- **第二轮复审结论**：全部 P1/P2 与 P3 源码修复均已核实关闭，`P0 = 0`、`P1 = 0`、`P2 = 0`、`P3 = 1`；末尾仅存 `test/aster-wick.test.ts` 尚缺 `LIMIT 2000` 边沿用例（已在同批补入 2005 条遥测/平仓记录精确滑出单测并重过全部相关检查）。

### 安全红线与范围核查结论

- **严格排除的红线接口（均未进入 `displayGets`）**：
  - 原定列表：`/api/varlighter/(state|live|scalp|accounts|order-bench*)`、`/api/aster-wick/state`、`/api/aster-wick/universe`、`/api/mev/state`、`/api/native-spread/(state|details|var-session)`、`/api/options/(state|market|preview|rfq)`、`/api/crossex/(state|market|bootstrap|requests/*)`、`/api/ondo/(state|rewards/book)`、`/api/(oil|hynix|goldoil)/(state|market)`、`/api/monitor/perpetual/chain-arb*`。
  - **源码实证额外拦截的红线接口**：
    - `GET /api/varlighter/symbol`（含实盘持仓 `position`、下单预览 `plans`、实盘成交 `trades`）；
    - `GET /api/varlighter/readiness`（含账户余额/权益/持仓数 `funding`、下单凭据状态 `lighter_order`、账户录入状态 `accounts`、盘口状态 `depth`）；
    - `GET /api/varlighter/entropy-cost`（含 `configured`、`accounts`、`sync` 凭据同步状态及真实账户成交流水 `fills`）；
    - `GET /api/feishu-alerts`（含 `robot: boolean` 标明 `secrets.json` 机器人配置状态）。
- **纳入 `displayGets` 的纯只读/历史/目录/纸面视图**：
  - 命中 204 收益：`/api/apyx/history`（锚定修复后）、`/api/aster-wick/telemetry`、`/api/aster-wick/history`、`/api/native-spread/symbols`、`/api/fundingbook/round`、非活跃态 `/api/fundingbook/state`、缓存窗口内 `/api/varlighter/scalp/{telemetry,profit}`。
  - 主要通过 `READ_BASE` `viewDelta` 增量补丁收益：`/api/varlighter/arb/history`、`/api/monitor/perpetual/opportunities(?:-v2)?`、活跃运行态 `/api/fundingbook/state`。

### 问题清单与处置

| 轮次 | 级别 | 位置 | 摘要 | 处置 |
| --- | --- | --- | --- | --- |
| R1 | P1 | `src/fundingbook/engine.ts` | `checkedAt` 无条件锚定 `lastUpdatedAt` 导致活跃期越过 `nextRoundAt` 倒计时或活价年化分母滞后 | 已修复：仅 `!problem && settings.enabled && running` 实时取 `now()`（走 `READ_BASE` 增量），其余停用/停止/恢复态锚定 `lastUpdatedAt` 命中 204，并补全对应单测 |
| R1 | P1 | `src/read-view.ts` | `entropy-cost` 与 `feishu-alerts` 含凭据状态/实盘成交流水且动态路由不命中 204 | 已修复：从 `displayGets` 移除并加入红线反向断言；文档/注释明确区分 204 与 `viewDelta` 增量路由 |
| R1 | P2 | `src/apyx/store.ts` | `history('all')` 查询途中触发 `degrade()` 时 `from` 沿用降级前旧库起点并被缓存 | 已修复：`!readFromDb && duration === null` 时依据降级后 `finalStorage` 重算 `from`，并补 `DROP TABLE` 降级单测 |
| R1 | P2 | `test/read-view.test.ts` 等 | 缺少真 HTTP 路由处理器、`states.clear()`、`prune()`、tie 与 `LIMIT 2000` 边界覆盖 | 已修复：全数补齐正反双向断言及各模块境界单测 |
| R1 | P3 | `src/aster-wick/store.ts`、`src/mev/engine.ts` | `telemetrySummary` 缺非有限 `hours` 兜底；缓存返回共享内部元素引用 | 已修复：`hours` 兜底 `24`；缓存返回副本对顶层与元素对象做浅拷贝隔离 |
| R2 | P3 | `test/aster-wick.test.ts` | 第二轮复审指出尚未实际写入 `> 2000` 行截断滑出单测 | 已补齐：新增 2005 条遥测/平仓行双层独立 `1 ms` 精确滑出单测 |

## 二、验证与实测对比汇总

### 本地源码级微基准实测

- `ApyxStore.history('7d')`（600 条样本 + 100 轮预言机）：冷读 **`1.761 ms`**（4+3 次 SQLite 查询）→ 缓存命中 **`0.0006 ms`**（0 SQLite 查询，且相邻 `pollOnce` 间 `feed.history` JSON 字节零漂移）。
- `MevEngine.views.state()`（120 池 + 60 机会）：冷读 **`1.328 ms`** → 缓存命中 **`0.0046 ms`**（~289× 提速，省去每次 3s 重复 SQLite 聚合与全量排序）。
- `WickStore`（1,500 条遥测 + 400 条平仓）：`dailyClosedStats` **`0.904 ms` → `0.0001 ms`**，`telemetrySummary` **`7.431 ms` → `0.0013 ms`**（~5,700× 提速，且无 `db.prepare` 动态编译）。

### 已运行（Windows 本机，全部于最后一次源码/测试修改后通过）

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web`（Vite 8.2.2，474 ms，`AsterWickPage` 主块 55.21 kB / gzip 15.02 kB）通过。
- 单元测试（以下全部通过）：
  - `node --test --test-reporter=dot test/read-view.test.ts test/apyx.test.ts test/apyx-page.test.ts test/apyx-abi.test.ts`
  - `node --test --test-reporter=dot test/fundingbook-engine.test.ts test/fundingbook-parts.test.ts test/mev-engine.test.ts test/mev-setup.test.ts test/mev-risk.test.ts`
  - `node --test --test-reporter=dot test/aster-wick.test.ts`
  - `node --test --test-reporter=dot test/architecture.test.ts test/trading-module-http.test.ts test/monitor-shared-reads.test.ts test/read-token-form.test.ts web/test/live-resource.test.mjs web/test/api.test.mjs`
  - `node --test --test-reporter=dot --test-name-pattern "只读令牌默认白名单|scope|限制|公开" test/read-token.test.ts`
- 无头浏览器验收（`node scripts/dev-aster-wick.ts --port 4743` + `playwright-cli`，`web/src/AsterWickPage.tsx` 定稿后执行）：
  - `1280×800` 概览首屏可见 `/api/aster-wick/state` 与 `/api/aster-wick/telemetry?hours=24` **同毫秒并发发出**（消除 1-RTT 串行瀑布），切页或直达 `universe`/`settings` 零 `/telemetry` 请求，`history` 仅由 `HistoryTab` 单路拉取 `telemetry?hours=24&mode=all`；
  - `390×844` 与 `1280×800` 概览页后续 10s 轮询 `/api/aster-wick/telemetry?hours=24` 命中 **HTTP 204**，两视口全部 4 个页签零横向溢出、零 JS/CSP 报错、零非图表 `[style]` 内联属性。

### 未在本机运行（交由 Linux CI 验证）

- 全量分片回归（`pnpm test`）、Windows 上触发 `EPERM: fsync` 的目录锁定测试（`test/fundingbook-http.test.ts`、`test/mev-config.test.ts`）与 POSIX `0600` 权限测试（`test/read-token.test.ts:339`），以及 Ubuntu `install.sh` / systemd 验收均交由 GitHub Actions CI 完成。

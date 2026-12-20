# 外部与链上套利收益归因（`#/analytics` 扩展：`ant-arb` + `apyx-onchain-arb`）

2026-12-20，R3。回滚基线：**`v0.334.2`**（`origin/main` 分叉基线 `ab9a1a90` / `v0.334.2`）。本功能在 `#/analytics` 策略级 PnL 归因拆解中新增 **`ant-arb`（ANT 跨场所套利）** 与 **`apyx-onchain-arb`（Apyx 链上+STRC 对冲）** 两条策略行及「外部与链上套利专项拆解」三页签面板；全部缓存与手动观察地址落盘在独立隔离库 `analytics-external-arb.sqlite`（`WAL`、`user_version = 1`，高版本 fail-soft），**零修改现有交易主库及策略库表结构**；所有 `GET /api/analytics/*` 保持 100% 纯本地只读（0 阻塞外网请求），全部接口仅限会话访问（只读令牌返回 `403` 且纳入 `test/read-token.test.ts` 中心审计），只读观察地址写操作全部纳入 Step-Up 二次验证；绝不接触私钥、不触发实盘交易，浏览器零直连外部接口。切回 `v0.334.2` 后旧版自动忽略隔离库，无损回滚。详见 [docs/analytics.md](../analytics.md)。

## 范围与提交区间

- 变基后提交区间（`ab9a1a90..b9eb2a22`，共 4 个功能与修复提交）：
  - `57fb696d` `feat(analytics): 支持 ANT 跨场所与 Apyx 链上+STRC 对冲套利收益分析`（功能基线，变基前 `ec4f6e7a`）
  - `796e95cf` `fix(analytics): 修复 R3 审查发现的同步游标、归因口径与 L209 联动问题`（首轮双独立审查闭环修复，变基前 `e7b8cb51`）
  - `668cc328` `fix(analytics): 补齐二轮 R3 复审 6 项修复并对齐回滚版本 v0.334.2`（二轮独立复审 4 P1 + 2 P2 闭环修复与失败路径回归测试）
  - `b9eb2a22` `fix(analytics): 收口三轮复审 2 处 P2 边界与归因行提示`（三轮独立复审 2 处 P2 边界与 1 处清理项收口）
- 实际改动文件（`git diff --name-status ab9a1a90..b9eb2a22`，共 34 个文件：新增 12 个、修改 22 个）：
  - 新增（12 个）：`src/service/analytics/external-arb/{attribution,binance-sync,ethereum-sync,hyperliquid-sync,lighter-sync,store,sync,types}.ts`、`test/analytics-external-arb.test.ts`、`web/src/analytics/{ExternalArbPanel.tsx,external-arb-form.ts}`、`web/test/external-arb-form.test.mjs`
  - 修改（22 个）：`docs/{analytics,module-index}.md`、`src/apyx/{exec-engine,exec-store,flash-loop-engine,flash-loop-store}.ts`、`src/asset/store.ts`、`src/security/step-up.ts`、`src/service/analytics/{export,http,pnl-attribution,types,wiring}.ts`、`src/service/{apyx,domain-assembly,module-registry}.ts`、`test/read-token.test.ts`、`web/browser/analytics.test.mjs`、`web/src/analytics/{AnalyticsPage.tsx,analytics-model.ts,analytics.css}`、`web/src/api.ts`

## 三轮独立只读审查闭环

### 第一轮：双独立只读审查（功能基线 `ec4f6e7a` → 修复 `e7b8cb51` / 变基后 `796e95cf`）

- 审查分工：后端与安全审查员（`c4d33dda`）与归因与前端审查员（`25cc31ce`）隔离作者上下文并行只读审查，共检出 0 P0 / 10 P1 / 12 P2：
  - **后端、同步与 L209/L093/L206 边界（A 组）**：修复 Binance 凭据轮换/解绑旧缓存残留、Date/Age 拒绝回放、同毫秒满页丢单、宽回看历史补洞游标、以太坊纯 USDC 增量交易漏抓、自转账污染、主备节点 429 故障切换、删除观察地址作用域级联边界、资产自动发现源读取异常时返回 `503` 防误删、`drainClose` 在途停服中止不误标 `error` 等。
  - **归因口径与前端约束（B 组）**：修复 Curve 直接卖出分类、多 NFT Uniswap V4 LP 仓位隔离防跨 NFT 扣减、无本金 LP 撤出与 Morpho 跨窗口无借款基数流出不虚增利润、异步 Unlock FIFO 配对、导出防重与 CSV 公式注入中和、429 同步冷却反馈、窄屏 390px 零溢出与 `index.css` 零增长（0 内联 `style=`）。

### 第二轮：独立只读增量复审（`e7b8cb51` → 修复 `668cc328`）

- 由全新只读复审员（`48bef157`）验证首轮全部 11 项 B 组问题与 8 项 A 组问题已关闭，同时检出 0 P0 / 4 P1 / 2 P2：

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`668cc328`） |
| --- | --- | --- |
| P1-1 | `hyperliquid-sync.ts` 宽回看补洞 `win[0]` 恰好耗尽 25 页预算后，循环进入增量窗口 `win[1]` 未做预检即静默跳过并把 `cursorMs` 推至 `runNow` | 在 `hl:fills` 与 `hl:funding` 的 `for (const win of windows)` 首行补 `if (pagesUsed >= MAX_PAGES) { truncated = true; break; }`，保留 `coveredFromMs` 且 `status = 'partial'`、原游标不推进；Test 11 构造 24 满页 + 第 25 页 1 条记录覆盖两条流 |
| P1-2 | `src/asset/store.ts` `readExternalArbSources()` 吞掉账本/密钥/解封错误，使上层误把故障当“未绑定” | 移除吞错的 `try/catch` 与 `.catch(...)`，正常未导入仍返空，真实故障向上抛出；Test 12 用真实 `createAssetStore` 删除密钥文件实测 `deleteWatchWallet` 返回 `503 asset_sources_unavailable` 且同步不误清既有 Binance 缓存 |
| P1-3 | `src/asset/store.ts` 旧 Binance 修订 R1 的 `deniedAt`/`deny` 闭包在凭据轮换到 R2 后仍调用 `historyGeneration(..., R1)`，覆写 R2 缓存并清零 R2 `deniedAt` | 新增 `isCurrentRevision()` 校验 `handle === dbRef` 与当前 `revisionOf(cur.encrypted) === revision`，过期 R1 句柄 `deniedAt()` 返 `Number.MAX_SAFE_INTEGER`、`deny()` 提前返回；Test 12 用真实 `createAssetStore` 实测 R1→R2 轮换闭环 |
| P1-4 | `binance-sync.ts` 前置校验通过后在 `userTrades`/`income` 中途遇 `PositionsPermissionError`，未同步把共享主游标 `bn:permissions:asset` 置为 `permission_denied` | 在 `userTrades` 与 `income` 两个拒权分支均同步更新 `bn:permissions:asset`（`strategy: 'shared'`）为 `permission_denied`，确保 `ant-arb` 与 `apyx-onchain-arb` 一致降级为 `partial`；Test 11 实测两条分支 |
| P2-1 | `sync.ts` `deleteWatchWallet` 跨越 `await readAssetSourcesStrict()` 后未复检 `inFlight` 与隔离库句柄，存在与并发 `POST /sync` / `drainClose()` 的 TOCTOU 窗口 | 在 `await readAssetSourcesStrict()` 后同步复检 `requireStore()` 与 `if (inFlight)` 抛 `409 sync_in_progress`；Test 12 用门控 Promise 确定性复现并验证 409 拦截与地址保留 |
| P2-2 | `ethereum-sync.ts` 页内全局 `seenKeys` 会误删同交易同页缺少 `logIndex` 的同额 ERC-20 拆单转账 | 改为跨页边界块多重集频次映射 `prevBoundaryCounts` / `nextBoundaryCounts`；Test 11 实测同页无 `logIndex` 拆单（合计 `200`）与翻页边界块重放+新增（合计 `150`） |

### 第三轮：全新独立只读增量复审（`668cc328` → 收口 `b9eb2a22`）

- 由全新只读复审员（`635b831a`）核验 `668cc328`：**0 P0 / 0 P1**，确认二轮全部 6 项问题彻底关闭、达到 R3 合入与正式发布门槛，并提出 2 处极小 P2 边界与 1 处 P3 清理项：
  - **P2-1（已于 `b9eb2a22` 修复）**：`src/asset/store.ts` `readExternalArbSources()` 遇到 `w.unreadable` 的不可读 EVM 钱包时同步显式抛错（fail-closed），与 Binance/HL/Lighter 契约一致；Test 12 补齐 EVM-only 不可读钱包单测。
  - **P2-2（已于 `b9eb2a22` 修复）**：`src/service/analytics/external-arb/attribution.ts` 为 `apyx-onchain-arb` 归因行补齐 `apyxTruncated` 与 `apyxPermDenied` 行级说明，并将 Test 11 断言收紧为 `n.includes('Binance') && n.includes('权限')`。
  - **P3（已于 `b9eb2a22` 清理）**：移除 `sync.ts` `deleteWatchWallet` 顶部未使用的局部变量 `db`。
- 最终残留：**0 P0 / 0 P1 / 0 P2**。

## 已运行（Windows 原生环境，未使用 WSL）

- 静态与类型检查：`node scripts/check.mjs`（于 `b9eb2a22` 通过，exit 0；另于 `668cc328` 独立复审执行 `node scripts/check.mjs --no-incremental` 通过）。
- 前端构建：`pnpm build:web`（于变基后 `668cc328` 通过，`1.09s`，`b9eb2a22` 未改 `web/`；`index.css` 0 增长）。
- 核心单测与回归：
  - `node --test --test-reporter=spec test/analytics-external-arb.test.ts`：**12/12 通过**（于 `b9eb2a22`，覆盖 HL 常规+TWAP+资金费+回填满页截断、以太坊 UniV4 LP/Pendle/Morpho/CoW/CCIP/多 NFT/无 `logIndex` 拆单、Binance L209 前置与中途拒权/凭据轮换、真实 `createAssetStore` 错误传播与轮换保护、Lighter 公开快照、并发 409 竞态、`drainClose`、HTTP 路由与 CSV 注入中和）。
  - `node --test --test-reporter=dot test/asset-store.test.ts test/analytics.test.ts test/read-token.test.ts test/any-signal.test.ts`：全部通过（于 `b9eb2a22`）。
  - `node --test --test-reporter=dot web/test/external-arb-form.test.mjs`：通过（于 `668cc328`，`b9eb2a22` 未改 `web/`）。
  - 扩展边界回归（于 `e7b8cb51` 验证未再触碰的周边模块）：`test/module-*.test.ts`、`test/security-audit.test.ts`、`test/l205-arbiter.test.ts`、`test/apyx-shared-strc.test.ts`、`test/apyx-flash-loop-infra.test.ts` 全部通过。
- 浏览器验收：`node --test --test-reporter=dot web/browser/analytics.test.mjs`：**3/3 通过**（于变基后 `668cc328`，覆盖 `1280×800` 与 `390×844`、同步按钮 202 + 429 冷却提示、390px 观察地址页签零溢出、0 内联 `style=`、0 CSP 报错）。
- 格式与卫生核查：`git diff --check` 通过（exit 0）；全仓零真实用户钱包地址残留、零 `src/varlighter` 越界导入、零 `AbortSignal.any(` 调用。

## 未运行

- 全量 `pnpm test`、Linux POSIX 文件权限/符号链接、安装脚本与 systemd 专项检查：当前为 Windows 原生环境，交由随后的 GitHub Actions `ci.yml` 与 `release.yml` 在 Linux 上完整验证。

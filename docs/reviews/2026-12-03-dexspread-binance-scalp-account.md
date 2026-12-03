# 独立非统一剥头皮账户（entropy_scalp）与 Binance 美股永续领先源 R3 审查记录

2026-12-03，R3（保留主钱包上 `io` 与 `xyz` 非统一账户同址运行，新增独立非统一 Hyperliquid 主钱包与 API 私钥槽位 `entropy_scalp` 专跑单边剥头皮，将单边剥头皮领先源收紧为仅允许 Binance 美股 USDⓈ-M 永续 `binance:<SYM>|entropy:<IO>`，并同步扩展资产账本去重、多账户 `entropy-cost` 与只读 MCP）。开发先基于 `2b518d1`（`v0.159.1`）完成三轮独立只读 R3 审查，变基至 `4d3dda3`（`v0.161.3`）后完成第 4 轮交集复审并通过 GitHub Actions Ubuntu 完整分支 CI（`47086232726`），随后无冲突变基至 `d73b25b`（`origin/main` `v0.161.4`）；目标版本 `v0.162.0`，回滚版本 `v0.161.4`（未修改 SQLite 表结构，旧版 `varlighter.sqlite` 可继续读取；**回滚前必须先在 `#/varlighter/scalp` 关闭剥头皮开关并平清/结清全部活跃剥头皮持仓**）。

范围（相对 `2b518d1` / `origin/main`）：

- 凭据、安装与资产账本：`src/dex/keys.ts`、`src/dex/keys-setup.ts`、`src/varlighter/livekeys.ts`、`deploy/install.sh`、`deploy/test-install.sh`、`src/varlighter/accounts.ts`、`src/asset/{dex-spread,sync}.ts`、`src/varlighter/order-bench.ts`
- Binance 美股领先与剥头皮核心：`src/varlighter/{binance-scalp-feed,binance-ticks,lead,recording,scalp,scalp-live,engine,views}.ts`
- 多账户费用、只读 MCP 与脱敏：`src/varlighter/entropy-cost.ts`、`src/dex/host.ts`、`src/{read-token,read-redact}.ts`、`tools/mcp/readonly.ts`
- 前端与预览：`web/src/varlighter/{VarLighterLive,VarLighterScalp,VarLighterAccounts,VarLighterDetail,VarLighterOrderBench}.tsx`、`web/src/varlighter/{varlighter-form,varlighter-scalp-form,varlighter-order-bench-form}.ts`、`web/src/varlighter/varlighter.css`、`scripts/dev-varlighter.ts`
- 测试与文档：`test/{dex-keys,dex-livekeys,dex-order-bench,dex-accounts,asset-dex-spread,dex-entropy-cost,mcp-readonly,read-token,dex-binance-scalp-feed,dex-binance-ticks,dex-scalp,dex-scalp-live,dex-live,dex-arb-adaptive,dex-spread-hotpath}.test.ts`、`web/test/{varlighter-scalp-form,varlighter-form}.test.mjs`、[dexspread.md](../dexspread.md) 第 49 节、[frontend.md](../frontend.md)、[mcp.md](../mcp.md)、[live-results.md](../live-results.md)、本审查记录

四轮独立只读审查（每轮新开上下文隔离的只读 `research` 子代理；第 3 轮与第 4 轮变基后交集复审均以 **`0 P0 / 0 P1 / 0 代码 P2`** 通过 R3 合并门槛）：

1. **第 1 轮（双路后端 / 前端全量审查）**：后端审查员检出 `2 P0 / 6 P1 / 2 P2 / 1 P3`；前端/脱敏/文档审查员检出 `0 P0 / 0 P1 / 3 P2 / 4 P3`。全部生产与文档缺陷随即修复并补齐边界单测。
2. **第 2 轮（新上下文增量复审）**：确认第 1 轮全部 P0/P1/P2 真实闭环；检出 `2 P1`（`flip` 异步 `beforeSend` 被 `openGuard` 拦截后未就地降级发出 `reduceOnly` 平仓单；新增 `beforeSend` 报价失真测试未真实触发信号进入 `place()`）与 `1 P3`（停订分段应在 `sendChunks` 前先闭合）。当即修复并补齐对应端到端单测。
3. **第 3 轮（基线 `2b518d1` 终审）**：复核第 2 轮全部修复点并实跑单测，结论 **`PASS（0 P0 / 0 P1 / 0 P2 / 2 非阻塞 P3）`**。
4. **第 4 轮（变基 `4d3dda3` / `v0.161.3` 后交集复审）**：全面核查 `src/dex/host.ts`、`src/varlighter/{recording,engine}.ts`、`src/read-redact.ts`、`tools/mcp/readonly.ts`、D3/Arcus/MCP 自适应套利测试与文档交集，**确认 R3 P3-2 已彻底关闭**，结论 **`PASS（0 P0 / 0 P1 / 0 P2 / 2 P3）`**，2 项 P3（6 处旧节号 `48 -> 49`、`docs/dexspread.md` 行号标注及本记录更新）已同步改清并复测通过。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 后端 P0-1 | `scalp-live.ts` 中 `advancePosition`（L1222）与 `onLeadTick`（L1382）在 `runtime.halt` 时直接提前返回，阻断既有 `'open'` 持仓 `maxHoldSec` 超时及反向/`flip -> close` 降级 `reduceOnly` 平仓 | **已修**：移除 `advancePosition` `halt` 拦截，收窄 `onLeadTick` 仅对无持仓配对在 `halt` 下返回，补 `dex-scalp-live.test.ts` 实测 |
| R1 后端 P0-2 | `openGate` 仅对比 `liveKeys.entropy`，遗漏仅通过 `--set-dex-keys` 写入 `keys.env` 的主账户地址 | **已修**：`ScalpLiveDeps` 新增 `mainEntropyAddress` 并接入 `liveKeys ?? accounts.entropy.address`，同步补单测 |
| R1 后端 P1-1 | 只读令牌访问 `GET /api/varlighter/scalp` 未检查 `request.noFetch`，触发 `scalpBrowsed` 与 Binance 外网目录/WS 拉起 | **已修**：`host.ts` 透传 `{ touch: request.noFetch !== true }`，`engine.ts` 仅会话访问置位与拉起流，补 `dex-scalp-live.test.ts` 与 `read-token.test.ts` |
| R1 后端 P1-2 / 前端 P2-1 | `read-redact.ts` 误将 `entropy-cost` 返回的固定槽位枚举 `account` / `fills[].account`（`'all' \| 'entropy' \| 'entropy_scalp'`）脱敏为 `acct-*` | **已修**：`read-redact.ts` 仅对 `account` 字段严格等于三枚举字面量放行原文，其余账号与地址仍打码，补真实结构样本校验 |
| R1 后端 P1-3 | `accountsView` 在 `entropy_scalp` 与主 `entropy` 同址（`scalpSameAsMain`）时仅去重余额与曲线，未对持仓、保证金、浮盈及 30 天成交/资金费汇总去重 | **已修**：通过 `duplicateScalpMain` 与 `activeSummaryViews` 完整去重持仓、成交、资金费与 `totals` 财务统计，保留 `xyz` 统一池及非统一 `io + xyz` 同址双汇总并补测试 |
| R1 后端 P1-4 / P2-10 | `binance-scalp-feed.ts` 中 `socket.send` 与 `ws.onmessage` `onTick` 缺 `try/catch`，且 `UNSUBSCRIBE` 5 秒内重订会误合并段 | **已修**：封装 `safeSend`（抛错走 `dropSocket` 退避重连），`onTick` 异常隔离，`UNSUBSCRIBE` 标 `noMerge` 禁跨停订合并，补故障测试 |
| R1 后端 P1-5 | `scalpConfig` / `updateConfig` 在已启用配对暂时离开目录时阻断提交 `{ on: false }` 或调小限额 | **已修**：参照 `engine.ts` 对既有已启用配对免目录拦截，仅新启用配对校验目录，补单测 |
| R1 后端 P1-6 | `gapGuardProblem` 在 `beforeSend` 复核遇到行情缺失或超出 `maxQuoteAgeSec` 时 fail-open 放行 | **已修**：缺盘口、无效盘口或超出 `maxQuoteAgeSec` 均严格阻断开仓与反手加仓 |
| R1 后端 P2-9 | `binance-ticks.ts` 显式指定 `binanceSymbol` 不在目录时落入模糊代码匹配 | **已修**：`if (explicit)` 块内直接 `continue`，禁止模糊回退，补 `dex-binance-ticks.test.ts` |
| R1 前端 P2-2 | `VarLighterLive.tsx` `EntropyCostPanel` 切换到未配置单账户时误报主账户未配并隐藏 `byAccount` 表与导出 | **已修**：按所选 `account` 显示空态文案、提取并始终展示 `byAccountTable`、以 `hasAnyAccount` 控制同步与导出 |
| R1 文档/P3 | `docs/dexspread.md` 3 处符号名偏差与 `live-results.md`/`frontend.md` 表述修正；`varlighter-form.ts` 删废弃 `scalpLegs` 并校验 `scalpBody` 配对正则；`VarLighterDetail.tsx` 切配对重置 `24h` 与索引 `key`；补 `SCALP_LIVE_LIMIT_RANGES` 边界单测；去除 `engine.ts` `scalpConfig` 重复同步 | **已修**：全部更正并补全测试（R1/R2 浏览器均复验） |
| R2 P1-1 | `scalp-live.ts` `executeSignal` `flip` 分支在异步 `beforeSend` 被 `openGuard` 拦截后仅做 1s 退避未就地降级平仓，且未区分 `stopped` / `binding` | **已修**：`ScalpNotSentError` 增加 `kind` 区分五类原因，`open_guard` 当场切换 `closing` 并发出 `reduceOnly: true` 平仓、`binding` 转 `stuck`、`stopped` 立即退出不写盘 |
| R2 P1-2 | `dex-scalp-live.test.ts` 新增 `beforeSend` 行情失真测试恒定返回同价且提前置 `null`，未实际进入 `place()` | **已修**：冻结 `quoteAt` / `flipQuoteAt` 并在 `place()` 回调内注入 `stale`、`missing`、`wide_gap`、`flip openGuard -> reduceOnly` 与 `flip binding -> stuck` |
| R2 P3-1 | `binance-scalp-feed.ts` `UNSUBSCRIBE` 应在 `sendChunks` 前先闭合分段并标记 `noMerge` | **已修**：已调整调用顺序先闭段再发帧 |
| R3 P3（非阻塞） | 1) `scalp-live.ts` `sendCloseOrder` 捕获 `ScalpNotSentError` 依赖 `deps.stopped?.()`（未并列 `error.kind === 'stopped'`）且 `beforeSend` `binding` 延后至下次 `drive()` 转 `stuck`（期间不发错单）；`open` `stopped` 写一次内存 skip；2) `tools/mcp/readonly.ts` `PAIR_KEY` 允许 `binance:` 传入非 `ticks` 视图由后端答 400 | 1) **KNOWN（保留）**：低频停服边缘观测细节；2) **已于 R4 关闭**：拆分 `SCALP_PAIR_KEY_BODY` 并限定仅 `view=ticks` 放行 `parseScalpPairKey`，其余视图严格拒绝并补测试 |
| R4 P3 | `scalp-live.ts`、`engine.ts`、`varlighter-scalp-form.ts`、`VarLighterDetail.tsx:326`、`dex-binance-scalp-feed.test.ts`、`dex-scalp-live.test.ts` 残留旧节号 `第 48 节`，及 `docs/dexspread.md` 行号微差 | **已修**：统一更新为 `第 49 节`（含 `VarLighterDetail.tsx` UI 文案）及 `:273`，并重跑构建、架构与关联单测全绿 |

独立审查确认无误的核心资金与权限边界：

- **双钱包隔离与只读脱敏**：`entropy_scalp` 独立凭据槽与 `keys.ts`/`install.sh` 解耦，严禁与主 `entropy`（含 `keys.env` 只读主地址）同址；`orderBencher`（`2^46+`）与 `liveTrader` 彻底隔离不再耦合剥头皮；`GET /api/varlighter/scalp` 带 `noFetch=true` 不触发外网请求，`entropy-cost` 仅保留静态 `account` 槽位枚举，`0x` 地址、内部编码与诊断信息经 `read-redact` 脱敏（[read-token.test.ts](../test/read-token.test.ts)、[mcp-readonly.test.ts](../test/mcp-readonly.test.ts) 与 [dex-scalp-live.test.ts](../test/dex-scalp-live.test.ts) 验证）。
- **fail-closed 开仓与永不阻断降险**：剥头皮开新仓与反手加仓严格校验 `entropy_scalp` 已配、异于主 `entropy` 地址、`userAbstraction` 为 `ENTROPY_SEPARATE_MODES`（非统一账户）、盘口未缺且未超 `maxQuoteAgeSec` 及 `<= 500 bps` 价差；任何异常或 `halt` 状态下，`reduceOnly` 超时平仓、反向/`flip` 降级平仓、人工平仓及 `DISMISS` 均不被阻断。
- **架构边界清晰**：`src/dex/keys.ts` 与 `src/asset/*` 保持零反向依赖 `src/varlighter/*`（[architecture.test.ts](../test/architecture.test.ts) 与 `deploy/component-digests.mjs` 验证 `EXECUTOR_HAS_VARLIGHTER=false`）。

已运行验证结果：

- **变基至 `4d3dda3`（`v0.161.3`）后分支完整 Ubuntu CI（`47086232726`，对应等价提交 `042db27`）**：
  - GitHub Actions Ubuntu CI 全绿通过：含 `check`、`lint`、`install (all)`（`deploy/test-install.sh` 全 8 部分）、8 分片全仓 `test`（含 Windows NTFS 跳过的 `test/read-token.test.ts:273` POSIX `0o600` 权限与 Linux SQLite 库锁用例）、`watch`（`deploy/test-watch-systemd.sh`）以及全 7 组真实 Ubuntu `systemd` 验收（`topology`/`downgrade`/`execution`/`port`/`migration`/`components`/`reconcile`）。
  - 变基至 `4d3dda3`（`v0.161.3`）后本机实测：6 组关联单测 `419 / 419` 通过；R4 P3 节号对齐后复跑 `pnpm check`、`pnpm build:web`、`node deploy/component-digests.mjs .`、`architecture/scalp/feeds/ticks/arcus/lead`（83/83）与 `web/test/*.test.mjs`（114/114）全部通过。
- **二次无冲突变基至 `d73b25b`（`v0.161.4`，`4d3dda3..d73b25b` 仅含 `src/asset/sync.ts` 顶部 `ledger-read.ts` 导入解耦与 `test/architecture.test.ts` 收紧）后交集验证（当前代码）**：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过，0 错误。
  - `pnpm build:web`：通过（Vite `✓ built in 616ms`，2171 modules）。
  - `node deploy/component-digests.mjs .`：通过（已清理临时 `.*-sha256`）。
  - `node --test test/architecture.test.ts test/asset-dex-spread.test.ts test/dex-accounts.test.ts test/dex-keys.test.ts --test-reporter=dot`：39/39 通过（架构新守卫、`sync.ts` 零 `store.ts` 循环与账户/账本去重均通过）。
- **浏览器验收**（本地替身服务 `node scripts/dev-varlighter.ts --port 4733`，`1280×900` 与 `390×844` 双视口）：
  - 首轮全量覆盖 `#/varlighter/ready`（4 卡 2×2、`EntropyCostPanel` 账户筛选与 `byAccount`）、`#/varlighter/scalp`（`手动分账（disabled）`、`Binance WS 已连（5/5）`、Binance 美股永续候选与表单交互）、`#/varlighter/accounts`（`Entropy 剥头皮` 筛选与卡片）、`#/varlighter/detail/lighter:NVDA|entropy:NVDA`（`binance:NVDAUSDT|entropy:NVDA` 单边回测）与 `#/varlighter/order-bench`。
  - 前端逻辑定稿后增量复验 `#/varlighter/ready`（同步 200、导出 JSON、三档筛选与 `byAccount` 表）与 `#/varlighter/detail/lighter:NVDA|entropy:NVDA`（`24h -> 48h -> 回测 200 -> 切配对重置 24h`）；两轮均零控制台/页面/React key 报错、零业务接口错误、零横向溢出（最终 R4 P3 仅修改 `VarLighterDetail.tsx` 提示中的 `48 -> 49` 节号字符，已通过 `pnpm build:web` 与 `web/test`）。

未运行与限制：

- 真实线上账户实测待上线后回填（已登记至 [live-results.md](../live-results.md)）；变基至 `d73b25b` 后的完整全仓测试与 7 组 `systemd` 验收将随 `v0.162.0` 主线 CI 与 `release.yml` 再次把关。

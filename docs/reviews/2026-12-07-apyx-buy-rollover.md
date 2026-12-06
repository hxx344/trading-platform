# Apyx CoW 买单临期重叠接力（0 空档）代码审查记录

- **日期**：2026-12-07
- **目标版本 / 回滚版本**：`v0.197.0` / **`v0.196.3`**（`4edfa654`，`sudo bash install.sh --version v0.196.3`；零合约修改、零 `APYX_EXEC_SCHEMA_VERSION` 升级，维持 v2 并在 `apyx_cow_orders` 幂等追加可空列 `rollover_state`，旧版 `v0.196.3` 按显式列名读写安全忽略该列；若已在页面将 `refreshLeadSec` 调至 `10–19s`，降级前须先改回 `20–120s` 并保存）
- **风险等级**：**R3（高风险）** — 改造以太坊主网 CoW Swap 买单临期接力状态机、槽位 `max` 预算核算、L054 成交后跨拍区块高度余额证明与超限回撤路径，同步更新前端配置校验与接力状态展示。
- **审查方式**：采用 **四轮完全独立上下文隔离 R3 只读审查**（每轮新开独立只读审查子代理，基于固定 diff 与周边源码对抗核查）：
  1. 第 1 轮全量对抗审查（`v0.196.0` 基线，发现 P0×2、P1×1、P2×2、P3×1）→ 变基对齐 `v0.196.2`（`cow-finality.ts` 主网 `finalized` 核验），改用持久化 SQL `rollover_state` 替代易覆写错误文案，并修复全部 6 项发现；
  2. 第 2 轮全量对抗审查（`v0.196.2` 基线，发现 P0×3、P1×0、P2×3、P3×1）→ 统一三条成交认领路径进 L054 余额护栏、按成交块高消除 15m 滞后二次扣减、修复单次 503/429 下 `open` 误降级与 Step 2 误撤无辜档位、补齐非 Gas 撤单禁挂、首单钳制防护与过宽限待最终化尾巴 30s 降频；
  3. 第 3 轮全量复核（`v0.196.2` 基线，发现 P0×1、P1×2、P2×2、P3×2）→ 变基对齐最新主线 `v0.196.3`（`4edfa654`，Multicall3 合并读取与 20s 状态感知轮询），收口本机墙钟慢 ≥ 1s 提前收到 `expired` 的死区、跨拍未送达 `canceling` 禁挂、跨拍持久化 `unverifiedLiveBuyFills` 队列、`erroredBuyTiers` 优先回撤、`markCowNaturalExpired` SQL `side = 'buy_apx'` 及 30s 降频时钟回拨防护；
  4. 第 4 轮独立集成终审（`v0.196.3` 基线 `4edfa654`）：确认 R3 全部 6 项问题彻底闭合，与 `v0.196.3` Multicall3 / 20s 节流 / 高水位防乱序 / 块时间外推无缝集成，判定 **`PASS`（P0 = 0、P1 = 0、P2 = 2、P3 = 2）**。
- **变更范围（基线 `origin/main = 4edfa654`，`v0.196.3`）**：
  - 新增：`docs/reviews/2026-12-07-apyx-buy-rollover.md`
  - 修改：`src/apyx/exec-types.ts`、`src/apyx/exec-store.ts`、`src/apyx/exec-engine.ts`、`web/src/apyx-exec-form.ts`、`web/src/ApyxTradeTab.tsx`、`test/apyx-exec.test.ts`、`test/apyx-page.test.ts`、`docs/apyx.md`、`docs/frontend.md`
  - 明确零改动：`contracts/ApyxCowVault.sol`、`src/apyx/vault-artifact.ts`、`src/apyx/vault-deploy.ts`、`src/apyx/wallet.ts`、`deploy/`、`APYX_EXEC_SCHEMA_VERSION`（维持 `2`）

## 一、已核实内容

1. **0 空档临期接力与主网 `finalized` 核验保留（D1/D2）**：
   - `refreshLeadSec` 前后端校验同步放宽至 `10–120s`（仍要求 `< orderTtlSec - 30`），默认调整为 `30s`（兼容旧版 `20s` 下限）。
   - Vault（`eip1271`）进入临期窗时 **0 Gas** 先挂新单，旧单自然到期经原子条件 SQL（`side = 'buy_apx' AND status = 'open' AND cancel_requested_at IS NULL AND rollover_state IS NULL`）标记 `natural_expired` 后仍走主网 `finalized` 规范链归档；EOA（`eip712`）与观察模式先挂新单确认 `open` 后合并 1 次批量免费撤旧单（原子落盘 `canceling` + `eoa_rollover_canceled`），新单拒收或 503 超时则保留旧单护航。
   - 5 道硬护栏全部核实：（1）待最终化尾巴每档 `<= 12` 且滞留 `<= 1800s`，过 60s 宽限后按 `30s` 降频轮询（含时钟回拨保护）且排在活跃单之后；（2）未过期/非尾巴单每档 `<= 1`，`prepared`/`unknown`/改价风控 `canceling` 严格阻断且绝不漂白；（3）新单 `validTo` 无条件满足 `>= now + 60s`、`> now + refreshLeadSec` 与 `> maxExistingValidTo`；（4）`remote.status === 'open'` 核查 `local.status === 'canceling' || local.cancelRequestedAt !== null || orphan`；（5）本拍及跨拍未送达撤单、缺 Gas 冻结、钱包读取错误或未核验成交均 fail-closed 拦截 Step 3 新挂单。
   - 退出卖单（`sell_apx`）保持严格单飞不重叠，且实盘卖单成交仍通过 `isLiveFill: true` 触发 `v0.196.3` 尾随钱包强刷、绝不混入买单 `unverifiedLiveBuyFills`。
2. **槽位 `max` 预算与 L054 跨拍余额证明（D1/D3/D4）**：
   - `computeBuyLadderBudget` 统一服务 `syncBuyLadder` 与 `stateView()`：满额配置（`sum(tiers) == maxTotalUsdc == walletUsdcBal`）下合法临期接力对、时钟慢 1s 提前收到 `expired` 的 `natural_expired` 旧单以及待最终化队列按槽位 `max` 计占；孤儿单、异钱包单、改价风控撤单及 Step 3 中的发单 `unknown` 保守全额累加。Step 2 主动回撤对 `[临期 open 旧单, 503->404 unknown 尝试]` 解耦按槽位 `max` 判定，避免单次瞬时 503 误撤无辜档位或冻结 0-ETH Vault，真实超限时按 `刚成交(0) < 孤儿(1) < 含未知/异常查单(2) < 健康(3)` 排序回撤。
   - 按 `walletEpoch` 隔离的持久化 `unverifiedLiveBuyFills` 覆盖启动恢复、Vault 回执与查单全部买单成交入口，与 `v0.196.3` 尾随强刷合并为单次 RPC（常态零额外 RPC 消耗）；仅在成功刷新覆盖 `fillBlock` 时裁剪，刷新失败仅裁剪 `latest > fillBlock`（消除 15m 滞后下二次扣减误撤），持续滞后或 `paused/stopped -> start` 期间跨拍留存。
3. **前后端一致性、UI 验收与组件隔离（D5/D6/D7）**：
   - `web/src/apyx-exec-form.ts` 与 `src/apyx/exec-types.ts` 校验规则完全一致；`ApyxTradeTab.tsx` 复用既有 `.apyx-cell-sub` 展示按 `(validTo DESC, createdAt DESC)` 排序的接力旧单与 KPI 摘要，零新增 CSS、零内联 `style=`。
   - `deploy/component-digests.mjs` 核实模块边界零泄漏，仅 `executor` 变更。

## 二、四轮独立 R3 审查发现与处置

| 轮次 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- |
| 第 1 轮 | **P0**（2 条） | `src/apyx/exec-engine.ts` | (1) 成交后 `refreshWalletOnchainState` 未验成功与区块高度（L054）；(2) `cancelOrderBatch` 触发 Vault 缺 Gas 冻结后未在 Step 3 前中止 → 已分别引入区块高度证明护栏与 Step 3 前 fail-closed 拦截 |
| 第 1 轮 | **P1**（1 条） | 分支基线与归档路径 | 主线推进至 `v0.196.2`（`cow-finality.ts`）→ 变基原生重做，新增 v2 可空列 `rollover_state` 与分离 `live`/`finalizing` 上限 |
| 第 1 轮 | **P2**（2 条）/ **P3**（1 条） | `exec-engine.ts` / `docs/apyx.md` / `test/apyx-exec.test.ts` | 补齐 0-ETH 冻结与毛敞口文档、503/pause/`prepared` 失败测试、`remote=open` 核查 `cancelRequestedAt !== null`、`tierPreviews` 严格按 `(validTo DESC, createdAt DESC)` 排序 → 全部闭合 |
| 第 2 轮 | **P0**（3 条） | `src/apyx/exec-engine.ts` | (1) `reconcilePendingVaultTxs` 买单成交绕过 L054 护栏；(2) `prevTickUsdcBalRaw` 在主网 15m 滞后叠加 RPC 抖动时二次扣减误撤；(3) 重叠窗单次 `getOrder`/`postOrder` 503 导致 `open` 降级 `unknown` 与跨档误撤/0-ETH 冻结 → 全部修复并补齐专项回归 |
| 第 2 轮 | **P2**（3 条） | `src/apyx/exec-engine.ts` | (1) 非 Gas 撤单未送达中止同拍 Step 3；(2) 硬护栏 3 无条件拦截空档首单出生即临期；(3) 活跃单优先 + 过宽限待最终化尾巴 30s 降频 → 全部修复并补齐回归 |
| 第 3 轮 | **P0**（1 条）/ **P1**（2 条） | `src/apyx/exec-engine.ts` | (P0) 本机墙钟慢 ≥ 1s 提前收到 `expired` 落入双计死区误撤新单；(P1 #1) 跨拍未送达 `canceling` 第 2 拍起绕过禁挂；(P1 #2) L054 未核验成交仅留存单拍且非 `running` 态提前清空 → 全部修复并补齐回归 |
| 第 3 轮 | **P2**（2 条）/ **P3**（2 条） | `exec-engine.ts` / `exec-store.ts` / 文档 | `anomalousTiers` 并入 `erroredBuyTiers`、变基对齐 `v0.196.3` 并更新回滚基线、`markCowNaturalExpired` SQL 增加 `AND side = 'buy_apx'`、30s 降频增加时钟回拨保护 → 全部闭合 |
| 第 4 轮 | **终审 `PASS`（`P0=0, P1=0, P2=2, P3=2`）** | `origin/main (v0.196.3)` 工作树 diff | 确认 R3 全部 6 项闭合与 `v0.196.3` 无缝兼容。登记 2 条 fail-closed 保守侧 P2（不致资金/订单错误，不阻断合并）：① `onchainWalletError !== null` 拦截 Step 3 时 `walletPollIntervalMs()` 维持 `v0.196.3` 的 20s 运行周期（避免异常期打爆 RPC 配额，20s 自动恢复；使用默认值 `refreshLeadSec = 30s` 留有余量）；② CoW 远端回 `cancelled` 且本地保留 `cancelRequestedAt === null`（防 Vault 伪造撤单）时，跨拍未送达门禁最晚在该单 `validTo` 自动解除。另登记 2 条防御性 P3：`markCowEoaRolloverCanceling` 对称追加 `AND side = 'buy_apx'`；Step 3 预算判定前按最新 `this.onchainWallet` 复算余额变量。 |

## 三、验证证据

- **已运行（Windows 原生，基于 `v0.196.3` `4edfa654` 最终源码实跑）**：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（退出码 `0`）
  - `pnpm build:web`（`vite build`）：通过（`✓ built in 1.44s`）
  - `node --test --test-reporter=dot test/apyx-exec.test.ts test/apyx-page.test.ts test/apyx-cow-eip712.test.ts test/apyx-vault-contract.test.ts test/apyx-abi.test.ts test/apyx-alerts.test.ts test/apyx.test.ts test/apyx-wallet-finality.test.ts`：全部通过（0 失败；含 `test/apyx-exec.test.ts` 全部 `v0.196.3` `RPC 降耗回归 A/B/C/D` 与新增 6 组方案 B / R1 / R2 / R3 回归套件）
  - `node --test --test-reporter=dot test/apyx-backfill-budget.test.ts test/apyx-deploy-nonce.test.ts test/apyx-legacy-deploy.test.ts`：全部通过（22/22，至此全部 11 份 Apyx 测试全绿）
  - `node --test --test-isolation=none --test-reporter=dot test/executor-modules.test.ts`：通过（0 失败）
  - `git diff --check` 与 `node deploy/component-digests.mjs .`：通过（0 空白异常、组件边界零泄漏，已清理临时 `.*-sha256`）
  - 本地离线替身 `scripts/dev-apyx.ts --port 4752` 内置浏览器双视口验收（`1280×800` 与 `390×844`，`web/` 代码自该次验收后零改动）：0 控制台/pageerror/CSP 报错、0 内联 `[style]`、0 横向溢出，核验 KPI 副文、表头 `TTL 180s · 提前 30s 接力（0 空档）`、`#apyx-cfg-lead` 拦截 `9` 并成功保存 `15`（表头实时刷新为 `提前 15s 接力（0 空档）`）
- **未运行**：
  - 本机为 Windows，不运行 Linux POSIX/systemd 与 `deploy/test-install.sh` 验收（交由主线推送触发的 Ubuntu CI 验证）
  - 真实以太坊主网 RPC、真实 CoW OrderBook API 主网发单与真实 Binance `STRCUSDT` 账户实盘闭环（含重叠期极端同块双成与 0-ETH Vault 缺 Gas 冻结实盘行为）

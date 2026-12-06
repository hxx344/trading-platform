# Apyx 自动退出卖单保守定价锚口径修复代码审查记录

- **日期**：2026-12-06
- **基线 / 回滚版本**：基线 `v0.196.0`（`4fbcfe5a`）/ 回滚版本 **`v0.196.0`**（`sudo bash install.sh --version v0.196.0`；本次零数据库迁移、零 `contracts/ApyxCowVault.sol` / `apyx-wallet.json` / `config.json` / `secrets.json` / 前端 / 部署脚本变动，直接回退即可无损恢复）
- **风险等级**：**R3（高风险）** — 涉及以太坊主网 CoW Swap 自动退出卖单底线定价、非紧急/紧急退场门禁（含实盘 Binance `STRCUSDT` 新鲜度隔离与 `urgent` 减险短超时）及 `anchorCrAtCreate` 记账口径。
- **审查方式**：采用 **两轮完全独立只读 R3 审查**（每轮新开只读审查代理，与作者上下文隔离，严禁读取历史讨论与作者自评）：第 1 轮全量对抗审查发现 P1 1 条、P2 1 条 → 修复并补齐回归测试与文档 → 第 2 轮独立复核确认首轮 P1/P2 生产实现彻底关闭（`P0=0, P1=0`），仅指出 1 条测试断言 P2 → 同步收口该测试断言并重跑全套本地验证（最终 **`P0=0, P1=0, P2=0, P3=0`**，满足 R3 合并门槛）。
- **变更范围（相对 `HEAD = 4fbcfe5a` / `v0.196.0`）**：
  - 修改：`src/apyx/exec-types.ts`、`src/apyx/exec-engine.ts`、`test/apyx-exec.test.ts`、`docs/apyx.md`
  - 新增：`docs/reviews/2026-12-06-apyx-exit-sell-anchor.md`

## 一、已核实内容

1. **退出卖单定价原语与精度护栏（D1 / L208）**：
   - `src/apyx/exec-types.ts` 新增纯函数 `computeExitSellPricing`：非紧急退场（`urgent=false`）严格要求 `anchor.ok && anchor.anchorCr > 0`，底线 `floorTarget = anchor.anchorCr * exitTargetRatio * (1 - exitDiscountBps / 10_000)` 与 `evaluateExitPositions` 触发判定 `curveSell / anchor.anchorCr >= exitTargetRatio` 100% 同源，STRC 盘外上涨时保守锚仍封顶于链上 `cappedCr`；`computeSellOrderAmounts` 的 `BigInt` `ceilDiv` 保证成交均价不低于卖单限价；Vault（`eip1271`）`effectiveMinSell1e8` 交叉相乘护栏零回归，实时锚低于链上 `cappedCr` 时高于护栏正常挂单并通过真实 `@ethereumjs/vm` `isValidSignature`，低于护栏继续返回 `vault_min_sell_blocked`。
2. **模式隔离、同窗采样与异步重读（D1 / D2 / D3 / L084 / L091 / L100 / L206）**：
   - `src/apyx/exec-engine.ts` 抽取 `readFreshStrcBook` / `resolveFreshStrcPrice` 统一服务于 `sampleStrcPrice`、`evaluateExitPositions` 与 `submitExitSellOrderForPosition`：实盘模式严格仅采信 Binance 执行连接器新鲜盘口（绝不回落 Hyperliquid/监控公开报价），并按持仓自身 `pos.mode` 隔离。
   - 非紧急实盘退场（`pos.mode === 'live' && !urgent`）在 `evaluateExitPositions` 与 `submitExitSellOrderForPosition` 均显式要求 `strcLive.fresh === true`（与 `cappedCrOffHours` 解耦），同时保持 `anchor.ok && anchor.anchorCr !== null` 门禁；`urgent=true`（超时强平与手动平仓）遵守 L084 跳过非紧急门禁与目标底线，保持 `Math.max(exitDiscountBps, 60)` 让利语义并按 `anchorCr → min(cappedCr, liveEstimatedCr) → cappedCr → anchorCrAtEntry` 顺序记录 `anchorCrAtCreate`。
   - 实盘退出在 `enqueuePositionWork(positionId)` 串行互斥块内使用 `Promise.all` 并行执行 `refreshWalletOnchainState` 与 `readFreshStrcBook`（两者内部全路径 `try/catch`，无未捕获 rejection 或互相悬挂风险），异步结束后按 L091/L100 完整重读运行态、持仓（含 `attention` 拦截）、在途卖单、钱包身份、`latestCfg`、`snap` RPC 新鲜度、`nowMs` 与 `hedged` 实时回归比率。
   - `urgent=true` 下 `readFreshStrcBook` 通过无超时形式 `anySignal([signal, localCtrl.signal])` + `timeoutTimer.unref?.()`（默认 2s，严守 L206 零 `AbortSignal.any`）防 Binance 黑洞阻塞减险，在 `finally` 同步执行 `clearTimeout`、`removeEventListener` 与 `localCtrl.abort()` 立即摘除长期 `signal` hub 链接，超时/失败时仅回落经 `resolveFreshStrcPrice` 新鲜度复核的 `hedger.lastBook()`。
3. **文档与变更卫生（D5 / D7）**：
   - `docs/apyx.md` §6.2 与 §8.7 完整回填 R3 四项（用户可见变化、影响面、失败处置与回滚版本 `v0.196.0`、本次不做），与代码语义一致；`DEFAULT_APYX_EXEC_CONFIG.hedgeRatio`（`0.80`）、`contracts/ApyxCowVault.sol`、`apyx-exec.sqlite` 结构及无关文件零改动。
4. **实际对照核验的 `LESSONS.md` 条目**：
   - `L039`、`L049`、`L054`、`L063`、`L084`、`L089`、`L091`、`L092`、`L093`、`L095`、`L100`、`L110`、`L201`–`L214`（重点核对 `L039`、`L054`、`L084`、`L091`、`L092`、`L093`、`L095`、`L100`、`L110`、`L206`、`L208`、`L212`）。

## 二、两轮独立 R3 审查发现与处置

| 轮次 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- |
| 第 1 轮 | **P1** | `src/apyx/exec-engine.ts` / `docs/apyx.md` / `test/apyx-exec.test.ts` | 美股盘中/收盘 2 小时内（`cappedCrOffHours === false`）实盘非紧急退场在 Binance `STRCUSDT` 盘口不可用或过期时未 fail-closed，仍静默退回链上 `cappedCr` 挂单且与 §8.7 承诺不符 → 已在 `evaluateExitPositions`（`liveStrcReady`）与 `submitExitSellOrderForPosition` 实盘分支（`!urgent && !strcLive.fresh`）显式 fail-closed 拒挂，`urgent=true` 保持放行，同步修正 `docs/apyx.md` §8.7 并补充 `cappedCrOffHours: false` 下 `hedged`/`unwinding`/竞态/超时全回归（第 2 轮核验关闭） |
| 第 1 轮 | **P2** | `src/apyx/exec-engine.ts` / `test/apyx-exec.test.ts` | `urgent=true` 仅用 STRC 记录审计字段却与 `refreshWalletOnchainState` 串行等待完整 10s Binance 超时 → 已改为 `Promise.all` 并行执行，并为 `urgent=true` 的 `readFreshStrcBook` 绑定 2s `anySignal`（L206 零泄漏）短超时与经新鲜度复核的 `lastBook()` 回落，补充超时中止与新旧缓存回落回归（第 2 轮核验生产实现关闭） |
| 第 2 轮 | **P2** | `test/apyx-exec.test.ts` | P2-A 并行回归断言未限定 `rpcInFlight` 期间置位且未 `clearTimeout` 清理 300ms 兜底定时器，退回串行时仍可能永真通过 → 已改用 `rpcInFlight` 标志 + `raceWinner === 'quote'` 双断言并在 `finally` 中 `clearTimeout`，零生产代码改动 |

## 三、验证证据

- **已运行（完成全部修改与第 2 轮测试 P2 收口后在最终工作区实跑）**：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：退出码 `0`
  - `pnpm build:web`（`vite v8.2.2`，`✓ 2214 modules transformed`）：退出码 `0`
  - `node --test test/apyx-exec.test.ts test/apyx-cow-eip712.test.ts test/apyx.test.ts test/apyx-page.test.ts test/apyx-abi.test.ts`：**57/57 通过**（0 失败，0 跳过，退出码 `0`）
  - `node --test --test-isolation=none test/executor-modules.test.ts`：**21/21 通过**（0 失败，0 跳过，退出码 `0`）
  - `git diff --check`：退出码 `0`（零混合换行与尾随空白）
- **未运行**：
  - 真实以太坊主网 RPC、真实 CoW OrderBook API 主网发单与真实 Binance `STRCUSDT` 账户实盘验证
  - GitHub Actions 分支/主线 Ubuntu CI（含 Linux 权限与 systemd 套件，待合入推送后由 CI 执行）

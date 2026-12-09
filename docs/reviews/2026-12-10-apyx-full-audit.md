# Apyx 全栈审计修复（循环贷、CoW/Kyber 双通道、多节点防毒化与冷钱包护栏）审查记录

- 日期：2026-12-10
- 功能基线：`db1fc2b81738903574a9bd81343ec689f11f267b`（`fix(apyx): 收敛全栈审计发现的循环贷、双通道挂单与多节点防毒化缺陷`，基于 `v0.249.0` 主线 `4c7bfe12`）；R3 首轮审查修复：`356a885275594c381fdf6434ecd2415413cdfd6d`
- 范围：`v0.249.0` 主线到 `356a8852` 的 `src/apyx/`、`src/service/http-server.ts`、`src/service/worker-supervisor.ts`、`scripts/apyx-rollback-config.ts`、`web/src/apyx-*`、`web/src/Apyx*.tsx`、`docs/apyx.md` 与 `test/apyx*.test.ts`、`test/aster-wick-thread.test.ts`；本文件为后续纯文档提交
- 等级：R3（Apyx 原子循环贷与 CoW/Kyber 实盘下单对冲状态机、SQLite 账本重算、冷钱包金库调用编解码、跨线程 L205 冻结边界与错误凭据脱敏）
- 审查方式：作者自审；两路并行独立高深度只读 R3 首轮审查（CoW/Kyber/Monitor/Service 一路、Flash-Loop/冷钱包前端一路）；修复后新轻量只读审查者二轮增量复核（`db1fc2b8..356a8852`）
- 回滚版本：`v0.249.0`。无破坏性数据库表结构迁移（SQLite 表与版本保持向后兼容，新增 `kyber_cancel_verified:*` 元数据键在旧版被安全忽略）；实盘回滚前须停止循环贷与 CoW/Kyber 自动执行，确认无在途链上交易与未平对冲缺口后再切回 `v0.249.0`

## 结论

P0 为 0、P1 为 0、无新引入阻断问题，达到 R3 合并门槛。二轮增量复核确认首轮 1 项 P0、3 项 P1、6 项 P2 及 1 项文档对齐全部代码闭环，并顺查全部共享契约调用方无回归；1 项跨场所采样切换独立单测覆盖缺口按 P2 登记，不阻塞合并。配套私库 `hxx344/vault-contracts` 第二批工具链缓存与文档改进已独立通过复审并发布 `v1.0.3`（`10488f2`，运行时字节码哈希零变更）。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P0 | 绑定实盘 `MorphoLoopVault` 且存在链上抵押或实盘活跃仓时，运行 `observe` 会话触发休市投影 LTV 自动降杠杆（`positionId: null, closeAll: true`）或观察态 `executeEmergencyDeLeverage` 会将 `effectiveMode` 误升级为 `'live'`，存在观察会话误发主网平仓与实盘 Binance 平空或抛 `409 wallet_mismatch` 的风险 | `src/apyx/flash-loop-engine.ts` 在 `evaluateActivePositionExits` 两处自动退场统一传 `allowedMode: this.mode`，`executeDeLoopInternal` 对非手动路径（`params.manual !== true`）严格按 `pos ? pos.mode : (params.keeperMode ? 'live' : this.mode)` 隔离（保留手动 `manualDeLoop` 全平防误触 `409 wallet_mismatch / onchain_state_unknown` 保护）并强化双向 `allowedMode` 校验；`test/apyx-flash-loop-engine.test.ts:16903-17113` 回归验证观察态休市自动退场与紧急减仓零主网发单、零实盘 Binance 下单且实盘仓保持 `hedged`、观察仓 `closed`。复审顺查全部 5 处调用方确认闭环 |
| P1 | `isKyberCancelConfirmed()` 把未经终局区块事件验证的候选块高元数据 `kyberCancelBlockKey` 当作已证明撤单，可绕过 `dismissPosition` 未过期挂单门禁或将未证明撤单加守恒失配误判为 `'canceled'`（违背 L054） | `src/apyx/kyber-finality.ts` 新增 `verifiedKyberCancelKey`，`src/apyx/kyber-engine.ts` 仅在 `readFinalizedKyberOrderCancel` 返回 `status === 'confirmed'` 时写入，`src/apyx/exec-engine.ts` 将 `isKyberCancelConfirmed` 收紧为仅采信 `hasProvenKyberCancel`；`test/apyx-exec-regressions.test.ts:6912-6958` 回归验证仅注入 `kyberCancelBlockKey` 时 `dismissPosition` 仍以 `409 open_orders` 拒绝，写入 `verifiedKyberCancelKey` 后方放行。复审顺查全部撤单与结清调用点确认闭环 |
| P1 | `checkLiveMarketConfigMismatch()` 未拦截实盘运行/暂停态 `saveConfig` 切换 `marketKey`，且 `checkOpenSafetyGates` 与 `executeOpenLoopInternal` 缺少实盘市场失配门禁 | `src/apyx/flash-loop-engine.ts` 在实盘 `running/paused` 态 `saveConfig`、`checkOpenSafetyGates` 入口及 `executeOpenLoopInternal` 串行区内补齐 `market_mismatch` 拦截，同时严格保持平仓与紧急减险路径不设此门禁（符合 L084）；`test/apyx-flash-loop-engine.test.ts:17128-17176` 验证三处 `409 / market_mismatch` 阻断。复审确认闭环 |
| P1 | `deriveMarketContext` 以 `strcOverride !== undefined` 判定 `anchorStrcRef` 的 `liveFromBinance`，调用方传入 `strc.price`（`number \| null`）恒非 `undefined` 导致观察态跨所现价绕过同所锚定检查 | `src/apyx/flash-loop-engine.ts` 由 `sampleStrcPrice` 显式返回 `fromBinanceConnector: boolean` 并透传 `deriveMarketContext(..., strcFromBinance)`；`test/apyx-flash-loop-engine.test.ts:17115-17125` 验证 `fromBinanceConnector=false` 且 `hyperliquid` 主场所时拒绝 `binance_kline` 跨所基准、放行同所 `hyperliquid_kline` 基准。复审顺查全部 9 处调用方确认闭环 |
| P2 | `mergeFinalizedDustBuckets()` 与 `requireRotationWallet()` 调用无参 `listKyberDust()` 跨金库扫描碎单桶 | `src/apyx/kyber-engine.ts` 限定 `listKyberDust(activeVault)` 与 `activeAccountKey`，`src/apyx/exec-engine.ts` 限定 `listKyberDust(vault)`；`test/apyx-kyber-engine.test.ts:2149-2173` 验证跳过异金库碎单桶。复审确认闭环 |
| P2 | `sanitizeExecError()` 未覆盖 `wss?://`、`>64` 位十六进制签名、`Bearer` 与常见键值令牌脱敏 | `src/apyx/exec-types.ts` 补齐全部四类脱敏规则；`test/apyx-exec-regressions.test.ts:6960-6964` 回归验证。复审确认闭环 |
| P2 | `ApyxRpcClient` 前跳上限按轮询拍 `+64` 棘轮累加，且冷启动落后节点后缺少与回退分支对称的多节点前跳共识自愈 | `src/apyx/rpc.ts` 改用非棘轮 `(jumpAnchorBlockNumber, jumpAnchorObservedAtMs)` 锚点计算物理块高上限，并提取共享 `hasPeerConsensus()` 在回退与超限前跳分支对称自愈；`test/apyx.test.ts:2937-2976` 验证单恶意节点连续轮询不棘轮抬升及双节点共识自愈。复审确认闭环 |
| P2 | 观察态 `strcSamples` 未按行情场所 `venue` 隔离，连接器与监控源切换时可能因跨所基差误触发急跌暂停 | `src/apyx/exec-engine.ts` 与 `src/apyx/flash-loop-engine.ts` 为样本记录 `venue` 并要求同场所至少 2 个窗口内样本才计算 1m/5m 跌幅。复审确认生产逻辑闭环；跨场所切换不误熔断的独立单测缺口按 P2 登记，后续维护时补齐 |
| P2 | `FlashLoopBlockWatcher` WS 心跳裸 `eth_blockNumber` 直接 `emitBlock` 推进高水位，且 `flash-loop-engine` 两处回退裸 `eth_blockNumber`（违背 L223） | `src/apyx/flash-loop-watcher.ts` 改为仅对 WS 心跳做跳变边界校验以剔除恶意连接而不 `emitBlock`，`src/apyx/flash-loop-engine.ts` 移除两处无时间戳 `eth_blockNumber` 回退；`test/apyx-flash-loop-infra.test.ts:5331-5362` 验证 WS 心跳不推进 `lastBlockNumber` 且不触发 `onNewBlock`（心跳 `+50_000` 断连子分支复用 `validateWsBlock`，登记未单独拆出断言） |
| P2 | 后端 `buildFlashLoopOwnerCalldata` 允许 `ownerDeLoop` `minLoanOut = 0`；前端离线直接调用 `encodeFlashLoopVaultIntent` 时允许未核验全仓抵押的 `withdrawCollateral='max'` | `src/apyx/flash-loop-wallet.ts` 收紧 `minLoanOut > 0`，`web/src/apyx-flash-loop-intent.ts` 对未开启独立节点全仓核验的离线编码拒绝 `'max' / UINT256_MAX`，保留 `verifyFlashLoopWalletVault` 独立节点 `getPositionState().collateral` 精确比对；`test/apyx-flash-loop-infra.test.ts:5158-5170` 与 `test/apyx-flash-loop-page.test.ts:3221-3233, 3628-3643` 覆盖校验。复审确认闭环 |
| P3 | `docs/apyx.md` 第 23.1 节两处表述（多仓升级 `closeAll` 条件、一键部署联动同市场预言机前提）与代码细节存在轻微措辞偏差；二轮复审另指出 `submitOffHoursPlan` 未显式冗余传 `allowedMode: this.mode` | `docs/apyx.md:1073, 1076` 已精确对齐实现；`submitOffHoursPlan` 仅在 `this.mode === 'live'` 分支内以 `manual: false` 调用，`executeDeLoopInternal` 恒解析为 `'live'`，登记不阻塞合并 |

## 已运行

- `pnpm check`：通过。
- `pnpm build:web`：通过。
- 单元测试：`node --test --test-reporter=dot test/apyx*.test.ts test/aster-wick-thread.test.ts`（基线全量 24 个测试文件通过；首轮修复后复跑受影响 `test/apyx.test.ts`、`test/apyx-kyber-engine.test.ts`、`test/apyx-exec-regressions.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/apyx-flash-loop-engine.test.ts` 全部通过）。
- 浏览器验收：`node --test --test-reporter=dot web/browser/apyx-vault-deploy.test.mjs web/browser/apyx-vault-binding.test.mjs`（基线全通过，首轮修复前端意图文件后重跑 `apyx-vault-deploy.test.mjs` 桌面与移动端通过）。

## 未运行与待实测

- 本机 Windows 未跑 Linux 全量 `pnpm test` 与 `deploy/test-install.sh`，由分支及主线 GitHub Actions CI 在 Ubuntu 环境完整执行并作为发布门禁。
- 未触碰线上服务器、真实以太坊主网资金账户与 Binance 实盘账户；升级后须在观察模式及低额实盘下持续核对多节点区块高水位切换与循环贷减仓对账指标。

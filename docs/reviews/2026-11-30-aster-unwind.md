# ASTER 配对双边错价 GTX 拆单平仓 R3 审查记录

2026-11-30，R3（实盘双边 Post-Only `LIMIT + GTX` 挂撤单、防自成交间距与时序、有界恢复状态机、独立持久化 `aster-unwind.sqlite`、同账户/同 API 钱包串行排队、HTTP 鉴权与脱敏）。原基线 `879ef07`（`v0.127.1`），随后无冲突变基至最新主线 `6232fa1`（`v0.130.0`），对应回滚版本 `v0.130.0`（`sudo bash install.sh --version v0.130.0`，不迁移主库 `executor-live.sqlite` 与配置文件）。变基后涉及提交：`d6cc301`、`47cccac`、`c8447c5`。范围：

- **后端与传输**：`src/aster/client.ts`、`src/aster/trading.ts`、`src/aster/unwind-contracts.ts`、`src/aster/unwind-store.ts`、`src/aster/unwind.ts`、`src/executor.ts`、`src/http.ts`、`src/service/main.ts`
- **前端与预览**：`web/src/PairUnwindPanel.tsx`、`web/src/unwind-form.ts`、`web/src/PairsWorkspace.tsx`、`web/src/api.ts`、`web/src/styles.css`
- **测试与文档**：`test/aster.test.ts`、`test/aster-unwind-math.test.ts`、`test/aster-unwind.test.ts`、`web/test/unwind-form.test.mjs`、`web/test/api.test.mjs`、`AGENTS.md`、`docs/{aster-unwind,frontend,live-results}.md`

设计与回滚细节见 [aster-unwind.md](../aster-unwind.md)、[frontend.md](../frontend.md)，待实测项在 [live-results.md](../live-results.md)。

历经**三轮独立只读审查**，审查者上下文与作者隔离。第一轮审出 1 个 P0、4 个 P1、4 个 P2、1 个 P3；针对性修复（现变基为 `47cccac`）后，第二轮独立复核发现 1 个由状态映射引发的 P0（误杀 `PARTIALLY_FILLED`）及 3 个 P1（队尾取消删锁、`unknown > 120s` 取消锁死、L054 窗口计时基准）、4 个 P2、3 个 P3；继续全部修复（现变基为 `c8447c5`）后，第三轮独立只读复核确认第二轮 11 项问题**全部闭环**，结论为 **`P0 = 0, P1 = 0, P2 = 0, P3 = 1`**（仅 1 项非阻塞 P3 清理文案登记），满足合并与发布门槛。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P0 | `tickTask` 在 `await depth()` / `await cancelOneOrder()` 期间收到 WS 成交后仍按旧余额下新单，且 `placeOneOrder` 事务内未复核 `legRemaining` 与 `maxImbalanceQty` 余量 | 已修（`47cccac`）：引入 `fillSeq` 并发失效检查，Phase A/depth/Phase B 每步重检 `fillSeq`，并在 `placeOneOrder` `s.tx()` 内复核 `lastSceneReadAt`、目标剩余量与 `maxImbalanceQty` |
| 第 1 轮 P1 | `refreshScene` 异步读持仓期间遇到 WS 成交仍写入旧 `actualQty` + 新 `filledAtActualQty`；以及 L054 持仓接口短暂滞后风险 | 已修（`47cccac` + `c8447c5`）：`seqBefore` 变化或 `missingFromBook` 时跳过提交强制下轮重读；以首次观测滞后 `sceneLagSince` 为起算点建立 10 秒有界重试保护 |
| 第 1 轮 P1 | 撤单超限 / `unknown` 超时进入 `halted` 后仍每 1 秒重发 `DELETE` 并变更计数刷屏告警；且 `-2011`+`-2013` 或超时未结清锁死配对唯一索引 | 已修（`47cccac` + `c8447c5`）：增加 `exhausted` 标记停发自动撤单、固定 `haltTask` 原因串并退避至 30 秒只读核对；对齐 `-2011`+`-2013` 与 `openOrders`/`positionRisk` 出口，并在 `views.cancel` 赋予 `unknown` 独立 `recoveryStartedAt` 计时窗实现安全退出 |
| 第 1 轮 P1 | 净敞口接近上限时 `pickClipQuantity` 生成低于 `minNotional` 的委托导致 `-4164` 异常暂停；未在预览拦截过小 `clipQty` | 已修（`47cccac` + `c8447c5`）：`room < remaining` 钳制至 `< minNotional` 时暂停领先侧，`computeQuotes` 最终限价名义不足同样暂停；`preview` 拦截 `clipQty * extBid < minNotional` |
| 第 1 轮 P1 | `AsterClient.signed` 对同一 API 钱包（`signer`）未串行排队，多循环并发读取与下单网络乱序可引发 `-1022` | 已修（`47cccac` + `c8447c5`）：`AsterClient` 新增 `signerQueues` 按 `signer` 串行取号发包，并在整链 `tail.then(...)` 后清理锁键（第 3 轮核实尾请求取消不放行并发） |
| 第 1 轮 P2 | 限价回报缺少 `executedQty <= origQty` 等校验；WS 抢先 `EXPIRED` 漏记 `consecutiveGtxMisses`；运行中未查新开双向对锁；L093 中间读错未清零 `unknownMissingReads`；回归用例缺口 | 已修（`47cccac` + `c8447c5`）：补全约束与测试；其中第 2 轮发现的 `applyReportToOrder` 把映射后 `'open'`（含 `PARTIALLY_FILLED`）误判未成交的 P0 及迟到旧 REST 回报覆写、`checkGoneAndConsistent` 异常归零、4 项回归用例等共 11 项全部于第 3 轮复核关闭 |
| 第 1 轮 P3 | 前端极小持仓默认 `clipQty` 偏大/变 `'0'`、`extSpread` 固定 4 位精度、`stopping` 下 15 次 GTX miss 误转 `halted`、临时网络错误提示残留 | 已修（`47cccac` + `c8447c5`）：按分档格式并兜底、按 `tickSize` 动态精度、排除 `stopping` 转 `halted`、正常更新盘口后清除临时重试原因 |
| 第 3 轮 P3 | `pausing`/`stopping` 若前轮写入临时网络异常 `reason`，在完成撤单收敛为 `paused`/`canceled` 后直接 `return` 会保留该提示；`sceneLagSince` 未在任务终结时删键 | 登记不阻塞：不影响安全、资金与功能收敛，待后续维护顺手清理 |

已运行（并已于无冲突变基至主线 `6232fa1` / `v0.130.0` 后复跑当地全套关联检查通过）：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，零错误）。
- `pnpm build:web`（`web/src/*` 终版代码后构建通过，`✓ built in 484ms`）。
- `node --test --test-reporter=spec test/aster-unwind-math.test.ts test/aster-unwind.test.ts web/test/unwind-form.test.mjs web/test/api.test.mjs`（21 项通过，含正反方向全平、对锁歧义、`PARTIALLY_FILLED` 中间态/迟到回报、`depth`/Phase A WS 并发成交、L054 滞后、孤儿 `unw-*`、`unknown > 120s` 暂停后手动退出、L093 重置、`-4164` 尘埃完成、鉴权与只读令牌隔离）。
- `node --test --test-reporter=dot test/aster.test.ts test/adl.test.ts test/positions.test.ts test/transfer.test.ts`（含新增 `signerQueues` 排队与尾请求取消用例，全部通过）。
- 第三轮只读审查独立复核：`node --test --test-reporter=dot test/aster-unwind-math.test.ts test/aster-unwind.test.ts test/aster.test.ts web/test/unwind-form.test.mjs`（32 通过）与 `web/test/api.test.mjs test/adl.test.ts test/positions.test.ts test/transfer.test.ts`（93 通过）。
- 浏览器验收（见 [frontend.md](../frontend.md)）：在 `127.0.0.1:4739` 替身后端完成 `1280×800` 与 `390×844` 双视口全流程交互验证（零控制台/pageerror/CSP 报错，无整页横向溢出，表格在 `.table-scroll` 内滚动）。

未运行与限制：

- 真实 ASTER 主网账户下单与盘口延时/成交均价核对尚未运行（待上线后按 [live-results.md](../live-results.md) 小单核对）。
- 本机 Windows 受限于目录 `fsyncSync` EPERM 与 POSIX 文件权限检查，`test/service.test.ts` 目录 fsync 用例、`deploy/test-install.sh` 及完整 Linux CI 交由推送后的 Ubuntu GitHub Actions（`ci.yml`，含 7 组 systemd 验收）执行并核实。

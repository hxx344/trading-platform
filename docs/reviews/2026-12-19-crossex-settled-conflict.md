# CrossEx 已结清延迟推送、WS 空载荷撤单回执与满成跨通道时间偏移修复审查记录

2026-12-19，R3。回滚版本为 **`v0.328.2`**（已核实发布的正式版，基线 `5a4372a7`，8 个签名附件齐全，无 SQLite DDL 与配置迁移；注：`v0.328.3` 架构测试失败未发布，其修复版 `v0.328.4` 正在发布流程中，若已发布也可作为更近回滚目标）。回滚前须停止所有运行中、暂停或待核对的 CrossEx 任务，核清全部 `job.pending` / `job.ioc`、挂单与双腿实仓/残腿，保留原账本与凭据目录即可回退。

## 范围与审查

- **提交区间与文件**：
  - 独立审查原区间（基于 `5a4372a7`）：首审基线 `32f384d2`（`R1_SHA`）、首审修复 `1cac995f`（`FIX1_SHA`）、二轮复审修复 `0c4ea9ba`（`FIX2_SHA`）；变基至最新主线 `08ff2c45` 后对应 `cf7551fb`、`3a3a07a2`、`2932a963`，外加本审查记录与模块索引提交。
  - 涉及文件：`src/crossex/{client,evidence,maker-state,rpi}.ts`、`test/crossex-{client,ws}.test.ts`、`docs/crossex.md`、`docs/module-index.md` 及本审查记录。
- **方案边界**：针对线上普通 Maker 任务 `e3db1e95-8382-4297-9519-21559c5d9ef5`（`v0.328.2`）在 Gate 订单 #63（`2245425742497536`，10/10 全成且 Binance 市价对冲单已结清，`owned` 净敞口已归 0）后约 1.89 秒被误置 `pendingConflict = true` 转入 `review` 的故障，核实并修复后端私有 WS 三类缺陷：（1）已结清满成单 10 秒跨通道时钟偏移窗内合法 `usertrades`、已结清单 10 秒窗一致终态重复推、同毫秒非终态旧推（含 `NEW`/`OPEN` 省略或空串 `executed_qty` 及仅带 `client_order_id` 的合法 `order` 帧）静默忽略且不递增 `revision`，并修复 `tradeMatches` 校验前污染 `fills`；（2）私有 WS `command` 收到空串 `payload: ""` 按无载荷处理，消除满成与撤单竞态下 `100001` + `payload: ""` 误报 `identityConflict`，同时保持 `place_order` 明确拒单归类为 `OrderRejected`；（3）共享 `FULL_FILL_TIME_SKEW_MS = 10_000` 统一 `validateReport`（含共用的双 FOK `resolvePending`）与 `rpi.ts` 的无冲突满成跨通道偏移校验，活单槽静默忽略同毫秒非终态旧推、同毫秒一致终态重复推及满成 10 秒窗一致终态重复推以保持 `prior` 引用/`gateAt`/`revision` 稳定（非满成终态如 `CANCELLED` 收到更晚一致终态推则同步更新 `reports` 对齐 `pendingUpdate` 并严守非满成 REST 校验），并以值等价核验 `matchingTerminal()` 替代严格对象引用比对。未改 SQLite 表结构、`Plan`/`State`/`Runtime` 公共契约、`cmd.hash`、HTTP 路由、鉴权/Step-Up、只读投影脱敏字段、`web/src/crossex/*` 及其他业务模块。
- **三轮独立只读审查**：
  1. **首轮高深度 R3 审查**（独立只读子代理，隔离作者上下文，审查 `5a4372a7..32f384d2`）：检出 **0 P0、2 P1、2 P2**。
  2. **第二轮轻量增量复审**（新开独立只读子代理，仅看 `32f384d2..1cac995f` 与首轮 4 项清单）：确认 P1-1、P2-1、P2-2 已闭合，同时新检出 **1 项 P1**（活单非满成终态 `CANCELLED` 收到更晚时间戳 `T+50` 一致重复推时误复用满成 10 秒保留旧 `prior` 分支）。
  3. **第三轮轻量增量复审**（新开独立只读子代理，仅看 `1cac995f..0c4ea9ba` 与二轮 P1 清单）：确认第二轮 P1 完整闭合，无新增 fail-open、竞态或文档/测试不一致，结论 **0 P0、0 P1、0 P2**（`PASS`）。

## 发现与处置

| 轮次与级别 | 触发与风险 | 修复与失败路径验证 |
| --- | --- | --- |
| 首轮 P1-1 | `src/crossex/maker-state.ts` 活单 `slot` 已有终态（`CANCELLED`/`FILLED`）后收到同毫秒非终态旧推（`NEW`/`OPEN` 空 `executed_qty` 或同量同均价 `PARTIALLY_FILLED`）时，直接落入 `prior.status !== order.status` 误写 `pendingConflict = true` | 在 `prior?.terminal && !order.terminal` 分支先拦截越界时间/超量/同量均价矛盾并写 `conflict`，仅对 `!book.blocked && !ev.pendingConflict && order.at === prior.at` 返回 `false` 静默忽略；严格更旧 `order.at < prior.at` 继续经 `validateReport` 抛错回退 REST。覆以 `test/crossex-ws.test.ts`（`3c` 与 `D.3` 双向用例） |
| 首轮 P1-2 | `src/crossex/maker-state.ts` 无害的延迟/重复推送仍无条件触发 `wake()` 递增 `revision`（可打断 `guardHedge`/`nextTrack`/`readPositions`）；活单满成收到更晚 `T+50` 一致重复推覆写 `reports` 会破坏 `fast.credit()` 引用与 `dispatch()` 的 `gateAt` 校验 | `orderEvent` 改为返回 `boolean`，`link.notify` 仅在返回 `true` 时调用 `wake()`；活单满成 10 秒窗内一致重复推返回 `false` 保留原 `prior` 引用、`gateAt` 与 `revision`。覆以 `test/crossex-ws.test.ts`（`3b` 5+5 两笔增量 0 REST 查单与 `3d` `beforeAccount` 期间 4 次延迟推不递增 `revision`） |
| 首轮 P2-1 | `test/crossex-ws.test.ts` 原活单满成偏移用例合并了 `usertrades(T+20)` 与 `order(T+50)`，掩盖了 `fetchedFullFill`/`staleTime` 与 `matchingTerminal()` 路径；超量成交注释与实际 6 股挂单不符 | 拆分为独立 `3a`（纯 `usertrades(T+20)`，0 次 `orders/` REST）、`3b`、`3c`、`3d` 与 `D.2`/`D.3` 失败路径用例，并修正 `A.5` 为 `4+3 > 6` |
| 首轮 P2-2 | `docs/crossex.md` 未说明 `validateReport` 同由双 FOK `resolvePending` 共享，且列出了未改动的 `test/crossex-rpi.test.ts` | 修正 `docs/crossex.md` 影响面与文件清单为 `test/crossex-{client,ws}.test.ts`，明确说明对共用 `validateReport` 的边界影响 |
| 二轮 P1 | `src/crossex/maker-state.ts` 活单终态重复推分支把 10 秒窗保留旧 `prior` 逻辑套用到了非满成终态（`CANCELLED`），导致 `order.at > prior.at` 时 `reports` 中 `prior.at` 落后于 `capturePush` 已推进的 `ev.pendingUpdate` | 收紧 `return false` 保留旧 `prior` 仅限 `order.at === prior.at` 或 `fullFilled`（10 秒窗内）；非满成终态收到 `order.at > prior.at` 一致终态推经 `validateReport` 后更新 `reports` 对齐 `pendingUpdate`（不改 `fillRevision`，后续仍走 REST 严格回查 `order.at >= pendingUpdate`）。同步修正 `docs/crossex.md` 并补齐 `test/crossex-ws.test.ts`（`3c`/`3e`/`D.4`） |

## 验收结果与未验证项

环境：Windows 原生 Node / pnpm 11.25.0（未启用 WSL）。

### 1. 本地检查

- `pnpm check`：通过（含 TypeScript 类型检查与文档链接校验）
- `pnpm lint:ts`：通过（0 违规）
- `git diff --check`：通过
- `node --test --test-reporter=dot test/crossex-ws.test.ts`：通过（覆盖 `0c4ea9ba` 全部新增正向与 fail-closed 用例）
- `node --test --test-reporter=dot test/crossex-client.test.ts`、`test/crossex-execution.test.ts`、`test/crossex-rpi.test.ts`：通过（`32f384d2`/`1cac995f` 验证，后续仅修改 `maker-state.ts`/`docs/crossex.md`/`test/crossex-ws.test.ts`）

### 2. 未验证项与残余风险

- **线上原始 WS 帧未落盘**：生产环境未留存订单 `2245425742497536` 的原始私有 WS JSON 帧，无法事后唯一归因至单一子因，本次将源码中核实的三类真实缺陷一并闭环。
- **跨重启 `fills` 边界与非满成更晚 WS 帧**：已结清逐笔缓存 `fills` 仅在进程内存保留；非满成终态（如 `CANCELLED`）若上游偶发推送晚于 REST 快照的 `update_time`（`T+50` vs REST `T`），仍按 L212 红线 fail-closed 转入人工 `review`。
- **Linux 全量回归与服务器部署**：Windows 本地未运行全仓 `pnpm test` 与 Linux 专项测试，交由 GitHub Actions 主线 CI（`ci.yml`）与发布门禁（`release.yml`）把关；按规则不改动线上服务器，正式版发布后由用户自行更新。

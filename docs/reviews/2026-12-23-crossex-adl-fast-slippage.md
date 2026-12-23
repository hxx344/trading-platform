# CrossEx ADL 极速触发、连续减仓与保护限价提效降本

2026-12-23，R3。功能基线 `b1a813b0..a7134a80`（基线正式版 `v0.361.0` / `b1a813b0`），四次增量修复与结构重对齐提交依次为 `a7134a80..76ce782b`、`76ce782b..36418879`、`36418879..04d7fbbf`、`04d7fbbf..0f2cddac`。范围包括后端 `src/crossex/{types,client,market,rpi,execution,ledger,evidence,adl-stream,rebalance,adl,service}.ts`、前端 `web/src/crossex/{CrossExAccount.tsx,use-crossex.ts,crossex-form.ts}`、测试 `test/crossex-{client,execution,ws,refusal-contract}.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs` 及[模块文档](../crossex.md#crossex-adl-极速触发连续减仓与保护限价提效降本2026-12-23r3)与模块索引。先做独立只读规划（`8010b78f`），实现后经作者自审与五轮隔离作者上下文的独立只读审查与复核（`eedac94d`、`cc044fa2`、`22d3b580`、`9b18b0a3`、`feab2b41`），所有 P0、P1、P2 清零后放行。

## 关键边界与不变量

- **只读订单流与单一查单前 WS 快结**：`openAdl` 维持只读 `'orders-only'`，绝不在独立订单流上发送写指令。WS 秒结仅在首次 REST 查单前（`reads === 0 && !wsUnsafe`）、当前 live 会话严格早于发单时刻建连（`connectedAt > 0 && connectedAt < sentAt`）、发单后未断线（`lastLostAt < sentAt`）、无溢出/采证失败且校验全部字段、时间窗、无倒退/均价冲突的精确满成时生效；一旦进入 REST 梯形查单或任意校验失败，立即通过 `adlOrderPush.markUnsafe(text)` 与持久化 `pending.wsUnsafe = true` 永久锁定走 REST `GET orders/<id>`。
- **三档自适应保护限价 IOC**：新发保护单统一为 `LIMIT + IOC + reduce_only`（1/2/3 档冲击 12/25/50 bp、单批名义 10k/20k/30k USD、缓冲 +5/+8/+15 bp、硬顶距最优价 20/35/65 bp 且距标记价 100 bp，可见安全深度按 85% 缩批并保留防碎余量，满成逐级回落 1 档），同时兼容历史在途 `MARKET/IOC` 保护单结清与核查，继续禁止任何 `cx-reb-adl-*` 委托走 `proveMissing` 查无归档。
- **批前/批间双路径与 L091/L054/L234**：路径 A 保留并发原号详情 + 免查杠杆轻账户 + 双腿有界重叠拆窗历史核对 + 150ms 双读；路径 B 仅在满成续批且无排队合并/非重启复核时合并批后与批前核仓，仍严格保证先 `adlOrders` 后 `adlAccount` 并复用 `reconcileHistory` 自动合并未轮询同侧或硬停双侧。滞留终态挂单（含 `TerminalOpenOrdersError`）强制校验完整挂单列表、追踪合约范围及同轮 `adlPositions` + `verifyStalePositions`，任何截断、外部挂单、外部非零仓、已平腿重开/时间回退或换号均 0 重试硬停 `conflict`。
- **兼容既有能力与硬红线**：保留 `v0.361.0` 全部空闲授权重启复核逻辑（并对 `verifyIdleAdl` 统一 `+1000ms` 时钟偏斜边界）；双侧 ADL、同号异量、非零仓缺行、超 1s 时钟偏斜、外部挂单、401/403、致命拒单、`ContractError`/`AccountDataError` 非瞬态错误及各硬窗口/硬预算耗尽仍 0 容忍 fail-closed 停批撤权转 `review`。

## 五轮独立只读审查与闭环记录

### 第一轮首审（`b1a813b0..a7134a80`，审查代理 `eedac94d`）

检出 2 项 P0、4 项 P1、5 项 P2、1 项 P3，全部在 `a7134a80..76ce782b` 修复并补齐失败路径测试。

| 级别 | 问题与位置 | 修复与失败路径验证 |
| --- | --- | --- |
| P0 | `TerminalOpenOrdersError` 绕过 `completeOpenOrderList` 与同轮持仓核验（`client.ts` / `adl.ts`） | 仅 `adlAccount({ allowStaleOpen: true })` 透传 `allowTerminalRisk`，将同轮 `positions` 绑到 `error.riskSnapshot` 并校验完整挂单与 `adlPositions`；`readAdlAccount` 两条路径均过 `verifyStalePositions`；真实 `createClient` 覆盖截断、非追踪外单、外部仓与换号 0 重试硬停 |
| P0 | `inspectWsPush` 未校验 `cleanMakerReport`、时间窗、成交倒退/均价冲突与缓冲溢出（`rebalance.ts` / `adl-stream.ts` / `evidence.ts`） | 补齐 `evidence.ts` 对 `rebalance` 槽位的 `orderRegressed`/`avgConflict` 跟踪、`ledger.ts` 4 个可选字段持久化、`adl-stream.ts` 溢出标记及 `inspectWsPush` 完整校验；覆盖 5 类对抗帧全部回退 REST 核实 |
| P1 | Path B/A 抢先于 `poll()`/WS 读到未轮询同侧 ADL 时误杀撤权（`adl.ts`） | `protectAdl` 接入 `onHistory: observe`，Path B/A 共用 `reconcileHistory` 自动合并同侧、硬停双侧；移除 `path-b-unpolled-merge` 人工 `poll()` 并新增 `path-b-unpolled-double-side` |
| P1 | `adlOrders` 在半开区间 `[from, to)` 下 `[mid+1, wTo]` 可能漏单且突发连环 ADL 拆分失败（`client.ts`） | 改为数据引导中位 `pivot` + `[wFrom, pivot]`/`[pivot, wTo]` 重叠拆窗（有界 6 次并防退化）；覆盖精确中点订单与 24h 末段 60s 内 150 笔突发 ADL |
| P1 | `verifyIdleAdl` 未与 `+1000ms` 时钟偏移对齐（`adl.ts`） | 统一对齐 `p.updated` 与历史查询上界 `+ ADL_CLOCK_SKEW_MS` 且保持 `DAY` 窗宽、`idle.checkedAt = checked`、`arm.since = verified`；覆盖 `+500ms` 短重启恢复与停机末段 `+400ms` 新 ADL 拦截 |
| P1 | `readAdlQuotes` 将 `ContractError`/401/`AccountDataError`/编程 `TypeError` 误当瞬时重试（`adl.ts`） | 改为严格网络错误白名单 `isTransientNetworkError`，4 类非瞬态错误 0 重试硬停、`TypeError('fetch failed')` 正常重试恢复 |
| P2 | `service.ts` L049 自调度未扣请求耗时；3 档满成直接掉 1 档未逐级回落；断线唤醒未区分 `gotPush` 且空 `text` 漏匹配；`mustCommitMergeOrPost` 多跑一轮双读；`readAdlPair` 未复用 15s 规则缓存且缓存失败、非 fatal 拒单缺 `startTimedOut`、`scope` 变更未清 `settledOrders` | 全部在 `76ce782b` 修复：`service.ts` 扣耗时 + `wakePending`；`currentTier`/`floorTier` 断言 `[1, 2, 2, 3, 2, 1]`；`adl-stream.ts` 区分断线与空 `text`；`adl.ts` 复用本轮已核双读与实时读 `postCheckRequired`；`market.ts` 复用规则缓存且 `cacheFailure=false` |
| P3 | `rebalance.ts` 报错文案仍写“市价只减” | 同步改为“只减委托”，通过 `refusalHint` 契约检查 |

### 第二至五轮增量复核与结构重对齐

- **第二轮（`a7134a80..76ce782b`，审查代理 `cc044fa2`）**：确认首轮 11/12 项与全部共享契约无回归，提出 1 项 P1（`inspectWsPush` 退回 `'lookup'` 且 `take()` 清空 `bufferedOverflow` 后，若首查 REST 返回 `OPEN` 则次轮干净 WS `FILLED` 帧可绕过 REST 直结）和 1 项 P2（`verifyStalePositions` 在 `prior.closed` 分支遗漏 `live.updated` 校验）。在 `76ce782b..36418879` 新增持久化 `RebalancePending.wsUnsafe`、粘性 `bufferedOverflow`/`overflowNotified` 与 `closed-time` 用例并修复。
- **第三轮（`76ce782b..36418879`，审查代理 `22d3b580`）**：确认 R2 P2 已关闭、跨查单轮与跨 `tick` 持久化锁定有效，但指出 `adl-stream.ts` 断线调用 `close()` 会立刻执行 `unsafeTexts.clear()` 抹除跨断线不安全记忆（P1），且 `book.update` 写盘瞬时失败时缺少同进程跨 `tick` 兜底（P2）。按 `docs/code-review.md` 第 6 节停止在多轮 WS 分支上继续打补丁，在 `36418879..04d7fbbf` 重新对齐并简化结构：彻底删除 REST 梯形循环内 14 行 WS 唤醒与直结分支，将 WS 快结收窄为单一查单前快速通道、进入 REST 循环前无条件执行 `markWsUnsafe()`（同步调用 `adlOrderPush.markUnsafe(text)` 并持久化 `pending.wsUnsafe = true`），并分离 `disconnectSession()`（断线保留 `unsafeTexts` 与 `lastLostAt`）与 `close()`（切作用域/停服清空）。
- **第四轮（`36418879..04d7fbbf`，审查代理 `9b18b0a3`）**：确认 R3 P2 已关闭、简化后的 `rebalance.ts` 无漏洞，但指出两项精准 P1：（1）`adl-stream.ts` 缺少 `connectedAt` 门禁，断线退避期或首次建连前发单在 ACK 前完成重连推 `FILLED` 帧时 `lastLostAt < sentAt` 仍可绕过 REST；（2）`test/crossex-ws.test.ts` 第 3c 节因模拟 `POST orders` 同步返回导致断线重连断言被 `rebalance.ts` 入口锁定掩盖。在 `04d7fbbf..0f2cddac` 为 `adl-stream.ts` 增加 5 行 `connectedAt` 门禁，并将 `POST orders` 测试钩子升级为异步延迟 ACK，使首 `tick` 首次进入 `inspectWsPush()` 时真实命中跨断线与退避期门禁。
- **第五轮（`04d7fbbf..0f2cddac`，审查代理 `feab2b41`）**：逐项反事实核验上述两项 P1 均已 **`CLOSED`**，确认无新增 P0/P1/P2，给出 **`PASS`**（仅保留 1 条非阻塞 P3 观察：真实时钟下 `backoff-send-then-reconnect` 在极端高负载节点若双读抖动 >90ms 仅会显式断言失败而非空过放行）。

## Windows 原生验证

- **功能基线 `a7134a80`**：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规，`as unknown as 15/15`，`any 1/1`）、`pnpm build:web`（545ms）、`test/crossex-{client,refusal-contract,r3-hardening}.test.ts`、`web/test/crossex-{form,write}.test.mjs`、`test/crossex-execution.test.ts`（131/131）、`test/crossex-ws.test.ts`（867/867）、`web/browser/crossex.test.mjs --test-name-pattern="CrossEx ADL"`（3/3，覆盖 1280 与 390 宽度）、`git diff --check` 全部通过。
- **首轮修复 `76ce782b`**：`pnpm check`（5/5）、`pnpm lint:ts`（生产文件 1282、测试文件 564，0 违规，`as unknown as 15/15`，`any 1/1`）、`test/crossex-{client,refusal-contract,r3-hardening}.test.ts`（全部通过）、`test/crossex-execution.test.ts`（全量 132/132 通过）、`test/crossex-ws.test.ts`（全量 867/867 通过）、`git diff --cached --check` 全部通过；前端 `web/` 未改动，复用 `a7134a80` 的构建、单测与 Playwright 验收结果。
- **增量修复与重对齐 `36418879` / `04d7fbbf` / `0f2cddac`**：每次均运行 `pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`git diff --cached --check` 及受影响的 `node --test --test-name-pattern="ADL|调仓" test/crossex-ws.test.ts`（全部通过）；其中 `36418879` 与 `04d7fbbf` 另运行 `node --test --test-name-pattern="ADL|调仓" test/crossex-execution.test.ts`（33/33 通过），其余未受影响测试复用 `76ce782b` 与 `a7134a80` 的已通过结果。
- **未运行项**：本机未运行全量 `pnpm test`、Linux 专项测试、真实交易所实盘下单/滑点/过滤接口联调、飞书真实通知或服务器部署；未使用 WSL。全量回归、Linux 行为及签名制品校验由主线 CI（`ci.yml`）与发布工作流（`release.yml`）验收。

## 回滚

回滚版本为已核实八项签名附件齐全的正式版 `v0.361.0`（`b1a813b0`）。新增账本与状态字段全部可选、无 SQLite 表结构变更；但因 `v0.361.0` 的 `validIntent` 仅接受 `MARKET` 类型的 `cx-reb-adl-*` 保护单，回滚前须先停用 ADL 自动只减、在当前版本核清全部在途保护单并核对双腿实仓后，再保留配置与账本回退。

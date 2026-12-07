# Apyx 实时理论 CR 的 STRC 基准价时间对齐代码审查记录

- **日期**：2026-12-07
- **基线 / 回滚版本**：基线 `v0.203.0`（`8089cbc5`）/ 回滚版本 **`v0.203.0`**（`sudo bash install.sh --version v0.203.0`；不改数据库、配置、钱包文件、合约和部署脚本，直接回退即可）
- **风险等级**：**R3** — 实时理论 CR 进入 CoW 买单、退出卖单与循环贷的保守定价锚 `min(cappedCr, liveEstimatedCr)`，同时进入飞书「低于 / 高于实时 CR」告警。
- **审查方式**：三轮独立只读审查，每轮新开审查代理，只给差异、已关闭问题清单和待核重点。第 1 轮 `P0=0, P1=0, P2=6, P3=4`；第 2 轮发现首轮修法带入的 `P1=1` 和新的 `P2=1`；第 3 轮确认两条都已关闭，`P0=0, P1=0, P2=0, P3=5`，满足 R3 合并门槛。
- **变更范围（相对 `8089cbc5`）**：
  - 修改：`src/apyx/model.ts`、`strc.ts`、`feed.ts`、`exec-types.ts`、`exec-engine.ts`、`flash-loop-engine.ts`、`alerts.ts`、`web/src/ApyxPage.tsx`、`scripts/dev-apyx.ts`、`test/apyx.test.ts`、`test/apyx-alerts.test.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx-cow-eip712.test.ts`、`test/apyx-exec.test.ts`、`test/apyx-flash-loop-engine.test.ts`、`test/apyx-page.test.ts`、`docs/apyx.md`、`LESSONS.md`、`AGENTS.md`
  - 新增：`docs/reviews/2026-12-07-apyx-live-cr-time-base.md`

## 一、问题与修法

实时理论 CR 为 `cappedCr × (1 + 0.8 × (STRC 永续现价 / 基准价 − 1))`，封顶 `1.0`。旧实现的基准价取 Chainlink `STRC / USD` 最新值，它只在美股常规时段更新，官方 `Capped CR` 在盘前和夜盘也更新，两者相除会把 CR 已反映的 STRC 涨跌再算一遍。2026-12-07 08:22 UTC 实况：CR 在 06:50 更新为 `0.927728`，Chainlink STRC 停在上周五的 `87.10`，永续 `91.66`，旧公式显示 `0.968`，正确值约 `0.925` 到 `0.929`。

修法是把基准价改为 CR 轮次更新时刻所在分钟的 STRC 永续 1 分钟 K 线价，详见 [docs/apyx.md](../apyx.md) §6.6。

## 二、已核实内容

1. **公式与调用点**：`computeConservativeAnchor` 入参改名 `strcRefUsd`，`exec-engine.ts` 6 处与 `flash-loop-engine.ts` 1 处都经 `anchorStrcRef` 取基准，第二个参数与该处现价的真实来源一致。休市且缺基准时按原规则拒挂。
2. **历史价读取**：Binance `markPriceKlines` 与 Hyperliquid `candleSnapshot` 的参数已对照官方文档；分钟对齐、前半分钟取开盘价后半分钟取收盘价、错位 K 线拒收、`NaN` / `0` / 负数过滤、外部中止向上抛出。
3. **采集缓存与并发**：`pollOnce` 单飞；新轮次的基准先于 `lastOnchain` 切换写入；缓存键为 `轮次号:更新时间`，旧基准不会用到新轮次；最多 4 条，淘汰只删旧轮次；Hyperliquid 基准按 60 秒冷却尝试换成 Binance；中止时不设冷却。
4. **健康时间戳（L049）与超时（L206）**：`rpcHealth.at`、`strcHealth.at` 取两路采集完成的时刻，不被基准读取放宽；基准读取 5 秒总时限用 `anySignal`，定时器 `unref`，无监听泄漏。
5. **循环贷轮次判定**：钱包与采集快照两侧的时间戳都是同一喂价 `latestRoundData` 的 `updatedAt × 1000`；任一侧缺失、钱包轮次更新或更旧时都按缺基准处理。
6. **页面与告警**：只有 `estimatedLiveCr` 非空时评估告警，文案与字段一致，页面空值分支完整。
7. **变更卫生**：测试夹具只新增 `strcRef*` 字段并改名，地址和字符串无改写；`docs/apyx.md` §6.6、`LESSONS.md` L217、`AGENTS.md` 路由表与代码一致。
8. **对照的 `LESSONS.md` 条目**：L049、L091、L100、L206、L208，新增 L217。

## 三、审查发现与处置

| 轮次 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- |
| 第 1 轮 | P2 | `src/apyx/exec-engine.ts`、`exec-types.ts` | 引擎现价是 Binance 连接器盘口，基准可能是 Hyperliquid K 线，两所价差按 β 进锚 → 新增 `anchorStrcRef`，这种组合按缺基准处理，补单元用例（第 2 轮核实关闭） |
| 第 1 轮 | P2 | `src/apyx/flash-loop-engine.ts` | 循环贷用钱包自读 CR 配快照基准，轮次可能不同 → 增加同轮判定（首版修法有误，见第 2 轮 P1） |
| 第 1 轮 | P2 | `src/apyx/feed.ts`、`docs/apyx.md` | 缺基准无日志，非休市缺基准时锚退回 `cappedCr` 未写明 → 同一轮次写一次日志，§6.6 写明行为。未加单独告警与健康状态，登记为已知局限 |
| 第 1 轮 | P2 | `src/apyx/feed.ts` | 基准读取在打健康时间戳之前等待，最坏放宽约 16 秒 → 时间戳提前，加 5 秒总时限，补用例（第 2 轮核实关闭） |
| 第 1 轮 | P2 | 测试 | 缺场所顺序、中止传播、缺基准等用例 → 已补。CoW 引擎级「基准为空」端到端用例未补，调用点是机械替换且原语有单元用例，登记为已知缺口 |
| 第 1 轮 | P2 | `LESSONS.md` | L217 链接的本记录不存在 → 本文件 |
| 第 1 轮 | P3 | `src/apyx/strc.ts`、`docs/apyx.md` | K 线口径注释（Binance 标记价、Hyperliquid 成交价）、§6.6 对旧口径偏差的描述、缺空行 → 已改。K 线接口的限流冷却细节不处理：外层已限制为每轮每 60 秒最多一次 |
| 第 2 轮 | **P1** | `src/apyx/flash-loop-engine.ts` | 同轮判定比较 CR 数值，钱包截断、快照四舍五入，同一轮次约 37% 的原始值被判为不同轮次，循环贷整轮缺基准 → 改为比较喂价更新时间，钱包未读到 CR 时视为同轮；补原始值 `92772850` 的用例（第 3 轮核实关闭，退回数值比较时用例失败） |
| 第 2 轮 | P2 | `src/apyx/feed.ts` | 基准按轮缓存后不再读取，偶发回落到 Hyperliquid 会让实盘引擎整轮缺基准 → 固定先读 Binance，缓存为 Hyperliquid 时按 60 秒冷却继续尝试并覆盖，补用例（第 3 轮核实关闭） |
| 第 2 轮 | P3 | `src/apyx/flash-loop-engine.ts`、`docs/apyx.md` | 循环贷观察模式或未配置对冲账户时仍丢弃 Hyperliquid 基准（偏保守）；页面与告警的现价场所和基准场所可能不同；未收盘分钟的取价偏差 → 写入 §6.6「已知局限」 |
| 第 3 轮 | P3 | `test/apyx-flash-loop-engine.test.ts` | 夹具默认的 CR 更新时间与假链不一致，绑定钱包后的已有用例都走「不同轮次」分支；实盘模式下「同轮 + Binance 盘口 + 现价偏离」未覆盖。不掩盖已有断言，登记为已知缺口 |
| 第 3 轮 | P3 | `src/apyx/strc.ts`、`docs/apyx.md` | `fetchPriceAt` 注释过时、文档「每 60 秒重试」与实际节奏不完全一致 → 已改 |
| 第 3 轮 | P3 | `src/apyx/feed.ts` | 节点在新旧轮次间来回返回时可能重复写日志；Binance 冷却期间每分钟多一次不写缓存的 Hyperliquid 请求 → 影响很小，不处理 |

## 四、验证证据

- **已运行（全部修改完成后在最终工作区）**：
  - `pnpm check`：退出码 `0`
  - `pnpm build:web`：退出码 `0`
  - `node --test test/apyx.test.ts test/apyx-alerts.test.ts test/apyx-cow-eip712.test.ts test/apyx-auto-resume.test.ts test/apyx-page.test.ts test/apyx-exec.test.ts test/apyx-flash-loop-engine.test.ts test/apyx-abi.test.ts`：**161/161 通过**
  - `git diff --check`：退出码 `0`
  - 真实 Hyperliquid `candleSnapshot`：读到 2026-12-07 06:50 UTC 的 K 线 `92.099`，按新口径实时 CR 约 `0.9249`
  - 替身后端浏览器 1280 / 390 宽度：文案与数值正确，无溢出（在第 1 轮审查前验证，之后页面代码未再改动）
- **未运行**：
  - 真实 Binance `markPriceKlines`（本机访问不了 Binance，只用替身应答测过）
  - 实盘上观察定价锚变化；真实 CoW 发单与真实 Binance 账户
  - Windows 全量 `pnpm test`（以 CI 为准）
- **待确认**：CR 轮次的 `updatedAt` 与协议内部取 STRC 价的时刻之间的差值

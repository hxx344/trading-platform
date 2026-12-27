# 统一行情录制、历史回放引擎与多策略离线模拟（`replay-sim`）

## 部分成交与期末边界（R2，#254、#255）

仅调整离线引擎、报告类型、CSV、回放页明细和测试。按各腿到期时间结算。同一时点独立撮合，先失败时取消尚未到期的另一腿。已成交后对侧被拒或流末取消时，将残仓保留到末帧按最近有效盘口估值平仓，跳过倒挂报价，不重开或重复平掉已成交腿。单腿开仓只统计该腿名义额，未成交腿数量为零、价格和退出价差留空。权益从成交时计费，部分平仓的实际价格锁定。最后已处理帧（含提前中止）之后的订单全部取消。已有报告保持原样，重新运行可按新口径计算。回退 v0.358.0 无需迁移，不影响实盘或录制。

> 状态：**R2 中风险**（纯离线确定性回放与独立 SQLite 存储，零外网请求、严禁接触实盘交易执行接口）  
> 回滚基线：`v0.311.0`（回滚命令 `sudo bash install.sh --version v0.311.0`；回滚后 `replay-sim.sqlite` 与 `recordings/` 保留在数据目录，旧版本忽略它们，无需迁移配置或主库）

---

## 1. 范围与边界

本模块补齐平台此前缺失的统一离线行情录制格式、确定性事件驱动回放引擎与多策略离线模拟能力，重点覆盖两大尚无统一回放框架的策略族：

1. **双腿价差策略（`dual-leg`）**：覆盖原油（`BZUSDT`/`CLUSDT`）、海力士、金油口径，支持绝对价差与基点（bps）口径、双向均值回归 / 单向做多或做空价差、单笔与最大持仓名义额、最小持仓时间、冷却期、止损线与 A 腿 Maker 费率选项。
2. **跨所合约价差策略（`native-spread`）**：覆盖同标的两所永续合约套利口径，支持开/平仓毛价差阈值（bps）、对冲腿独立延迟（`hedgeDelayMs`）、持续触发窗口（`sustainedMs`）、共同步长对齐与 L227 多批余单保护、回归平仓与止损。

**隔离与非目标**：
- 100% 离线确定性：不导入 `src/live/`、不触发外部网络或实盘下单，模拟时钟完全由录制事件时间戳驱动。
- 不修改主库 `executor-live.sqlite` 结构，不修改 `config.json` / `secrets.json` 格式。
- 页面路由 `#/replay` 归属侧栏「研究室」工作区，采用独立懒加载分块（`ReplayPage.tsx` + `replay-model.ts` + `replay.css`），不增加首屏 `index.js`/`index.css` 体积。

---

## 2. 统一录制格式 `tp-rec-v1` 与录制器

### 2.1 格式定义（`src/replay/format.ts`）

采用行分隔 JSON（NDJSON / `.jsonl`，可选 gzip 压缩 `.jsonl.gz`）：
- **首行 `meta` 头**：声明 `format: "tp-rec-v1"`、`datasetId`、`title`、`createdAt` 与 `instruments[]`（含 `venue`、`symbol`、`priceStep`、`qtyStep`、`minQty`、`minNotional`、`contractMultiplier`、`quoteCurrency`）。
- **四类业务事件 + 断点事件**：
  - `quote`：一档盘口（`bid`、`ask`、可选 `bidQty`/`askQty`）；
  - `depth`：L2 盘口深度（`bids[]`/`asks[]`）；
  - `funding`：资金费率（`rate`、`intervalHours`、可选 `nextFundingTs`）；
  - `mark`：标记价与指数价（`markPrice`、可选 `indexPrice`）；
  - `gap`：重启或断流断点标记（`reason`），在回放中主动清空受影响腿的陈旧盘口缓存。
- **L214 续写语义**：每条事件严格区分 `sourceTs`（交易所来源时间）、`recvTs`（本机接收时间）与单腿递增 `seq`。解析与录制均按 `(venue, symbol)` 维护高水位，拒绝回退 `sourceTs` 与重复 `seq`；损坏行容错跳过并计入 `malformedLines`。
- **旧录制无损适配**：内置解析器可直接无损读取平台既有 DEX 样本 JSONL（`tools/varlighter/pull.ts` 落盘的 `src/varlighter/model.ts` `Sample` 扁平字段 `aBid0`/`aAsk0` 回退 `aBid1k`/`aAsk1k`，映射 `aAt`/`bAt`/`receivedAt`/`aMark`/`bMark`/`aIndex`/`bIndex`/`aFunding`/`bFunding`）与逐笔一档 JSONL（`[t, bid, ask, bidQty?, askQty?, src?]` 数组行，其中 `[t, null, null, ...]` 映射为 `gap(book_unavailable)` 事件）。

### 2.2 有界录制器（`src/replay/recorder.ts`）

- 目标目录严格限定于 `<dataDir>/recordings/`，每次刷盘复核目录与目标文件的 `lstat`/`realpath`（L201/L207），拒绝符号链接与路径穿越。
- 单文件大小上限（默认 16 MiB）与目录总配额上限（默认 128 MiB）；`.jsonl.gz` 未压缩原文预算统一按 `Math.min(MAX_DECOMPRESSED_BYTES, maxFileBytes * 8)`（默认 32 MiB）封顶，保证写入预检、重启续录解压与 `#/replay` 数据集加载三处上限完全一致；超限按配额丢弃并计数，绝不写满磁盘或产出无法回放的超大压缩包。
- 重启续写先读取旧文件每腿末行高水位并在首条续录前插入 `gap` 标记（L214）；`restart_resume` 的 `gap.sourceTs` 按对应数据流（`book` / `mark` / `funding`）水位钳制且绝不超过恢复首帧 `sourceTs`（不取跨流更高 `lastSourceTs`），解析与回放引擎对同腿同 `recvTs` 涉及 `gap` 的事件严格按录制 `seq` 保持因果序，单腿 `recvTs` 跨时钟回拨保持单调不减，且仅在配额预检通过并确认入队后才清除待补 `gap` 状态。
- 刷盘采用同目录 `flag: 'wx'` 临时文件 + 原子 `renameSync`；任何 I/O 错误仅记录降级原因并递增丢弃计数，**绝不向调用方主循环抛错**。

---

## 3. 确定性回放引擎、滑点延迟与防阻塞护栏

### 3.1 延迟、滑点与风控模型（`src/replay/engine.ts`）

- **无未来函数的离散延迟撮合**：策略在模拟时刻 `t` 发出意向后，A/B 腿分别排队至 `t + delayMs`（`native-spread` 对冲腿另加 `hedgeDelayMs`）。模拟时钟前进时，严格只结算 `dueAt < nextEvent.recvTs` 的在途挂单；落在延迟窗口 `(t, dueAt]` 内的新行情会先更新盘口再撮合，真实反映逆向选择与对冲滞后。
- **L100 / L208 / L227 校验**：
  - 买卖倒挂拒单（`crossed_book`）；
  - 单腿新鲜度按 `nowTs - Math.min(sourceTs, recvTs) <= maxQuoteAgeMs` 判定（`stale_quote`）；
  - 双腿同窗偏移按 `max(|recvA - recvB|, |sourceA - sourceB|) <= maxWindowSkewMs` 判定（`window_skew`）；
  - 使用 `src/decimal.ts` 定点 bigint 计算双腿共同步长（LCM）、`floorToStep`、最小数量（`min_qty`）、最小名义额（`min_notional`）以及多批分单的余单保留（`batch_remainder`，L227）。
- **深度吃单、合约乘数与费用**：若存在不早于当前一档报价的 L2 `depth` 盘口（`depth.recvTs >= quote.recvTs && depth.sourceTs >= quote.sourceTs`），先校验 `bids` 严格降序、`asks` 严格升序且顶档不倒挂（`bids[0].price < asks[0].price`，违背时按 `crossed_book` 拒单），通过后再按十进制逐档吃单计算 VWAP（深度不足整笔数量立即拒单 `insufficient_depth`）并叠加 `slippageBps` 附加滑点；无更新 L2 时回退至一档加滑点并校验一档挂单量。数量对齐、名义额、手续费、滑点、未实现及已实现盈亏均统一计入 `contractMultiplier`。期末结清（`end-of-stream`）在流末遇 `gap` 时按最后有效报价估值并保持当前策略价差口径（`bps` 或绝对价差）；全部统计指标基于全量闭环成交累积（不受明细表 `2,000` 条上限截断），无亏损成交时 `profitFactor` 返回 `null`。

### 3.2 防主进程阻塞与 DoS 护栏

- 单次回放硬上限：默认最多处理 `100,000` 条事件、墙钟耗时上限 `10,000 ms`、堆内存增量上限 `128 MiB`。
- 每处理 `500` 条事件经 `setImmediate` 让出事件循环并检查 `AbortSignal` 与资源预算；超限优雅中止，返回 `status: 'aborted_limit'` 及已完成的统计报告，避免阻塞线上实盘任务与 HTTP 心跳。
- `POST /api/replay/run` 实行并发上限（默认最多同时 `2` 路，超出返回 `429 replay_busy`）与 32 KiB 请求体限制。

---

## 4. 存储、HTTP 接口、内置场景与 CLI

### 4.1 独立存储（`src/replay/store.ts`）

- 数据目录下独立 SQLite 文件 `replay-sim.sqlite`（`WAL` 模式、`journal_size_limit = 4194304`、`user_version = 1`），最多保留最近 `200` 条历史报告并自动裁剪。
- 若库文件损坏或不可写，自动降级为有界内存缓存（最多 50 条）并在接口返回 `storeError`，不影响主交易服务。

### 4.2 会话专属 HTTP 接口（`src/replay/http.ts`）

全部路由**不在 `READ_TOKEN_ROUTES` 白名单内**，并在处理器内二次校验 `request.access === 'session'`（只读令牌返回 `403 read_only`）；写接口同时由 `src/http.ts` 强制校验 `x-pa-executor: 1` 与 `application/json`：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/replay/datasets` | 列出内置基准场景与 `<dataDir>/recordings` 合法文件（按 `(mtimeMs, ctimeMs, size)` 缓存摘要，大文件仅做轻量头扫描与总字节预算，未全扫时 `eventCount`/`endTs` 返回 `null`，绝不泄露绝对路径） |
| `POST` | `/api/replay/run` | 运行离线回放并持久化 `ReplayReport`（参数校验 + 并发/耗时/事件硬限） |
| `GET` | `/api/replay/runs?limit=30` | 列出历史回放摘要（`limit` 1–100） |
| `GET` | `/api/replay/runs/:id` | 获取单次完整 `ReplayReport`（含成交、拒单统计与降采样权益曲线） |
| `GET` | `/api/replay/runs/:id/export?format=csv\|json` | 导出成交 CSV 或完整 JSON（CSV 执行公式中和防注入，硬上限 2 MiB） |

### 4.3 内置确定性基准场景（`src/replay/builtins.ts`）

无需先录盘即可在页面或 CLI 立即演练：
- `builtin:oil-bz-cl-reversion`：Binance `BZUSDT`/`CLUSDT` 价差均值回归基准（含 5 档深度、标记价、资金费、3 轮回归与陈旧盘口窗口）。
- `builtin:btc-cross-exchange`：Binance ↔ OKX `BTCUSDT` 跨所价差基准（含 `0.001`/`0.005` 步长对齐、对冲延迟、2.5s 跨窗偏移与止损场景）。

### 4.4 离线终端 CLI（`scripts/replay-sim.mjs`）

```bash
node scripts/replay-sim.mjs --list
node scripts/replay-sim.mjs --dataset builtin:oil-bz-cl-reversion --strategy dual-leg
node scripts/replay-sim.mjs --dataset builtin:btc-cross-exchange --strategy native-spread --params '{"openSpreadBps":16,"latencyMs":80}' --out ./report.json
node scripts/replay-sim.mjs --dataset ./recordings/sample.jsonl.gz --strategy dual-leg --out ./trades.csv
```

---

## 5. 回滚说明

回滚基线为 `v0.326.1`（历史首次引入基线 `v0.311.0`）。执行常规降级流程即可安全回退：
- 不改动 `executor-live.sqlite`、`config.json` 或 `secrets.json`。
- 数据目录下的 `replay-sim.sqlite` 与 `recordings/` 目录保留不动；`replay_runs.sharpe_ratio` 放宽为可空（保留 `user_version=1`），降级至 `v0.326.1` 前若存在 `sharpe_ratio IS NULL` 行，旧版 `numField` 会按 `0` 读出而不阻塞启动。

## 6. 指标年化、多仓延迟平仓与录制水位修复（2026-12-19，R2）

- **用户可见行为**：
  - `sharpeRatio` 改为按实际回放时间跨度折算年化交易频次（样本 `<2` 或收益标准差为 `0` 时返回 `null`，页面与对比表安全渲染 `—`），消除笔数虚增与零样本假 `0`。
  - 多仓且 `latencyMs > 0` 时透出 `pendingCloseIds` 并允许单 tick 返回多条平仓意图，在途平仓仓位不再饿死后续仓位的止损或回归平仓（同时保留 `ctx.positions` 完整名义敞口约束）。
  - 录制器分离内部单调录制 `seq` 与上游外部 `seq`（按流保留 `externalSeq`），跨一次或多次 `restart_resume` 续录不再丢失后续连续帧；录制器与解析器按 `(venue, symbol, streamType)`（`book` / `mark` / `funding`）独立维护 `sourceTs` 与外部序号水位，`mark`/`funding` 不再误杀稍晚到达的 `quote`/`depth`。
- **影响面与改动文件**：`src/replay/{types,engine,strategies,format,recorder,store}.ts`、`web/src/research/{replay-model.ts,ReplayPage.tsx}` 及测试 `test/replay-sim.test.ts`。
- **失败路径与回滚版本**：旧版 `sharpe_ratio REAL NOT NULL` 表在打开 `replay-sim.sqlite` 时事务内原地重建迁移，不触发内存降级；同一流内 `sourceTs` 回退或重复外部序号仍按 L214 拒收。回滚基线 **v0.326.1**。
- **范围外**：不修改 `scripts/replay-sim.mjs` 与其他交易模块。

## 7. 跨流续录因果序、L2 深度单调校验与 `.jsonl.gz` 解压预算统一（2026-12-27，R2）

- **用户可见行为**：
  - 重启续录（`restart_resume`）插入的 `gap.sourceTs` 不再受跨流更高 `mark`/`funding` 时间戳污染，且解析排序与回放引擎在同腿同 `recvTs` 涉及 `gap` 时按录制 `seq` 保因果序，消除新恢复盘口被同毫秒 `gap` 反向清空导致的误报 `missing_quote`。
  - 采用更新 L2 `depth` 前强制校验 `bids` 严格降序、`asks` 严格升序及顶档 `bids[0].price < asks[0].price`，倒挂或乱序深度统一记 `crossed_book` 拒单，防止吃进倒挂档位产生虚假负滑点。
  - `.jsonl.gz` 录制写入预检、重启续录读取与回放加载统一遵守 `MAX_DECOMPRESSED_BYTES`（32 MiB）未压缩原文上限，消除封盘成功但加载抛 `400 invalid_dataset_format` 的断层。
- **影响面与改动文件**：`src/replay/{recorder,format,engine}.ts`、`test/replay-quant-audit-replay-var.test.ts`。
- **失败路径与回滚版本**：零库表/配置结构变更，历史已落盘的跨流 `gap` 录制文件亦由解析器与引擎双层保序兼容；可无损回滚至 **v0.392.1**（并兼容 **v0.391.2**）。
- **范围外**：不触碰前端页面与实盘执行模块。

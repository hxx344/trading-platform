# 代码审查记录：公开行情、DEX 盘口与接针模块 CPU 及跨进程序列化减负

- **日期**：2026-12-09
- **风险等级**：R2（公开行情传输、报价写时复制合并、IPC 无损增量流协商、DEX `LighterStream` 按需深度排序与接针影子批量事务/只读 L205 查询缓存，不改实盘下单状态机、SQLite 表结构、凭据鉴权及 systemd 部署单元）
- **基线与回滚版本**：`v0.242.0`（`e7677e5d`）
- **提交范围**：首审基线 `52504422` + 修复提交 `82ba2385`（变基对齐 `v0.242.0` 后为 `80e2bea0` + `9285a56c`）
- **结论**：第 1 轮独立只读审查（`flash`）`需修复后复核`（P0: 0、P1: 1、P2: 3、P3: 0）→ 全部闭环后第 2 轮独立增量复审（`flash`，仅审 `52504422..82ba2385` 及直接调用方）**`PASS`**（P0: 0、P1: 0、P2: 0、P3: 0）

## 变更范围

- **低延迟无压缩 WebSocket 客户端**：`src/live/low-latency-ws.ts`、`src/varlighter/low-latency-ws.ts`、`test/dex-low-latency-ws.test.ts`
- **永续公开行情解析/写时复制合并与 IPC 无损增量流**：`src/monitor/perpetual-feed.ts`、`src/vendor/perpetual-exchanges.mjs`、`src/vendor/perpetual-additional-exchanges.mjs`、`src/vendor/perpetual-stream.mjs`、`src/vendor/perpetual-stream.d.mts`、`src/market/monitor-data.ts`、`src/service/remote-monitor.ts`、`test/market-monitor.test.ts`、`docs/monitor.md`
- **DEX 公开行情流与 `LighterStream` 按需深度排序**：`src/varlighter/maker-engine.ts`、`src/varlighter/feeds.ts`、`src/varlighter/engine.ts`、`src/varlighter/tick-worker.ts`、`test/varlighter.test.ts`、`docs/dexspread.md`
- **Aster 接针热路径与影子批量事务**：`src/aster-wick/aster-feed.ts`、`src/aster-wick/binance-feed.ts`、`src/aster-wick/quoter.ts`、`src/aster-wick/recorder.ts`、`src/aster-wick/engine.ts`、`src/aster-wick/scanner.ts`、`src/aster-wick/store.ts`、`test/aster-wick-feeds.test.ts`、`docs/aster-wick.md`

## 已核实的不变量

1. **低延迟 WS 协议与头注入边界**：`buildExtraHeaderLines` 在 `tls.connect`/`net.connect` 前执行 RFC token 头名校验，拦截 `\r`/`\n`/`\0`、非字符串值与保留 WS 握手头并在建连前微任务关闭；代理回退（`NODE_USE_ENV_PROXY=1` + `NO_PROXY`）与测试桩回退（`isCustomGlobalWebSocket`）均原样透传 `headers`；`0x2` 二进制单帧与分片帧均生成独立 `Buffer` 副本，与底层 `rxBuf` 无共享内存。
2. **永续写时复制与 `L049` 新鲜度**：`mergePerpetualQuote` 通过 `ensureWritable()` 延迟浅拷贝主体、`[fundingSources]` 与 `equityEvidence`，无变化时零分配且不污染既有引用；同价更新时间戳仍 0ms 刷新 `bidAt`/`askAt`/`bidAskAt`（遵守 `L049`）；`diffIpcPerpetualQuote` / `applyIpcPerpetualQuote` 无损同步 `NaN`、布尔翻转、`unset` 属性删除、`removed`、`reset` 与断线 `bookTimes -> null`。
3. **DEX 按需深度排序与 `L100`/`L208`**：`LighterStream` 在 `wantsDepthPush(id) === false` 时持续维护 `Map` 盘口、`bestBid`/`bestAsk`、`book.lastAt`、`topAt` 并将 `cachedDepth.current` 置为 `false`；调用 `stream.depth(id)` 或动态开启 `l2_band`/做市引擎后立即按最新盘口排序输出，无陈旧盘口残留。DEX 私有流（`LighterPrivateStream`、`EntropyExecStream`）继续保持原生 `WebSocket`。
4. **接针防毒化、L205 fail-closed 与实盘隔离**：`BinanceBookFeed` 仅在 `isFastValidBookFields` 通过后对旧序号重复帧前置去重，且严格将 `lastUpdateId.set` 留在 `decimal()` 与 `bid <= ask` 之后（遵守 `L100`/`L223`）；`readLocalBinanceL205` 按 `DatabaseSync` 实例 `WeakMap` 缓存预编译语句并有界缓存规则解析，缺 `symbol` 或损坏 JSON 仍严格 fail-closed 抛错；批量 `store.tx` 严格限定在 `mode === 'shadow'`。

## 第 1 轮独立审查发现与处置

1. **`[P1]` `src/service/remote-monitor.ts` `perpetual.subscribe` 跨 epoch 重建流时旧流异步 `down()` 未做流身份隔离，且 `capabilities` 后瞬间断连（`expectedEpoch === null`）未拦截或武装监控**
   - **修复**：引入递增流令牌 `streamToken`（`clearInner()` 先自增失效旧令牌再中止旧流；`data()`、`down()` 与 `bootstrapWatch` 均校验 `myToken === streamToken && !life.signal.aborted`），并在 `capabilities` 返回后校验 `expectedEpoch !== null`（若与探测前非空 `epochBefore` 不一致则立即重试探测），同时无条件武装首帧前 `bootstrapWatch` 及处理同步 `downDuringOpen` 边界。
   - **失败路径测试**：在 `test/market-monitor.test.ts` 新增 `createRemoteMonitor.perpetual.subscribe` 专项竞态单测，覆盖 `capabilities` 返回瞬间 `epoch -> null` 自动重探、旧流已达 HTTP 200 未出首帧时跨 epoch 切换触发微任务异步 `down()` 不反杀新建流且不误报上游 `down()`、以及主动退订后静默忽略底层 `down()`。
2. **`[P2]` `test/market-monitor.test.ts` 目录元数据撤销（`delisting -> false`、`delistingAt -> null`）未实际触发目录刷新且缺字段断言与 `unset` 覆盖**
   - **修复**：为测试行情源配置 `discoveryIntervalMs: 40`，显式等待目录重发现后断言 `delisting === false`、`delistingAt === null`、`takerFeeRate === null`、`takerFeeSource === null`，并新增 `multiplier: 1000` 单边报价使 `askAt` / `bidAskAt` / `displayBase` 由已定义转为 `undefined` 经 `unset` 彻底删除远端属性的断言。
3. **`[P2]` `test/aster-wick-feeds.test.ts` 与 `src/aster-wick/quoter.ts` 缺少影子模式批量事务 `store.tx` 写库抛错回滚单测**
   - **修复**：将 `placeShadowBatchSync` 中 `slot.pendingCancel = false` / `slot.cancelChecks = 0` 收敛进 `afterCommit`（确保 `store.tx` 抛错前零内存槽位变更），并在 `test/aster-wick-feeds.test.ts` 新增第 3 笔 `upsertOrder` 注入 `SQLITE_IOERR` / `SQLITE_BUSY` 的挂单与撤单事务回滚单测，验证 SQLite 与内存 6 槽位保持原子一致且故障恢复后正常挂撤。
4. **`[P2]` `docs/dexspread.md:3190` 内部函数名写为 `bestFromMap` 且三份文档引用的审查记录尚未落盘**
   - **修复**：将 `docs/dexspread.md` 第 74 节描述修正为实际函数名 `apply` / `extreme` 增量维护 `bestBid` / `bestAsk`，并落地本审查记录文件。

## 验证记录

- **已运行（Windows 原生）**：
  - `pnpm check`（exit 0）
  - `pnpm build:web`（exit 0）
  - `node --test` 定向与失败路径回归：`test/architecture.test.ts`、`test/dex-low-latency-ws.test.ts`、`test/monitor-perpetual.test.ts`、`test/market-monitor.test.ts`、`test/perpetual/{bitget-funding-schedule,equities,equity-units,execution}.test.mjs`、`test/aster-wick-feeds.test.ts`、`test/aster-wick-thread.test.ts`、`test/aster-wick.test.ts`、`test/varlighter.test.ts`、`test/dex-service.test.ts`、`test/dex-binance-scalp-feed.test.ts`、`test/dex-feed-latency.test.ts`（全部通过）
- **未在本地运行（交由 Linux CI 与线上观察）**：
  - Linux 全量单元测试分片、`deploy/test-install.sh`（8 组）与 `deploy/test-platform-systemd.sh`（按 `platform-plan` 执行），由 GitHub Actions Ubuntu CI 执行验收
  - 生产 4 核服务器升级后 `trading-platform-market`、`trading-platform` 与 `trading-platform-dex` 持续运行 CPU 占比与事件循环 P99 指标观察

# R2 独立审查记录：Aster 接针 Binance 多路无压缩竞速与纯量变快路径

- **日期**：2026-12-09
- **风险等级**：R2（公共层无压缩 `TCP_NODELAY` WebSocket 客户端与有界延迟分位数窗口抽离、`BinanceBookFeed` 多路多 IP / 多入口并行竞速、按订单簿 `u` 单调去重与受限慢副本保活、单副本故障隔离、纯量变快路径与 OHLC 动量桶、接针页多路延迟状态展示）
- **回滚基线**：`v0.239.0`（`555f8a39`，不改 SQLite 表结构、`config.json` 与部署单元，可执行 `sudo bash install.sh --version v0.239.0` 无损回退）
- **审查提交**：
  - 首轮基线：`39cdf6f3`（`feat(aster-wick): Binance 行情源升级多路无压缩直连竞速与纯量变快路径`）
  - 首轮修复：`16333811`（`fix(aster-wick): 收紧去重旧帧新鲜度边界与慢副本受限保活并补齐失败单测`）

## 1. 首轮只读独立审查（区间 `555f8a39..39cdf6f3`）

- **结论**：`需修复后复审`（P0: 0，P1: 1，P2: 1，P3: 2）
- **发现与处置**（全部在 `16333811` 修复）：
  1. **`[P1-1]` `src/aster-wick/binance-feed.ts` `ingestMessage` 在去重前刷新全局流新鲜度与无条件刷新副本看门狗时间戳（违反 L100）**：已修复。将 `lastMessageAt`、`lastMessageMono`、`stableSince` 及领跑副本时间戳更新移至 `u`（及无 `u` 回退 `eventTime`）去重通过之后，确保被去重丢弃的帧绝不延长全局流新鲜度；被去重丢弃帧仅在 `0 <= monoAt - prevTick.monoAt <= 1500ms`、`prevTick.eventTime - eventTime <= 1500ms` 且来源墙钟差在界内时，才将来源副本 `lastBookMono` 更新至 `prevTick.monoAt` 上界，既保护健康慢备份与多分片金丝雀不被 15 秒看门狗误杀，又杜绝拥塞僵尸连接吐出历史缓冲帧伪装鲜活或逃逸看门狗。
  2. **`[P2-1]` `test/aster-wick-feeds.test.ts` 失败路径单测缺口**：已修复。在第 9 组与新增第 11 组单测中补齐：（a）8s 滞后僵尸副本被 15s 看门狗单路踢除（0 outage）与全副本静默超时清盘口触发 1 次 `onOutage`；（b）上游断流 3s 期间僵尸副本吐旧 `u` 绝不延长 `isFresh(1500)` / `getFreshBook`；（c）`emptyCloseStreaks` 首次空断连 500ms、第 2 次连续空断连升级 1000ms 指数退避；（d）`setSymbols` 单路 `send` 抛错隔离退役，以及无 `send()` 的 `CONNECTING` 套接字在 `open` 时自动关闭重连补齐最新 URL。
  3. **`[P3-1]` `pickIp` 跨域名 `wsBases` IP 绑定防错配**：已修复，仅当 `extractHost(base) === this.primaryHost` 时透传预解析 IPv4，并由第 11 组单测覆盖。
  4. **`[P3-2]` `onMessage` 协议错误帧未写入 `fallbackReplicas`**：已修复，非主入口收到协议错误帧时同步标记 `shard.fallbackReplicas.add(replicaIdx)`，并同步更新 `docs/aster-wick.md` 第 17 节说明。

## 2. 二轮独立增量复审（区间 `39cdf6f3..16333811`）

- **结论**：`通过`（P0: 0，P1: 0，P2: 0，P3: 0；首轮 4 项全部闭环，达到 R2 合并门槛）。

## 3. 验证与未实测项

- **已运行（Windows 原生环境，未使用 WSL）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - `node deploy/component-digests.mjs .`（组件摘要边界校验通过，无 `executor -> src/varlighter/*` 泄漏）
  - `node --test --test-reporter=dot test/architecture.test.ts test/dex-low-latency-ws.test.ts test/dex-binance-scalp-feed.test.ts test/dex-feed-latency.test.ts`（全部通过）
  - `node --test --test-reporter=dot test/aster-wick-feeds.test.ts test/aster-wick-recording.test.ts test/aster-wick-orders.test.ts test/aster-wick-setup.test.ts test/aster-wick.test.ts`（全部通过）
  - 本地替身后端（`scripts/dev-aster-wick.ts`）无头 Chrome `1280×900` 与 `390×844` 全四页签验收通过（零 CSP 报错、零横向溢出，多路连接数与排队/到达延迟指标正常渲染）
- **尚未在线上实测**：
  - 生产服务器真实外网出口下 `fstream.binance.com` 多边缘 IPv4 直连竞速、去重率、排队/到达延迟分位数改善幅度及 24h 单连接轮换表现（已登记至 [live-results.md](../live-results.md)）。
  - 完整 Linux CI 与安装套件（由 GitHub Actions 分支与主线 CI 执行）。

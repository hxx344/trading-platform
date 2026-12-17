# Wave 1：原油资金费 Binance HTTP 403 修复与永续行情/内存治理

2026-12-18，R2。最终发布回滚基线：`v0.308.0`（变基对齐最新 `origin/main` `bbd38340`；首次集成基线为 `v0.307.1` / `c0fd899f`，原研发分叉基线为 `v0.306.0` / `4541b008`）。本批无配置格式与 SQLite 表结构变更，回滚仅需还原对应版本代码。

## 范围与方法

- 独立只读审查：由 `verifier-ops` 按 `docs/code-review.md` D1–D7 与 `LESSONS.md`（L049、L093、L206、L208、L214、L223）对研发分支 `swarm-fix-oil-mem-6c737075` 差异区间 `4541b008..fda892cc` 审查并实跑核验。
- 主工作树合入：在 `ec3cf51a` 上无冲突 cherry-pick 至 `dab4c884`（合并区间 `ec3cf51a..dab4c884`），随后在主工作树与 `lint:ts` 门禁一起完成联合复验。
- 改动文件（共 24 个，零触碰 `deploy/`、`web/`、`tools/`、`src/daily-report/`、`src/read-token.ts`、`src/service/feishu*`、`src/service/main.ts`、`src/vendor/`、`package.json`、`.github/`）：
  - 新增：`src/monitor/binance-funding-guard.ts`、`test/oil-funding-guard-and-mem.test.ts`
  - 修改：`src/monitor/{anthropic,exchanges,goldoil,hynix,market-readers,oil,perpetual-feed,perpetual,settlement-collector,settlement-store,shared-reads,store}.ts`、`src/market/{ipc,monitor-data,observer-data,server}.ts`、`src/service/{dependency-history,monitor,remote-monitor,service-log}.ts`、`docs/monitor.md`、`docs/observability.md`

## 已核实项（D1–D7）

- **Binance 资金费 HTTP 403 根因修复**：
  - `createBinanceFundingGuard` 已在 `monitor-data.ts`（分离部署）与 `service/monitor.ts`（单进程）全链路共享（`feed`、`shared-reads`、`market-readers`、`exchanges`、`perpetual-funding-reader`）。
  - 对 `/fapi/v1/fundingRate` 强制 `limit <= 200`，并在请求 `limit > 200` 且首页满页时按 `startTime = lastFundingTime + 1` 无损续页；任一续页失败、非数组或游标未前进均 fail-closed（守 L093）。
  - 403 WAF 冷却（300–900s，防时钟回拨）与全局 429/418 `gate` 隔离，冷却期内原油报价与 K 线不受影响；5 分钟滚动配额设后台上限 `300/5min`、进程总上限 `460/5min`（为原油资金费与 `fundingInfo` 预留 `200/5min`）；`FUNDING_INFO_TTL_MS` 由 15s 提升至 60s；`settlement-collector` 遇 403 立即整主机冷却 300s 并持久化至 `settlement_hosts`。
- **永续盘口清理与事件循环/内存治理**：
  - `perpetual-feed.ts` 辅助 `poll()` 改为「缺失 → 最老过期 → 老化」分级调度并为空盘口设短冷却，消除 `maxPerMinute` 双定时器唤醒；`sweepStale` 与 `refresh` 清理已过 `delistingAt` 的下架合约与在线 10 分钟完全无盘口/标记价/资金费更新的死报价（保留仍有新鲜 mark/funding 的合约兼容资金费套利）；`connection.dispose()` 同步清理 `state.funding` 防旧连接费率复活。
  - `observe()` 大批量脏报价（>256 条）按 256 条经 `setImmediate` 分片发布；目录签名改用浅过滤 + SHA-256（64B 摘要替代大字符串），5 分钟多所发现按 2s 错峰。
  - `server.ts`、`ipc.ts`、`monitor-data.ts`、`observer-data.ts`、`remote-monitor.ts`、`store.ts`、`settlement-store.ts`、`service-log.ts`、`dependency-history.ts` 补齐单次 UTF-8 编码、跨块半帧防钉 64KB 读缓冲、`raceAbort` 显式释放（守 L206）、预编译语句复用（`store.ts` 保持 `as unknown as` 8/8 不反弹）及 `PRAGMA journal_size_limit=4194304`；`settlement-store.ts` 补 `temp_store=FILE`/`cache_size=-2048`，4 组 K 线监控更新与停机及时清旧 `windows`。
- **失败路径测试证据**：`test/oil-funding-guard-and-mem.test.ts` 覆盖 403 冷却隔离、续页失败与游标停滞 fail-closed、后台/前台预算优先级、跨重启持久化冷却、盘口清理与分片发布及 SQLite 完整性，无空断言。

## 发现与处置

- **P0 / P1 / P2**：均 0 项。
- **P3（非阻塞观察，已登记不改代码）**：
  1. `docs/monitor.md:1240`「v0.306.0 起」表述待随正式发版版本号对齐。
  2. `binance-funding-guard` 在无 `startTime` 的 `limit > 200` 场景下仅返回 200 条；经核全仓 3 处 `/fapi/v1/fundingRate` 调用均必传 `startTime` 与 `endTime`。

## 已运行

- **独立审查复验（`swarm-fix-oil-mem-6c737075` / `fda892cc`）**：
  - `pnpm check`：0 报错。
  - 跨仓 `lint:ts`：0 违规（生产 1110 / 测试 499，`as unknown as` 114/114，遗留 `any` 2/2，耗时 3.69s）。
  - 28 组定向 `node --test`：295/295 通过。
- **主工作树合入后联合复验（`ec3cf51a..dab4c884`）**：
  - `pnpm check`：0 报错（退出码 0）。
  - `pnpm run lint:ts`：通过（生产文件 1112 个、测试文件 501 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2671 ms）。
  - `node --test --test-reporter=dot test/oil-funding-guard-and-mem.test.ts test/monitor-oil.test.ts test/monitor-perpetual.test.ts test/market-monitor.test.ts test/settlement-collector.test.ts test/memory-footprint.test.ts test/lint-ts.test.ts`：102/102 通过（退出码 0）。

## 未运行

- Linux 生产实网 RSS / 事件循环 p99 长期观测与 Linux GitHub Actions 完整 CI（本地 Windows PowerShell 5.1 环境）。
- `pnpm build:web`（本批未修改 `web/`）。
- `test/monitor-perpetual-paper.test.ts` Linux-only `0o600` 权限断言（Windows NTFS 限制，且本批未改该模块）。

# 合约价差历史与 Var 筛选启动恢复

2026-12-16，R2。范围限于公开行情读取、历史缓存、排行与图表、Var 样本恢复和过期清理。回滚到 `v0.287.0`，无需迁库或修改配置。回退后旧版会忽略新增缓存字段，原有缺口、同名重上与启动阻塞问题会复现。

## 范围与方式

主指挥指定基线为 `d2e38fc9`。作者自审后，三名独立只读审查者分别审查 `d2e38fc9..398b9a7c` 的合约历史、页面缓存和 Var 启动恢复。另三名独立审查者只复核 `398b9a7c..bc8aa383` 的增量、直接调用点与对应失败路径。最后由两名新审查者分别复核 `bc8aa383..d11ab86d` 的资金费与 Var 增量。审查期间未改动交易执行、鉴权、数据库结构或部署流程。

| 范围 | 文件 |
| --- | --- |
| 采集与历史 | `src/monitor/perpetual-feed.ts`，`src/vendor/perpetual-{funding,price}-history{.ts,-service.mjs}`、`perpetual-scanner-data.ts`、`perpetual-stream.{mjs,d.mts}`、`perpetual-types.ts` |
| 排行与图表 | `web/src/{MonitorPerpetual,PerpetualChart}.tsx`、`use-perpetual-{funding,price}-history.ts`、`perpetual-{contract-data-feed,funding-history-feed,funding-stability,price-candles,price-history-feed,scanner-data-feed,scanner-filters}.ts` |
| Var 筛选 | `src/var-screener/{feed,funding-store}.ts`、`src/service/observer-http.ts` |
| 回归与文档 | `test/perpetual/{funding,price}-history.test.mjs`、`test/var-screener.test.ts`、`web/test/perpetual/{funding-history-feed,funding-stability,price-history-feed,scanner-data-feed}.test.mjs`、`web/browser/monitor-loading.test.mjs`、`docs/{monitor,var-screener}.md` |

## 首审与处理

首审无 P0。第一轮修复为 `bc8aa383`，H2、H3 和 V2 的追加复核见下节。

| 编号 | 发现 | 修复和回归 |
| --- | --- | --- |
| H1 · P1 | 额外结算掩盖漏掉的常规结算 | 按历史锚点找缺口。8 小时周期插入额外一笔仍为部分覆盖，针对缺失时点修复后两笔都计入。 |
| H2 · P1 | 刚切换周期时沿用旧周期 | 已公布的结算周期和时点辅助确认末段。验证 1 小时改 8 小时无需补读、8 小时改 1 小时仅补漏掉的一笔。 |
| H3 · P1 | 分钟取整改变缺口的窗口和日期归属 | 归属保留稳定的秒级偏移。验证 24 小时左界和每日右界，缺口日不参与累计。 |
| H4 · P2 | 首次确认上市日晚于末笔报价时不更新 | 按目录观察时间校验。验证无新报价仍发送补丁，报价时间不变，缺字段时滞后的旧报价不能回退代次。 |
| W1 · P1 | 共享合约的其他组合仍保留旧排行，首次确认时旧应答可回写 | 按腿关联在选和已退出组合，确认代次后换掉旧批次引用。覆盖在选、缺字段重入、首次明确日期前已有旧请求。 |
| W2 · P1 | 报价缺上市日时持续拒收服务端恢复的新价格历史 | 区分当前报价约束和缓存日期。验证旧日期、缺字段、新代次应答及后续完整读取。 |
| W3 · P2 | 缺少同名重上的跨层浏览器场景 | 补充重新加载后用 IndexedDB 恢复、仅多腿换代、拦截新应答检查旧累计与 K 线、空腿日块复用。浏览器执行由集成会话负责。 |
| V1 · P1 | 预热前的持久化状态与预热后统计混用 | `/screen` 等待统计后读取主视图。分别验证完整桶数与恢复中库故障后的降级原因。 |
| V2 · P2 | 恢复期间首次写入同步清除全部过期记录 | 完成恢复后按时间索引分批清理。验证同一桶跨批、推进截止时刻、关闭中止、重启续清与 7 天、8 天边界。 |

## 增量复核

第一轮增量复核确认 H1、H4、W1–W3、V1、V2 的原触发路径均已处理。W3 只做了静态核对。复核进一步发现两项 P1 与一项 P2。

- **H2（P1）** 目录仍保留旧周期时，读取和采集的覆盖顺序不同。统一在 `bindMarket` 合并结算条件，目录提供身份，当前报价提供有效周期和锚点。报价属于已知上一代时忽略其结算条件。测试让两条腿的目录都保留旧周期，并核对补查区间和排行榜状态。
- **H3（P1）** 远端一笔偏差 1 秒会改变当前缺口归属。优先采用缺口左右一致的实际秒数，补充历史最旧记录偏移与滚动左界、每日右界联合回归。
- **V3（P2）** 过期清理后才恢复自动检查点，积压写回留到了下一桶。改为历史恢复结束后、清理开始前恢复检查点，单批清理最多 2,048 行。追加检查覆盖清理后的首次提交。

第二轮增量复核通过。H2、H3 的失败断言能识别错误，调用方读取、调度、分页完成和稳定度计算的结果一致。V3 的用例在首次删除前及删除批次间读取采集连接实际生效的 SQLite 设置。未发现未处理的 P0、P1 或 P2。集成阶段仍需执行浏览器场景和仓库统一检查。

## 定向验证

全部在 Windows 原生 Node 上运行。功能基线共 178 项，增量新增 12 项定向覆盖，合计 190 项通过，不含临时性能测试。增量仅重跑受影响的路径，未改动路径沿用本批次已通过的结果。提交前的 `git diff --cached --check` 通过。以下保留可复现的命令，重复涉及的用例不重复计数。

```powershell
node --test test/perpetual/funding-history.test.mjs test/perpetual/price-history.test.mjs test/perpetual/scanner-data.test.mjs web/test/perpetual/funding-stability.test.mjs
node --test test/monitor-perpetual-funding.test.ts test/monitor-perpetual-price.test.ts
node --test --test-name-pattern "资金费组合在途历史|独立行情进程在应答前|合约详情只向行情服务|Bitget 下一页|永续行情 quotePatches|跨进程 Var 历史资金费" test/market-monitor.test.ts test/market-observers.test.ts
node --test --test-name-pattern "资费稳定性统计|SQLite|600×6|服务端精准过滤|openVarFundingStore" test/var-screener.test.ts test/memory-footprint.test.ts
node --test web/test/perpetual/funding-history-feed.test.mjs web/test/perpetual/price-history-feed.test.mjs web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/scanner-filters.test.mjs web/test/perpetual/scanner-sort.test.mjs web/test/perpetual/market-metrics-feed.test.mjs
node --test web/test/perpetual/price-history-feed.test.mjs web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/scanner-filters.test.mjs web/test/perpetual/scanner-sort.test.mjs
```

首轮复核前，特殊结算用例首次运行触发尾部刷新。替身补齐明确的 8 小时周期与下次结算时刻后，验证实际修复区间，单例以及包含该文件的 43 项均通过。其他增量用例通过。

```powershell
node --test --test-reporter=spec test/perpetual/funding-history.test.mjs test/perpetual/price-history.test.mjs test/perpetual/scanner-data.test.mjs web/test/perpetual/funding-stability.test.mjs web/test/perpetual/funding-history-feed.test.mjs
node --test --test-reporter=spec --test-name-pattern "额外结算" test/perpetual/funding-history.test.mjs
node --test --test-reporter=spec test/perpetual/funding-history.test.mjs test/perpetual/scanner-data.test.mjs test/monitor-perpetual-funding.test.ts test/monitor-perpetual-price.test.ts
node --test --test-reporter=spec --test-name-pattern "资金费组合在途历史|独立行情进程在应答前|合约详情只向行情服务|Bitget 下一页|永续行情 quotePatches|跨进程 Var 历史资金费|目录换了合约身份" test/market-monitor.test.ts test/market-observers.test.ts test/monitor-perpetual.test.ts
node --test web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/price-history-feed.test.mjs
node --test --test-name-pattern "SQLite|服务端精准过滤|/screen" test/var-screener.test.ts
```

H2、H3 新增的三个失败断言均先复现。修复后历史和稳定度 54 项通过，进一步核对跨代报价来源后，后端 39 项、IPC 2 项和页面数据源 4 项通过，未改动的图表沿用已通过的结果。V3 的 SQLite 定向测试 4 项通过。

```powershell
node --test --test-reporter=spec --test-name-pattern "周期切换初期|24 小时边界|每日边界" test/perpetual/funding-history.test.mjs web/test/perpetual/funding-stability.test.mjs
node --test --test-reporter=spec test/perpetual/funding-history.test.mjs test/perpetual/scanner-data.test.mjs test/monitor-perpetual-funding.test.ts web/test/perpetual/funding-stability.test.mjs
node --test --test-reporter=spec test/perpetual/funding-history.test.mjs test/perpetual/scanner-data.test.mjs test/monitor-perpetual-funding.test.ts
node --test --test-reporter=spec --test-name-pattern "合约详情只向行情服务|Bitget 下一页" test/market-monitor.test.ts
node --test --test-reporter=spec --test-name-pattern "refilling with real bounded collectors|one read remains in flight|changed catalog identity|backfill with the same newest" web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/funding-history-feed.test.mjs
node --test --test-name-pattern "SQLite" test/var-screener.test.ts
```

### 启动性能抽测

使用临时模拟 SQLite 库，测试脚本与数据库运行后已清理。功能基线上 500 组各 672 行，冷启动统计调用约 0.02 毫秒即返回等待对象，跨桶写入 500 组约 21.8 毫秒，完整统计约 1.16 秒返回。另用 `node --test .var-prune-benchmark.test.ts` 模拟 500 组各 768 行、停机 6 天后重启，分批清理 287,500 条过期记录。结果为本机抽样，不作为延迟保证。

| 版本 | 首写 | 完整统计 | WAL 峰值 | 清理后下一桶写入 |
| --- | ---: | ---: | ---: | ---: |
| `bc8aa383` | 约 25 毫秒 | 约 1.34 秒 | 约 217 MB | 376.2 毫秒，其中提交约 367 毫秒 |
| V3 修复后 | 27.0 毫秒 | 1.32 秒 | 约 6.24 MB | 14.45 毫秒，其中提交约 1.30 毫秒 |

修复后的最长单批清理约 69 毫秒，观测到的最长定时器间隔约 78 毫秒。SQLite 每批 SQL 和统计计算仍在本线程执行。更大数据量、磁盘负载和其他连接的长期读事务可能影响预热与检查点耗时。

未使用 WSL、真实服务、账户、探针或生产数据。全仓类型检查、页面构建、浏览器、CI 与正式发布由主指挥统一执行。浏览器待验收「合约排行和稳定度图共同排除缺一笔结算的窗口，完整日仍可核对」和「合约同名重上时隐藏旧结算累计和 K 线，只复用未换代腿的 IndexedDB 日块」。

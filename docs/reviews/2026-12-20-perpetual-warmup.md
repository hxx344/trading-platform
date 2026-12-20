# 合约价差后台预热和切回审查

**2026-12-21 逃逸缺陷补记**　P1。加入两腿目录指纹后，旧的 30 对请求可超过实际 HTTP 正文限制。此前模拟响应绕开了正文解析。切回审查也遗漏了不使用全量金额筛选时的表格缓存。补测见 [L235](../../LESSONS.md#l235) 与 [浏览器回归](../../web/browser/monitor-loading.test.mjs)。

2026-12-20，R2。功能及修复范围 `f8708ad1..953a31cf`。回滚至已核实签名、附件齐全的正式版 `v0.340.0`。无需迁移数据库、配置或浏览器偏好。

## 范围

- `src/monitor/perpetual{,-warmup}.ts` 按监控生命周期选出可比跨所合约，复用现有归档。未启用归档时有界登记部分资金费历史。
- `src/vendor/perpetual-market-metrics-service.{mjs,d.mts}` 为后台和页面共用并发、批量接口、退避和调度时钟。`perpetual-spreads.ts` 只收窄 8h 费率换算的输入类型。`perpetual-scanner-data.ts` 将当前目录指纹纳入筛选身份。
- `web/src/monitor/MonitorPage.tsx` 和 `web/src/monitor-perpetual/` 的面板、汇率及筛选数据订阅。同一行情流在有效期内复用，无后台页面常驻或交易动作。
- 合约监控、市场指标、扫描订阅、浏览器测试，及 [监控](../monitor.md) 和 [页面](../frontend.md) 文档。

## 自审与独立复核

自审核对无人访问时的采集、服务停启、主机冷却、前台请求、报价换代与来源时间。页面只在拿到当前行情后才重用筛选结果，完整刷新网页仍需向服务端取数。

独立只读首审覆盖 `f8708ad1..d7a7019b`，发现 2 项 P1 和 1 项 P2，均在 `dd1f26e7` 处理。

- P1。Gate 仅变更面值时，价格历史身份仍然相同。新增独立的 `metricsIdentity` 随报价和 SSE 差异传递。测试以 `withMarketMetadata` 建立两代面值，验证价格身份相同、切回时旧金额已撤下、推送含变更。
- P1。Bybit 重新上市与 Gate 面值变更后，原有批量接口可能还在有效期内。按上市和身份变化时间核对来源时间，不合格的值不进入金额筛选。用正式读取器加替身响应验证旧批次不产生有效金额，后续新批次可用。
- P2。500 个热缓存位置均为其他交易所时，新主机限流记录可能随重启丢失。在原有指标表为各主机冷却单独保留一条汇总记录，按保留键读取。测试覆盖满缓存下 Hyperliquid 触发 429，重启后同主机的 Entropy 到期前不发送请求。

第二名独立审查者复核 `d7a7019b..dd1f26e7`，确认前端换代、连续预热、满缓存下冷却恢复的测试有效。新增的两项边界在 `46c769fb` 处理。

- P1。高负载暂停预热会清空队列，Gate 在下一轮之前改变面值时，旧批量数据可能被重新计算。将公开报价的目录身份和生效时间与任务队列分开保留。测试覆盖中间有空轮的场景，也包括批量响应中本来未入选的合约。
- P2。真实缓存按时间倒序恢复，冷却行占用了一个登记位置。先多读一条并排除专用行，再按容量恢复。测试按原表的倒序读取，核实重启后仍有 500 条登记。

第三名独立审查者复核 `dd1f26e7..46c769fb`，确认上述两项修复，无剩余 P0/P1。另发现 1 项 P2，分批恢复报价期间暂时未出现的已登记合约可能停止刷新。`953a31cf` 保留这些合约的身份边界，仍在读取前检查实时目录。独立增量复审 `46c769fb..953a31cf` 通过，分批恢复 P2 已修复，未发现新问题。

## Windows 原生验证

功能基线 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --cached --check` 均通过。定向测试 239 项通过。浏览器替身 10 项通过，包含六个行情页签首次和再次访问、1280 与 390 两档布局、合约换代、资金费历史缺口和筛选数据复用。

```powershell
node --test --test-concurrency=3 test/monitor-perpetual.test.ts test/monitor-perpetual-metrics.test.ts test/monitor-perpetual-funding.test.ts test/perpetual/market-metrics.test.mjs test/perpetual/metrics-reader.test.mjs test/perpetual/funding-history.test.mjs test/perpetual/scanner-data.test.mjs test/web-css.test.ts web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/scanner-filters.test.mjs web/test/perpetual/scanner-sort.test.mjs web/test/perpetual/opportunity.test.mjs web/test/perpetual/shortlist.test.mjs web/test/perpetual/polling.test.mjs web/test/perpetual/market-metrics-feed.test.mjs web/test/perpetual/funding-history-feed.test.mjs web/test/perpetual/variational-funding.test.mjs
node --test --test-name-pattern='合约|六个行情页签' web/browser/monitor-loading.test.mjs
```

修复前，下列第一条命令的 3 个用例均失败。修复后通过，增量定向测试 219 项和合约浏览器场景 9 项通过。重新执行 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --cached --check` 均通过。复用此前已通过的六个页签切换检查。

```powershell
node --test --test-name-pattern='standby rejects a real|Gate face value change alone|standby host ban' test/perpetual/market-metrics.test.mjs web/test/perpetual/scanner-data-feed.test.mjs
node --test --test-concurrency=3 test/monitor-perpetual.test.ts test/monitor-perpetual-metrics.test.ts test/monitor-perpetual-funding.test.ts test/perpetual/market-metrics.test.mjs test/perpetual/metrics-reader.test.mjs test/perpetual/equity-units.test.mjs test/perpetual/price-history.test.mjs test/perpetual/scanner-data.test.mjs web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/scanner-filters.test.mjs web/test/perpetual/scanner-sort.test.mjs web/test/perpetual/market-metrics-feed.test.mjs web/test/perpetual/shortlist.test.mjs test/market-monitor.test.ts
node --test --test-name-pattern='合约' web/browser/monitor-loading.test.mjs
```

第三轮两项补充测试均在修复前复现，修复后通过。重新运行 `pnpm check`、`pnpm lint:ts`、`git diff --cached --check` 和 139 项相关测试通过。该增量仅调整后台服务和测试，复用上一轮的前端构建与浏览器结果。

```powershell
node --test --test-name-pattern='a cached Gate batch|standby host ban' test/perpetual/market-metrics.test.mjs
node --test --test-concurrency=3 test/monitor-perpetual.test.ts test/monitor-perpetual-metrics.test.ts test/perpetual/market-metrics.test.mjs test/perpetual/metrics-reader.test.mjs test/perpetual/scanner-data.test.mjs web/test/perpetual/scanner-data-feed.test.mjs test/market-monitor.test.ts
```

分批恢复测试先复现后通过。最后一轮重新运行 `pnpm check`、`pnpm lint:ts`、`git diff --cached --check` 和 63 项相关测试。前端未变，继续复用上述构建及浏览器结果。

```powershell
node --test --test-name-pattern='staggered quote recovery' test/perpetual/market-metrics.test.mjs
node --test test/monitor-perpetual-metrics.test.ts test/perpetual/market-metrics.test.mjs test/perpetual/metrics-reader.test.mjs test/perpetual/scanner-data.test.mjs
```

- 服务器替身只启动监控，不调用任何页面接口。等待两所公开指标产生三次上游请求，首次调用筛选即得到两腿的成交额和持仓金额。另测缓存上限、晚到响应、418/429 冷却、取消与资产身份变化。
- 另用 166 币种、11 个模拟场所的 1,817 腿验证容量。各场所用一次响应提供批量数据，在隔离时钟下先执行预热，期间页面登记数为 0。随后每批 30 腿首次读取，1,817 腿均已就绪，常用缓存仍限 500 腿。此项只验证容量，不模拟各交易所单合约接口的实际速度。
- 使用隔离时钟订阅 800 对，离开 29.9 秒再进入，全部就绪，无新请求。再过 100 ms 只有到期的指标重读，未重读历史。空闲达到 5 分钟时原筛选结果失效。换代、拒绝访问和中止后迟到的返回值都不可复用。
- Chrome 替身在同一浏览器会话切回，行情基线再次读取，筛选和汇率均未新增请求。切换流标识后，筛选和汇率各重新请求一次。
- 复用[上次回放](2026-12-20-perpetual-shortlist.md)的 166 币种、11 场所和 18,124 个方向。模拟已就绪的成交额，每批 50 ms，固定行情流标识，按 ROC 降序。从首个筛选请求起 34 批、2.227 秒完成。切到首页、等面板卸载后返回，从切换路由到全量匹配可见为 120 ms，新增筛选请求 0 次。修复后在模拟行情中加入真实格式的指标身份，34 批 2.194 秒，切回 119 ms，新增筛选请求仍为 0 次。首次与返回的计时起点不同，单次观察不代表实盘速度。
- 未连接交易所、真实账户或用户服务器。Linux 全量检查由主线 CI 执行。实际预热时间受启动时目录、上游限速、数据覆盖及主机负载影响。

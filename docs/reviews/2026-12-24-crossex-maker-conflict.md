# KORU 已满成挂单冲突自动核对与续批

2026-12-24，R3。基线 `da93f80e`，功能及修复 `f1899de9`、`aa82381e`、`f583e2e1`、`29a08e84`。回滚目标为有签名和完整附件的 `v0.378.1`。回滚前暂停、按原号核实未决单与两腿持仓，保留专户配置及账本。

## 范围与资金边界

- [执行约定](../crossex.md#koru-已满成挂单冲突自动复核2026-12-24r3)及模块索引。后端限 `src/crossex/` 下 auto-conflict、auto-resume、evidence、execution、ledger、maker-state、service、types。前端限 CrossExProgressPanel、crossex-books 浏览器替身。服务测试为 crossex-auto-conflict 和 crossex-client。
- 仅对有续跑授权、全量已入账的 Gate 普通 Maker 开多和同批 Binance 市价对冲做一次只读核验。核对当前任务的成交账本、原号、终态、同批对冲和两次新鲜专户读数，排空并发私有读取。结清交易内记一次 Gate 终态，已计入的持仓与任务进度不增加。未完成按原间隔续批，达到目标结束。
- 核验期间可暂停。保留 UID 锁、唯一写者、绑定、ADL、急停、有效期、L205 和后续发单检查。失败后留下原号，撤销续跑授权，已转人工的满成配平冲突不进入普通查撤循环。不新增控制接口和数据库迁移。

## 固定提交审查

按 D1–D7 自审，并由隔离上下文的审查者分别只读审查各轮固定差异与直接调用路径，核查交易授权、证据、持仓归属、执行副作用及可恢复性。

1. `da93f80e..f1899de9` 首审发现 3 个 P0。旧版冲突来源不明、同批对冲或分段成交反证可能被覆盖、首次读取前可能同量换仓。另有 1 个 P2，重启提示和实际资格不一致。
2. `f1899de9..aa82381e` 明确本单冲突来源，保存收尾时可用的持仓身份，旧版冲突与不可复核证据不放行。按持仓编号、创建时间和更新时间核对归属，重启依据资格提示。复审确认前述路径已修复，发现 1 个 P0，迟到逐笔只对总量时可能与已知分段矛盾。
3. `aa82381e..f583e2e1` 保存并重放本单累计成交分段，核实首笔成交时刻。两段各 100 股与补到整笔 200 股的矛盾在修复前可复现，修复后保留冲突，正常两次对冲仍能续批。复审确认分段矛盾已闭环，另发现仅有满成回报时，查询时间晚于换仓时间可误续批（P0）。
4. 暂停原方案并独立只读重新规划。`f583e2e1..29a08e84` 在成交首次增加时独立保存时间上限，再结合分段、逐笔和原号查询结果，取最早值。已复现原问题，修复后不接受首次入账后创建的仓位，缺少时间凭证不自动核对。

最后一次独立增量复核确认首次成交时间问题已解决，未发现直接回归。P0、P1 未决项均为零，P2 重启提示已修复。

## 验证

Windows 原生，使用隔离 SQLite 与交易所替身。分轮只重跑受影响部分，次数有重叠，不累加。

- `pnpm check`、`git diff --check` 通过。页面代码稳定后 `pnpm build:web` 通过。Playwright 生产页面替身 `web/browser/crossex-{books,balance}.test.mjs` 共 8 项通过，覆盖 1280 和 390 宽度的核对中、暂停和人工处置入口。
- 初版执行、自动恢复、客户端、RPI、WS 与冲突核对共 559 项通过。首次修复阶段复跑 auto-resume、rpi、execution、ws-fills、ws-evidence、ws-settlement、ws-positions 共 458 项通过。重启准入调整后 auto-conflict 和 auto-resume 共 56 项通过。
- 分段修复后 `node --test --test-concurrency=2 test/crossex-auto-conflict.test.ts test/crossex-client.test.ts test/crossex-ws-fills.test.ts test/crossex-ws-evidence.test.ts` 共 212 项通过。覆盖原单查无、错误终态、对冲不符、列表截断、同量换仓、旧冲突、迟到成交、暂停、急停、授权过期、重启中断、末批完成及失败后不再自动尝试。
- 首次成交时间修复后 `pnpm check` 和 `node --test --test-concurrency=2 test/crossex-auto-conflict.test.ts test/crossex-ws-fills.test.ts test/crossex-ws-evidence.test.ts test/crossex-ws-positions.test.ts` 共 149 项替身测试通过。包含有、无原持仓编号的换仓拦截及未换仓对照。复用未变页面的构建和浏览器结果。
- 未访问真实账户或交易所，未运行实盘入口或部署。未使用 WSL，Linux 全量回归由发布提交的主线 CI 执行。

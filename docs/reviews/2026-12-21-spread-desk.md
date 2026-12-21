# 原生跨所和合约价差双腿工作区审查

2026-12-21，R2。仅修改展示、页内定位及浏览器用例。已核实 v0.347.0 为有完整附件的正式版，本批次不改配置和数据，可回滚至该版。

## 范围

最终区间 `fcb76f9f..79037c82`，涉及 20 个文件。

- 共用组件和样式为 `web/src/SpreadDesk.tsx`、`web/src/spread-desk.css`。
- `web/src/native-spread/` 下的 `NativeSpreadPage.tsx`、`NativeSpreadDetails.tsx`、`native-desk.css`。
- `web/src/monitor-perpetual/` 下的 `MonitorPerpetual.tsx`、`PerpetualQuotePreview.tsx`、`PerpetualScannerTable.tsx`、`PerpetualShortlist.tsx`、`PerpetualStatusNotices.tsx`、`PerpetualToolbar.tsx`、`perpetual-scanner-parts.tsx`、`perpetual.css`、`spread-monitor.css`。
- `web/browser/` 下的 `monitor-loading.test.mjs`、`native-spread-timed.test.mjs`。
- `docs/` 下的 `frontend.md`、`module-index.md`、`monitor.md`、`native-spread.md`。

## 结论

作者自审及隔离上下文的独立只读审查。初审固定为 `976fb397..f142e050`，增量复审固定为 `26b8846a..405bee38`。两次同步主线后，逐提交核对稳定补丁标识，分别与最终的 `c1a8ceaf` 和 `79037c82` 一致。合入主线的读缓存和 CrossEx 独立更新未改变本批差异。

- P0、P1 均为 0。多空顺序、开平仓计价、净资金费方向、成本、时间与结算币提示均保留。定位操作仅移动焦点和滚动位置，不重置委托、不发送交易请求。原有权限、待核处理、确认与恢复流程不变，无新增外部请求或内联样式。
- P2-1 已修复。详情保留旧值时仅检查报价标志和请求错误，断网、暂停及恢复中仍可能显示正常轮询。现按资源状态显示上次读取时间和刷新提示，非就绪时淡化价差，就绪时仍核查各腿及错误。独立增量复审核对 `NativeSpreadDetails.tsx` 和断网恢复用例，确认闭环，无新增问题。

## 验证

- Windows 原生运行 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check`，均通过。
- `node --test web/test/native-spread-form.test.mjs web/test/native-spread-requests.test.mjs web/test/perpetual/*.test.mjs test/web-css.test.ts` 通过 241 项。
- `node --test --test-timeout=100000 --test-concurrency=2 web/browser/native-spread-timed.test.mjs web/browser/native-accounts.test.mjs web/browser/monitor-loading.test.mjs web/browser/monitor.test.mjs` 通过 30 项。覆盖分时开平仓、未配平提醒、手机草稿、缺档、切币清旧价、离线保留、恢复中及新报价、暂停恢复、筛选与交易入口。新增离线用例用挂起的响应区分重连与收到新报价，详情暂停及保留旧值的失败分支另经静态核查。
- 浏览器替身核对 1280、390 和 320 像素布局、页内定位及子页切换，检查发现机会、资金费率排行、价差图表和持仓跟踪，无整页横向溢出。最后同步主线后本批源码与用例一致，复用上述结果，重跑检查、构建与 CrossEx 入口及合约价差定位 3 项通过。
- 未启动真实服务、连接交易所或执行实盘操作，未用 WSL。全量和 Linux 检查由正式发布 CI 负责。

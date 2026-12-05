# 期权模块 Deribit IV 监控（v0.181.0）审查记录

- **日期**：2026-12-05
- **范围**：工作树分支 `translate_user_query` 相对 `origin/main`（`173c3f5`，`v0.180.0`）的全部改动，新增与修改文件见 `docs/options.md`「Deribit IV 监控（v0.181.0）」影响面。
- **等级与审查方式**：**R2（中风险）** — 公开只读行情采集、缓存与时效、独立库 `options-iv.sqlite`、飞书阈值告警、公开只读令牌路由与前端新页签；不触及实盘下单、凭据、`options.sqlite`、主库或安装脚本。执行两轮独立只读子代理审查（第一轮全量审查 + 第二轮修复复核）。
- **回滚版本**：`v0.180.0`（`sudo bash install.sh --version v0.180.0`，无需改动配置或迁移数据库，`options-iv.sqlite` 旧版本不读）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0（全部已修复）**，满足 R2 合并门槛。

### 已核实维度（D1–D7）

- **D1 结果正确性与数据语义**：Black-76（`r=0`）远期 Δ 与 25Δ 偏度（RR25/BF25）计算正确；Deribit 币本位价格按对应到期日 `underlying_price` 折算 USD，单边空盘口及 `mark_price = 0` 保留 `null` 不按 0 计；30D/90D/365D 经验中位分位与 OHLC IV Rank 防除零；`get_volatility_index_data` `continuation` 有界向后分页在停滞或触达 5 页上限时标 `complete = false`（L093）；日线回退 24h/7d 基准排除当日活日线且限制未来方向；365D 样本不完整时同时抑制告警与综合状态误判。
- **D2 状态、缓存与时效**：轮询扣减耗时，`staleMs`（180s）独立于 `pollMs`（60s），小时 DVOL、期权链、RV 按源独立跟踪新鲜度（L049）；`options-iv.sqlite` 启动先恢复各币种 `MAX(at)` 水位（L214）且仅在两核心源均新鲜时落盘；前端 `AlertsDrawer` 草稿绑定基线 `baseRevision`、保存提交 `expectedRevision: baseRevision` 并调用 `alerts.commit(updated)` 作废在途 GET（L089）；响应移除逐请求 `now` 保持 ETag 304 / ReadViewCache 204 命中。
- **D3 失败路径与有界恢复**：超时与中止全部使用 `src/any-signal.mjs` 的 `anySignal`（L206）；单接口失败保留旧缓存并标明错误；旧版 `market` 返回 404 时提前中止本轮并去重提示，不越过进程隔离直连公网；`options-iv.sqlite` 打开失败降级为只读内存模式（保存回 503）；停服 `beginStop -> abort()` 与 `onStopped -> close()` 清理完整；测试消息 60s 限频且失败重置。
- **D4 安全、鉴权与隔离边界**：`/api/options/iv*` 全部位于会话鉴权与 POST CSRF 校验之后；只读令牌 `READ_TOKEN_ROUTES` 仅放行 `GET /api/options/iv`（`public` 范围与 `['currency', 'window']` 精确白名单），告警读写一律 403；MCP `module_state` 按 `options:iv -> public` / 其余 `portfolio` 校验范围；未配置 Bybit `options`（404）或 Bybit 启动失败（503）不影响 `/api/options/iv` 200，停用时不污染 `shell.modules` 默认键。
- **D5–D7 交付、测试与变更卫生**：`deploy/component-digests.mjs` 在 `localReaders` 中隔离 `src/market/deribit-iv-data.ts`；前端零内联样式（CSP 兼容），离线替身 `scripts/dev-options-iv.ts` 在 1280px 与 390px 通过六页签与无 Bybit 独立双模式验收；`docs/options.md`、`docs/frontend.md`、`docs/mcp.md` 已回填。

### 各轮问题与处理

| 轮次 | 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- | --- |
| R1 | P1 | `src/options/iv-monitor.ts` | 单接口持续失败时共用 `receivedAt`/`sourceAt` 掩盖陈旧状态并写入混合快照 | 已修复：按源拆分新鲜度，综合 `stale` 要求双核心源新鲜，告警按源门控，快照仅双源新鲜时按较旧 `sourceAt` 落盘 |
| R1 | P1 | `web/src/OptionsIv.tsx` | 告警草稿未绑定基线 `revision` 致后台轮询绕过乐观锁，未调 `alerts.commit`，409 重载失败空白 | 已修复：引入 `{ baseRevision, baseConfig, draft }`、提交 `baseRevision`、保存成功 `alerts.commit(updated)`、不卸载表单重载并展示 `alerts.error` |
| R1 | P1 | `src/options/iv-math.ts` | `findReferenceClose` 双向取近导致 UTC 12:00–23:59 日线回退选中今日活线将 24h 变化归零 | 已修复：限制 `maxLeadMs` 并在日线回退时传 `maxLeadMs = 0` 且排除 `latestDaily.time`，补 UTC 18:00 单测 |
| R1 | P1 | `src/options/iv-math.ts`、`iv-monitor.ts`、`OptionsIv.tsx` | 365D 样本不完整时状态横幅仍按残缺分位下低波/高波结论 | 已修复：`evaluateRegime` 按 `d365Complete` 门控并注明样本不足，`overview` 透传 `d365Complete` |
| R1 | P2 | `tools/mcp/readonly.ts` | `module_state` 仅声明 `portfolio`，`public` 令牌无法调用 `options:iv` | 已修复：改为 `scope: ['public', 'portfolio']` 并按视图 `requireScope` |
| R1 | P2 | `web/src/App.tsx`、`OptionsPage.tsx` | `/api/shell` 未返回前首帧发 404 `/api/options/state` 并闪现执行台 | 已修复：加载中传 `hasDesk = null`，跳过 Bybit 轮询并等壳层就绪 |
| R1 | P2 | `src/options/iv-monitor.ts` | 响应含逐请求 `now` 致 ETag 304 与 `ReadViewCache` 204 失效 | 已修复：移除 `now`，历史窗口锚定缓存时间 |
| R1 | P2 | `src/options/iv-math.ts` | `latestHourly` 宽容窗口过长；跨式 `markCoin` 未校验 `> 0` | 已修复：改为 `latestHourly.time >= latestDaily.time` 与 `callMark > 0 && putMark > 0` |
| R1 | P2 | `test/options-iv*.test.ts` | 缺少 5 页触顶、SQLite 503、无机器人/失败重放、残缺 365D、单源超期陈旧测试 | 已修复：全部补齐失败路径测试 |
| R1 | P3 | `test/options-iv.test.ts`、`iv-monitor.ts` | 无用 `fake` 变量残留；旧版 `market` 404 重复报 5 条 | 已修复：删残留；404 提前中止本轮并去重 |
| R2 | P2 | `src/options/iv-monitor.ts` | `rvReceivedAt` 已拆出但告警 `rvText` 与快照 `rv` 未校验 `isRvFresh` | 已修复：增加 `isRvFresh` 门控快照与告警正文，移除未用 `rvSourceAt` |
| R2 | P3 | `web/src/OptionsIv.tsx`、`test/options-iv.test.ts` | 载入按钮与 `savingRef` 同步收紧；倒挂单接口陈旧测试补真实倒挂夹具 | 已修复 |

## 已运行与未运行

- **已运行（本机 Windows）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - `node deploy/component-digests.mjs .`（通过，验证后已清理临时指纹文件）
  - 定向单元测试：`test/options-iv-math.test.ts`、`test/options-iv.test.ts`、`test/options-iv-form.test.ts`、`test/options-form.test.ts`、`test/read-view.test.ts`、`test/mcp-readonly.test.ts`、`test/architecture.test.ts`、`test/module-host-capabilities.test.ts`、`test/module-routes.test.ts`、`test/module-switch.test.ts`、`test/trading-module-manifest.test.ts`、`test/trading-module-http.test.ts`、`test/workspace-nav.test.ts`、`test/feishu-alerts.test.ts`（全部通过）
  - 替身后端浏览器验收（`scripts/dev-options-iv.ts` `--with-desk` 六页签与默认无 Bybit 独立模式）：1280×900 与 390×844 通过（零横向溢出、零内联样式、零 CSP/控制台错误）
  - 实网只读核对 Deribit 公开 REST 响应字段结构（`get_volatility_index_data`、`get_historical_volatility`、`get_book_summary_by_currency`、`get_instruments`）
- **未运行（交由 Linux CI 验证）**：
  - `test/options-isolation.test.ts`（Windows 跳过 Linux-only 服务进程用例）、`test/read-token.test.ts`（POSIX `0o600` 权限断言）、`test/web.test.ts`（POSIX 符号链接拒绝断言）、`test/service.test.ts`（目录 `fsync`）及全套 `deploy/test-install.sh`，均由分支与主线 GitHub Actions Linux CI 覆盖。

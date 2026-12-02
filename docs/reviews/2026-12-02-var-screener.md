# Var 标的筛选与多所资金费率（`var-screener`）R2 审查记录

2026-12-02，R2（新增公开只读 Variational Omni 混合行情与 24h 内存滚动统计、双层多所永续资金费率对比、`/api/var-screener` 与 `/api/var-screener/watch` HTTP 接口及 `#/var-screener` 前端页面；不触碰交易下单、划转、账户密钥、SQLite 结构或部署安装脚本）。基于 `origin/main`（`f460557`，`v0.148.0`），目标版本 `v0.149.0`，回滚版本 `v0.148.0`（`sudo bash install.sh --version v0.148.0`；回退前仅当 `config.json` 显式写过 `"varScreener"` 时须先删去该键）。设计边界与口径详见 [var-screener.md](../var-screener.md) 与 [frontend.md](../frontend.md)《Var 标的筛选页》。范围：

- **后端与服务接线**：`src/var-screener/model.ts`、`src/var-screener/history.ts`、`src/var-screener/external-funding.ts`、`src/var-screener/feed.ts`、`src/service/var-screener.ts`、`src/service/config.ts`、`src/service/main.ts`、`src/shell-view.ts`、`src/http.ts`、`src/read-view.ts`、`src/read-token.ts`
- **页面与样式**：`web/src/var-screener.ts`、`web/src/VarScreenerPage.tsx`、`web/src/api.ts`、`web/src/route-parse.ts`、`web/src/workspace-nav.ts`、`web/src/App.tsx`、`web/src/tokens.css`、`web/src/styles.css`
- **预览、测试与文档**：`scripts/dev-var-screener.ts`、`test/var-screener-fake.ts`、`test/var-screener.test.ts`、`test/var-screener-page.test.ts`、`web/test/api.test.mjs`、`AGENTS.md`、`docs/var-screener.md`、`docs/frontend.md`、`docs/reviews/2026-12-02-var-screener.md`
- **组件依赖边界**：通过 `node deploy/component-digests.mjs .` 验证，零导入 `src/varlighter/**`、`perpetual-feed.ts` 或 `perpetual-exchanges.mjs`。

经两轮独立只读 `research` 子代理审查：第 1 轮（针对基础 Var Screener 初稿）发现 0 P0、1 P1、4 P2、3 P3，全部修复并完成浏览器与单测复验；加入多所资金费率模块后执行第 2 轮独立只读审查，结论为 **P0 = 0、P1 = 0（通过合并门槛）**，其余 3 项 P2 与 4 项 P3 已于同批全部修完并重跑验证。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P1 | `/prices` WS 退订、断线重连或 120s 休眠后旧实时价仍残留于 `priceEntries` 并继续展示 | 已修：退订/断线/休眠调用 `clearEntryQuote`/`clearAllLiveQuotes`，`buildPriceView` 与 `confirmedCount` 门控于 `pricesWs.active && pricesWs.state === 'open'`；补退订/断线/休眠单测并在第 2 轮核销关闭 |
| 第 1 轮 P2 | `parseSymbolFromInstrumentKey` 按 `-` 拆段会截断含 `-` 的标的代码 | 已修：改用锚定正则 `RWA_INSTRUMENT_KEY`/`PERP_INSTRUMENT_KEY` 保留完整标的；补 `FOO-BAR` 单测并在第 2 轮核销关闭 |
| 第 1 轮 P2 | `VarScreenerPage.tsx` 3s 轮询触发 `watch` `useEffect` 中止在途 POST；前端陈旧判定受本地时钟偏差影响 | 已修：`useEffect` 依赖收敛为 `[hasData, watchKey]` 并配 60s 续期定时器；陈旧判定优先取服务端 `rest.at` 与 `quoteStale`；第 2 轮核销关闭 |
| 第 1 轮 P2 | `confirmedKey` 突遭 `unsupported` 未清零，先 watch 后收快照未刷新非加密候选 | 已修：补充 `fromSnapshot` 标记与 `confirmedKey` 清零顺延；补回归单测并在第 2 轮核销关闭 |
| 第 1 轮 P2/P3 | 测试缺口、`POST /watch` 正则与 `VALID_WATCH_SYMBOL` 不对齐、双低百分位重复实现、缺 `--info-border` 令牌及快照文案歧义 | 已修：前后端共用 `buildLowPercentiles`，对齐 `/watch` 正则拒收 `-PERP`，补入 `--info-border` 与「统计轮询 N 次」，第 2 轮核销关闭 |
| 第 2 轮 P2 | `GET /api/var-screener` 在只读令牌 `512 KiB` 上限下缺收敛查询参数，且会唤醒 `/prices` 与外所 REST 请求（违反 `docs/mcp.md` 第 3.1 节） | 已修：`view({ touch })` 支持对只读令牌传 `touch: false` 只读内存；路由新增 `?onlyOpen=0\|1` 与 `?compact=0\|1` 并接入 `READ_TOKEN_ROUTES` 白名单；补 `600` 标的 `512 KiB`/`1 MiB` 序列化体积与 `400`/`403` 参数单测 |
| 第 2 轮 P2 | `web/test/api.test.mjs` 漏覆盖 `/api/var-screener/watch`；部分文档与验收记录待回填 | 已修：将 `/api/var-screener/watch` 加入 `web/test/api.test.mjs` 的 `queryPaths`；完成双视口浏览器验收并回填 `docs/var-screener.md`、`docs/frontend.md` 与本审查记录 |
| 第 2 轮 P3 | `openPricesSocket` 连接 `open` 后与 `syncPriceSubscriptions()` 触发两次初始 `subscribe` | 已修：在 `open` 内先在 `state` 变更为 `'open'` 前调用 `syncPriceSubscriptions()`，再统一发一帧初始订阅并补单测验证 |
| 第 2 轮 P3 | 退订后晚到的在途 `/prices` WS 帧仍写入 `priceEntries` | 已修：消息处理增加 `if (!desiredSpecs.has(parsed.instrumentKey)) return;` 丢弃未订阅标的晚到帧并补单测 |
| 第 2 轮 P3 | `parseGateBulkFunding` 与 `monitor.perpetual` 对 `in_delisting` 过滤口径不一致 | 已修：统一按 `row.in_delisting === true` 直接跳过 |
| 第 2 轮 P3 | Binance `pollOneVenue` 在 `premiumIndex` 失败时丢弃同轮已成功拉到的 `fundingInfo` | 已修：在确认无 418/429 后先写入 `binanceIntervals` 缓存再处理 `premiumRes` 错误，并补第 2 轮复用缓存单测 |

已运行：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，零错误，已于第 2 轮 P2/P3 全修后重跑）。
- `pnpm build:web`（成功产出 `web/dist`，已于最终代码稳定后重跑）。
- 定向单元测试：`node --test --test-reporter=dot test/var-screener.test.ts test/var-screener-page.test.ts test/read-view.test.ts test/news-page.test.ts web/test/api.test.mjs`（52 项全部通过）与 `node --test --test-reporter=dot --test-name-pattern "白名单" test/read-token.test.ts`（通过）。
- 组件依赖检查：`node deploy/component-digests.mjs .`（零报错，随后清理生成的临时 `.*-sha256` 文件）。
- 替身后端浏览器实测：基于 `node scripts/dev-var-screener.ts --port 4735` 在 `1280×800` 与 `390×844` 双视口实测通过（详见 [var-screener.md](../var-screener.md) 与 [frontend.md](../frontend.md)；后续第 2 轮 P2/P3 仅涉及 `http.ts` / `read-token.ts` / 后端 WS/REST 内部边界与 `api.test.mjs`，未改 `VarScreenerPage.tsx` 布局与交互）。
- GitHub Actions Linux CI（全套单元测试含 POSIX 权限/路径/符号链接、以及 `deploy/test-install.sh`）：见分支推送与 `main` 发布 CI 运行链接。

未运行与限制：

- 本机 Windows 上不跑依赖 Linux 语义（POSIX `0o600`、目录 `fsyncSync`、非管理员 `symlinkSync` 及反斜杠自排除检查）的已有用例且禁用 WSL，完整回归由 Ubuntu Linux CI 执行。
- 真实服务器上对 Variational Omni 与四所公开批量资金费率 REST 的长期运行及区域可用性（如 451 降级触发频率）待发布并更新后实测观察。

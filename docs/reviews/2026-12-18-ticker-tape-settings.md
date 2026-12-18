# 工作台底栏行情设置面板与持仓品种自动导入（ticker-tape-settings）

2026-12-18，R2（新增会话专属配置接口 `GET/PUT /api/ticker-tape/config`、独立文件持久化 `<dataDir>/ticker-tape-config.json`、纯内存持仓公开代码自动导入与按需懒加载设置弹窗，零交易边界改动、零 SQLite / `config.json` 迁移）。回滚基线：**`v0.322.2`**（`e2c0dab4`，8 个正式版附件已核实；变基前首轮审查基线为 `v0.322.0` / `c1cd32e4`）。残留的 `ticker-tape-config.json` 会被旧版本安全忽略，回滚完全无损。实现与行为口径见 [docs/frontend.md](../frontend.md)「工作台底部行情滚动条」节。

## 范围与方法

- 独立只读审查（隔离作者上下文，按 [docs/code-review.md](../code-review.md) D1–D7、[docs/frontend.md](../frontend.md) 及 [LESSONS.md](../../LESSONS.md) L049/L089 执行两轮独立只读审查）：
  - 首轮审查（原基线 `c1cd32e4..21cb54ee`，变基后对应 `e2c0dab4..309aadf3`）：检出 **P0 = 0、P1 = 4、P2 = 4**。
  - 增量复审（新开独立只读复审子代理，覆盖修复提交 `21cb54ee..8539f138`，变基保留双方新增方法后对应 `309aadf3..77aba6ed`）：逐项核销全部 4 项 P1 与 4 项 P2，核查无回归与新问题，确认 **P0 = 0、P1 = 0、P2 = 0** 放行。
- 代码与测试改动文件（`git diff --name-only e2c0dab4..77aba6ed`，共 22 个，不含本审查记录）：
  - 新增（5 个）：`src/service/ticker-tape-config.ts`、`src/service/ticker-tape-positions.ts`、`web/src/TickerTapeSettingsDialog.tsx`、`web/src/ticker-tape-form.ts`、`web/src/ticker-tape-settings.css`。
  - 修改（17 个）：`src/ticker-tape.ts`、`src/service/ticker-tape.ts`、`src/service/main.ts`、`src/http-operations.ts`、`src/asset/positions-service.ts`、`src/asset/store.ts`、`src/exdiv-arb/executor.ts`、`src/apyx/exec-engine.ts`、`src/apyx/flash-loop-engine.ts`、`src/vendor/perpetual-contracts.d.mts`、`web/src/TickerTape.tsx`、`web/src/ticker-tape.css`、`web/src/shared/read-view-client.ts`、`test/ticker-tape.test.ts`、`web/test/ticker-tape.test.mjs`、`web/browser/ticker-tape.test.mjs`、`docs/frontend.md`。

## 审查结论与问题闭环

- **已核实无回归项**：
  - **隐私与鉴权边界（D4）**：`GET /api/ticker-tape` 与 `GET/PUT /api/ticker-tape/config` 均仅对登录页面会话开放，只读令牌一律 `403 read_only`，查询参数一律 `400 invalid_query`，未装配返回 `404`；`PUT` 受 `x-pa-executor: 1`、`application/json`、16 KiB 体上限与 `exactKeys` 白名单保护并记录审计日志；响应仅含公开标的代码与可选 `fromPosition` 布尔标志，零持仓数量、方向、名义金额、盈亏、账户名、UID 或钱包地址泄露。
  - **持久化、乐观锁与缓存一致性（D1/D2/L089）**：`<dataDir>/ticker-tape-config.json` 具备 16 KiB 体积上限、非常规文件/符号链接拒绝、临时文件 `wx` + `0o600` + 循环写盘 + `fsync` + `renameSync` 原子写及失败保留内存状态；并发写入以 `expectedRevision` 保护并返回 `409 config_changed` + `current`，前端保留未保存草稿并提供「载入最新配置」，保存后经 `invalidateMutationReads` 与 `invalidateTickerTapeDisplay(null, true)` 立即失效重拉，服务端因 `configRevision` 变更不误返旧 `204`。
  - **前端隔离、CSP 与首屏预算（D3/D7/L049）**：`TickerTapeSettingsDialog`、`ticker-tape-form.ts` 与 `ticker-tape-settings.css` 全量按需懒加载分包，首屏零新增 API 请求、零新增入口包体积、零内联 `style=`、全用 `tokens.css` 令牌；支持 Escape/遮罩关闭并自动归还焦点、关闭全部板块后保留设置入口可恢复、移动端与桌面无横向溢出。

| 等级与编号 | 发现位置与问题 | 修复与验证（`309aadf3..77aba6ed`） |
| --- | --- | --- |
| P1-1 | `src/service/ticker-tape.ts` 中 Variational 回退路径剥离 `1000PEPE` 等缩放前缀后未按乘数除回单币价，导致回退报价错配 1000 倍 | 改用 `normalizeUnderlying`（并在 `src/vendor/perpetual-contracts.d.mts` 补充声明）提取 `multiplier`，在 `collectVarFallbackItems` 按 `rawPrice / multiplier` 折算，补 `1000PEPE` 回退单测 |
| P1-2 | `web/src/TickerTapeSettingsDialog.tsx` 的 `handleSave` 未中止在途刷新 GET，迟到旧版响应可覆写 `409 config_changed` 的新版冲突视图（L089） | 引入单调 `requestGenRef`，`handleSave` 入口中止 `loadAbortRef` 并递增代次，`fetchConfig` 校验代次与 `savingRef.current`，补 Playwright 挂起刷新 + `409` 保存竞态测试 |
| P1-3 | 常驻挂载的 `exdivArb`（未配置实盘）与 `shadow` 模式 `cexWick` 误将 `detectedPositions.sourcesReady` 置为 `true`，导致未就绪提示在线上永久失效 | 仅在 `cexWick` 为实盘模式（非 `observeOnly`）或存在未平实盘仓、`exdivArb` 为 `liveReady` 或存在非零实盘活动持仓腿时置 `ready = true`，补单测回归 |
| P1-4 | 共享 Variational 会话被吊销或过期（`rejected`/`expired`）后，`positionsService.peekHeld` 未检查会话状态导致旧持仓缓存残留长达 30 分钟 | `sharedVarSlot` 透出 `status`，`peekHeld` 立即跳过 `rejected`/`expired` 会话，补单测回归 |
| P2-1 | `PUT /api/ticker-tape/config` 遗漏拒绝查询参数校验 | 在 `src/http-operations.ts` 补齐 `request.url.search` 返回 `400 invalid_query` 及 HTTP 单测 |
| P2-2 | 每 5 秒底栏轮询同步调用 `exdivArb`/`apyxExec`/`apyxFlashLoop` 全量 `stateView()`，且 `exdivArb` 受 `listPositions(100)` 截断且未过滤零仓腿 | 为三个引擎暴露轻量只读 `heldPositionsSummary()`（`exdivArb` 基于 `listActivePositions()` 并按 `leg1Qty`/`leg2Qty` 过滤零仓腿，`apyx` 单查询活跃实盘仓），接入 `src/service/main.ts` |
| P2-3 | `normalizeHeldTickerSymbol` 对 `'hyperliquid-xyz'` 交易所名、`kPEPE-USDC`/`kPEPEUSDT` 带后缀缩放代码及小数行权价期权存在归一缺口 | 补充 `'hyperliquid-xyz'` 映射、剥后缀后还原小写 `k` 缩放识别及 `\d+(?:\.\d+)?` 期权行权价正则，补单测覆盖 |
| P2-4 | `src/service/ticker-tape-config.ts` 单次 `writeSync` 未循环写满、`Math.random()` 临时名及非 Windows 读盘存在轻微 TOCTOU 窗口 | 改为 `randomBytes(6)` + 循环 `writeSync` 写满；非 Windows 读盘改用 `O_RDONLY \| O_NOFOLLOW \| O_NONBLOCK` + `fstatSync` |

## 已运行（基于变基后 `77aba6ed`，Windows 原生环境，未使用 WSL）

- `pnpm check`：通过（exit 0）。
- `pnpm run lint:ts`：通过（生产文件 1,217 个、测试文件 524 个，0 违规，`as unknown as 15/15`，遗留 `any 1/1`）。
- `pnpm build:web`：通过（构建耗时 933 ms，`TickerTapeSettingsDialog` JS/CSS 独立懒加载分包）。
- 后端与前端单元测试（`node --test --test-reporter=dot test/ticker-tape.test.ts web/test/ticker-tape.test.mjs test/asset-positions-service.test.ts test/read-view.test.ts test/architecture.test.ts test/web-css.test.ts`）：全部通过（覆盖配置原子落盘/坏文件/非常规文件/409、多源持仓归一与 `sourcesReady`、`peekHeld` 权限吊销与共享 Variational 过期、Var 缩放折算、HTTP 401/403/400/404/409、`ReadViewCache` 即时刷新、表单纯逻辑、架构与 CSS 守护）。
- 无头 Chromium 浏览器验收（`web/browser/ticker-tape.test.mjs`、`web/browser/loading.test.mjs`、`web/browser/overview.test.mjs`、`web/browser/sidebar.test.mjs`）：全部通过（覆盖 `1280×800` 与 `390×844` 双视口、持仓自动导入置顶与「持」徽章、增删排序/变速即时生效、在途刷新 + `409` 保草稿竞态、全关可恢复、焦点归还、零内联 `[style]`、零水平溢出、严格 CSP 与首屏加载预算）。

## 未运行

- 非 Windows 路径 `O_NOFOLLOW` 读盘分支、POSIX 文件权限 `0o600`、全量 `pnpm test`、全量浏览器测试与安装/systemd 验收（交由发布后主线 Linux CI `ci.yml` 覆盖）。
- 生产 Linux 服务器真实持仓与实时行情源联动（由用户正式版发布后自行升级核对）。

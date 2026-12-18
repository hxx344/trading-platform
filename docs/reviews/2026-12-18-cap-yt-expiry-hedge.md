# Cap YT 建议对冲：临到期渐进全对冲与日期节奏表（R2）

## 范围与回退

基于主线基线 `v0.317.1`（`61312c25`；首轮功能基线 `e2dec111` 原基于 `v0.315.0` / `b7ecd559`，变基至 `61312c25` 后为 `f06c03ee`，中间主线提交未触及 `cap-yt`），P3 修复提交 `0cb42b2c`，文档与本记录见随后提交。

- 页面与纯计算：`web/src/cap-yt/cap-yt-hedge-plan.ts`、`web/src/cap-yt/CapYtHedgePlanPanel.tsx`、`web/src/cap-yt/cap-yt.css`。
- 测试与文档：`web/test/cap-yt-hedge-plan.test.mjs`、`web/browser/cap-yt.test.mjs`、`docs/cap-yt.md`《临到期渐进全对冲与日期节奏表》。

等级 **R2**：纯前端测算与页面展示，不改后端接口、快照结构、SQLite、凭据或实盘下单；公式、日期口径或模式切换出错会静默给出错误建议空单与保证金估算。行为变化：「建议对冲」面板默认进入「临到期渐进」模式（按个人累计进度 $s^{\gamma}$ 只空已累计、尾盘容错底线放宽至 `1.5×`、主表展示日期对冲节奏表并折叠币价压力表），保留「暴涨容错」模式一键切换。回滚版本 **`v0.317.1`**（`61312c25`），无配置或数据迁移，旧版自动忽略 `localStorage`（`tp-capyt-hedge-plan`）新增的 `mode`、`gamma` 字段。

## 独立审查

### 首轮（独立只读子代理，轻量档，范围 `b7ecd559..e2dec111`）

结论：**P0：0，P1：0，P2：1，P3：1**，代码与测试无阻断项。

审查者独立推导并核实无误的核心项：
- `capYtExpiryTargetRatio` 显式拦截 `!Number.isFinite(progress) || progress <= 0` 返回 `0`（避免 `0^0 === 1`），`s^1 <= s^0.5 <= s^0 = 1` 单调成立；
- `capYtToleranceFloor('expiry') = 1.5`、`capYtToleranceFloor('pump') = 2`，配合 `CAP_YT_PUMP_MULTIPLE_MIN = 1.5` 使 `marginPerCapUsd > 0` 恒成立，无除零、`NaN` 或 `Infinity`；
- `buildCapYtHedgePlan` 在 `expiry` 模式下 `recommendedFutureCap = 0`、`targetHedgeCap <= accruedCap`，上涨全程净变动非负（`worstPumpNetUsd === 0`）；`pump` 模式及未传 `mode` 的历史调用零回归；刚建仓、清仓 YT、已到期、零持仓与预算受限边界均无异常；
- `buildCapYtExpirySchedule` 按 `maturityAt - daysLeft * DAY_MS` 输出 UTC `YYYY-MM-DD`，`daysLeft <= 0` 单行不重复、`0 < daysLeft < 0.5` 两行无键冲突，预算中段受限与尾盘解绑、绝对锚未来节点超上限逐行独立判定准确；
- `localStorage` 旧草稿平滑升级与损坏回落、`parsed.ok === false` / `waiting !== null` 等待态不泄漏建议值、零内联样式与严格 CSP、`.capyt-table-wrap` 容器与无障碍标签、零 EVM 地址泄露。

问题与处理：
1. `[P2]` `docs/cap-yt.md:114-142`：模块文档尚未同步默认 `expiry` 模式、`s^γ` 进度口径、`1.5×` 底线、日期节奏表与回滚版本。**已修复**：已回填 `docs/cap-yt.md` 并补齐本审查记录。
2. `[P3]` `web/src/cap-yt/cap-yt.css:65`：新增样式 `.capyt-cell-sub` 使用了未定义令牌 `var(--text-muted)`，浏览器会回退为主文字色导致副行层级减弱。**已修复**（`0cb42b2c`）：改为全站已定义的 `var(--text-tertiary)`。

## 验证

- 已运行（Windows 原生，变基至 `61312c25` 且含 P3 修复 `0cb42b2c` 后重跑）：
  - `pnpm check`（通过）
  - `node --test web/test/cap-yt-hedge-plan.test.mjs`（17 通过 / 0 失败）
  - `pnpm build:web`（通过，生产包构建无报错）
  - `node --test web/browser/cap-yt.test.mjs`（2/2 通过：桌面 `1280×800` 默认临到期渐进模式、曲线 `γ` 切换、折叠压力表、预算受限与绝对锚超上限、切回暴涨容错回归、失效等待态撤销建议、带日期节奏表的 `390×844` 窄屏与空地址引导态 `390×844` 均横向溢出 ≤ 1px、零内联样式、零非预期控制台或 4xx/5xx 错误）
- 未运行：真实账户与实盘数据验收（按替身数据验证）；完整 Linux CI（由正式发布主线 CI 门禁把关）。

# 2026-12-07 Apyx 页面精简与停用传统 EOA 热钱包接入

- 等级：R3（凭据录入入口：页面与 HTTP 层不再接受新的 EOA 热钱包私钥；其余为页面文案与布局）
- 范围：`v0.203.1`（`8d2231df`）之上的一个提交（开发与审查基线为 `v0.203.0`，合入前变基）。`web/src/ApyxPage.tsx`、`web/src/ApyxWalletTab.tsx`、`web/src/apyx-exec-form.ts`、`web/src/ApyxTradeTab.tsx`、`web/src/ApyxHistoryTab.tsx`、`web/src/ApyxAlertsPanel.tsx`、`web/src/ApyxCharts.tsx`、`web/src/ApyxVaultOwnerPanel.tsx`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/ApyxLoopVaultPanel.tsx`、`src/apyx/http.ts`、`test/apyx-exec.test.ts`、`test/apyx-page.test.ts`、`docs/apyx.md`、`docs/frontend.md`。页面精简与停用 EOA 接入放在同一个提交里，提交说明分开写明。
- 回滚版本：`v0.203.1`（`sudo bash install.sh --version v0.203.1`，无数据或配置迁移，回退后 EOA 接入入口恢复）。
- 审查方式：两轮独立只读子代理（每轮新开，只给差异范围、`docs/code-review.md` 与待核查重点）。

## 第一轮

P0 / P1：无。

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P2 | 首屏「apxUSD 市场价」卡的区间徽标按「市场价 ÷ 官方 CR」划分，但该比值已移出首屏 | 已修：小字「比官方 CR」后注明「区间按此划分」 |
| P2 | 页头数据源胶囊丢了 STRC 行情来源名称与飞书监控「未开启」状态 | 飞书监控未开启时恢复灰色胶囊；STRC 来源名称不再显示，写进 `docs/apyx.md` 第 10 节 |
| P2 | 「只改文字」不属实，实际去掉了若干显示项 | 恢复循环贷 Owner 操作台的代码指纹与 Flashbots ID；其余去掉的显示项在 `docs/apyx.md` 第 10 节列明 |
| P2 | HTTP 拒绝的测试区分度弱（已绑定金库时引擎本身也会拒绝） | 已补：未绑定钱包时各种非金库载荷返回 400 `eoa_setup_removed`、不绑定、不写钱包文件，金库载荷照常绑定 |
| P2 | 文档缺实际运行的命令与结果 | 已补 |
| P2 | 引擎 `parseApyxWalletSetup` 不带 `mode` 时仍按 EOA 解析 | 登记：HTTP 层已拦截，只有测试直接调用引擎能走到；彻底删除 EOA 路径时一并去掉（`docs/apyx.md` 第 10 节「本次不做」） |
| P3 | 飞书面板去掉了「每 30 秒」「最多 100 条」，阈值标签缺主语 | 已修 |
| P3 | 成交记录、持仓表的表头与单元格内容不一致 | 已修：「平仓时间 / 编号」「异常 / 操作」 |
| P3 | 循环贷持仓冲突提示前缀重复 | 已修；后端文本仍带 `L205` 等编号，文档已限定「只去掉前端文字里的编号」 |
| P3 | 理论值为空时仍显示折算说明 | 已修 |
| P3 | 一个差异做了页面精简与停用 EOA 两件事 | 不拆：两者都改 `ApyxWalletTab.tsx` 的同一批文字，提交说明里分开写 |

## 第二轮（第一轮修复之后的完整差异）

P0 / P1 / P2：无。第一轮各项核对为已关闭。

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P3 | 已有 EOA 钱包时，`POST /api/apyx/exec/wallet/approve` 仍接受非零额度（页面只发撤销） | 登记：与「引擎不变」一致，留到彻底删除 EOA 路径时收紧，已写进 `docs/apyx.md` 第 10 节 |
| P3 | 新用例里「金库载荷混带 `privateKey`」没有锁定结果 | 已修：断言 400 `unknown_field`，且不绑定、不写钱包文件 |
| P3 | 文档称 `scripts/dev-apyx.ts` 能走到不带 `mode` 的路径，实际走不到 | 已修 |
| P3 | 已有 EOA 配置的页面状态没有在浏览器里验证 | 登记为未运行；代码上撤销授权、更换 RPC、移除三个入口都在 |

第二轮核对确认：`wallet/setup` 的拒绝无法经其它路由、交易请求转发、只读令牌、大小写或畸形载荷绕过；`updateWalletRpc` 不能改模式或换私钥；钱包页签没有录入 EOA 私钥或新增授权的入口；各表格表头与 `colSpan` 一致；确认对话框、取值范围与请求逻辑没有改动。审查者的会话无法运行测试，测试区分度是对照代码得出的。

## 未覆盖（已登记，未修）

- 从引擎、钱包文件与执行库里彻底删除 EOA 路径，以及 `wallet/approve` 对 EOA 钱包拒绝非零额度。
- 已有 EOA 钱包文件时的页面状态（替身后端没有这个场景）。

## 已运行与未运行

- 已运行（第二轮修复之后）：`pnpm check` 通过；新增用例 `HTTP 层停用 EOA 接入…` 通过。第二轮修复只改了这条用例与文档。
- 已运行（第一轮修复之后、第二轮修复之前）：`node --test` 跑 12 个 `test/apyx-*.test.ts`，184 项全部通过；`pnpm build:web` 通过；替身后端 `scripts/dev-apyx.ts`（已配置与 `--unconfigured`）上用 Chrome 在 1280 与 390 宽度看过五个页签，整页横向溢出为 0，控制台只有替身缺失接口的 404（改动前相同）。
- 已运行（第一轮修复之前）：`web/browser/loading.test.mjs` 3 项通过。
- 变基：提交前主线进到 `v0.203.1`（实时理论 CR 的 STRC 基准价对齐到 CR 更新时刻），`web/src/ApyxPage.tsx` 有冲突。按本次的布局保留，并采用主线的口径：指标卡标签改为「STRC 较 CR 更新时」（`protocol.strcVsRefPct`），「更多指标」里带上基准价，缺数据时区分缺永续报价与缺基准价。变基之后重跑：`pnpm check` 通过；12 个 `test/apyx-*.test.ts` 186 项全部通过；`pnpm build:web` 通过。两轮审查与浏览器验证是在变基之前做的。
- 未运行：Windows 全量 `pnpm test`（以 CI 为准）；已有 EOA 钱包文件的页面状态；真实主网与真实账户。

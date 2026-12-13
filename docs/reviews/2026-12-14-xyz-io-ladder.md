# 研究室实盘执行器只读展示（R2）

## 范围与回退

平台 `8a7eb0b1..357c7151`（仅改平台侧 7 个文件：`src/service/xyz-lab.ts`、`web/src/XyzLabPage.tsx`、`web/src/styles.css`、`test/xyz-lab.test.ts`、`web/browser/xyz-lab.test.mjs`、`docs/frontend.md`、`docs/dexspread.md`，不改动独立原型仓库 `xyz-io-lab`）。回滚版本 `v0.278.0`（`8a7eb0b1`），无配置、数据库或 systemd 单元变更。说明见 [frontend.md](../frontend.md) 与 [dexspread.md](../dexspread.md) 第 87 节。

## 固定差异审查

首轮审查由独立只读子代理完成（模型档位：`flash`，对应 `AGENTS.md` R2 独立审查分级），核对对象为 `origin/main..357c7151` 及其与 `xyz-io-lab` `127.0.0.1:18745/v1/ladder` 协议的对应关系。结论：**达到 R2 合并门槛**（P0：0，P1：0，P2：0，P3：1）。

- **已核实通过**：
  - `src/service/xyz-lab.ts` 三代协议（`r11`、`percentile-v1`、`carry-v2`）严格白名单校验、11 标的 / 5 档 / 10 个可空遥测字段及跨代隔离与上游一致；`receivedUsdc` 强制为 `null` 且前端明确标注实收返还暂未回传、不计入已实现现金。
  - `18744` 与 `18745` 并发只读、单飞合并、固定回环、`agent: false`、`maxHeaderSize: 4096`、`1500ms` 超时、`32 KiB` / `16 KiB` 限额及双路独立故障隔离。
  - 页面零操作按钮、零内联 `style=`（CSP 合规）、`/api/xyz-lab` 保持仅已登录会话无参数 GET 并拒绝全部只读令牌；`checking` / `attention` 及不确定原因不推定为空仓；5 秒回报过期与 2 秒报价时效；401 会话失效同步清空双路保留快照。
- **P3 意见及处理**：
  - `[P3] web/src/XyzLabPage.tsx:407-408`：预计返还（`expectedRebateUsdc`、`selfUsdc`、`referralUsdc`）采用最多 6 位小数格式化，低于 `1e-6 USDC` 的极小返还显示为 `0`（原型机独立页采用 9 位）。作者决定保留 6 位以兼顾 390px 窄屏卡片排版，不阻塞合并。

## 验证

- **已运行（Windows 原生）**：
  - `pnpm check`：通过。
  - `node --test --test-reporter=dot test/xyz-lab.test.ts`：11/11 通过（含三代协议白名单与跨代拒绝、双端口回环并发合并、重定向/超限/畸形 JSON/超时中断/单路断开故障隔离与鉴权）。
  - `node --test --test-reporter=dot test/web-css.test.ts`、`test/workspace-nav.test.ts`：全部通过。
  - `pnpm build:web`：通过。
  - `node --test web/browser/xyz-lab.test.mjs`：6/6 通过（无头 Chrome `1280×800` 与 `390×844` 双宽度，覆盖旧版兼容、三代协议、18744 离线时 18745 独立刷新、18745 过期/离线/异常降级、401 清空、零横向溢出、零 CSP 与内联样式违例）。
- **未运行**：
  - 服务器真实 `127.0.0.1:18745/v1/ladder` 接口（本机无运行中的原型机服务，由双端口本地回环替身与真实协议样本覆盖）。
  - `test/web.test.ts` 中 1 项 POSIX 符号链接校验在 Windows 非管理员下 `EPERM`，以及完整 Linux CI 矩阵，交由主线 CI 验证。
  - 未替用户部署或更新生产服务器。

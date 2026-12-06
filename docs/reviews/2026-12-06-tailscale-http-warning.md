# 私钥录入页识别 Tailscale 加密链路（v0.194.1）审查记录

- **日期**：2026-12-06
- **范围**：工作区相对 `origin/main`（`e9ab93b1`，`v0.194.0`）的改动，涉及新增 `web/src/page-transport.ts`、`web/test/page-transport.test.mjs`，修改 `web/src/ApyxWalletTab.tsx`、`web/src/apyx-exec-form.ts`、`web/src/aster-wick-form.ts`、`web/src/mev/mev-form.ts`、`web/test/mev-form.test.mjs`、`test/apyx-page.test.ts`、`test/aster-wick-setup.test.ts`、`docs/frontend.md`、`docs/mev.md`、`docs/aster-wick.md`。
- **等级与审查方式**：**R2（中风险）** — 调整前端私钥/凭据录入页的明文 HTTP 安全提醒判定并收敛三处重复实现；不涉及后端鉴权、交易执行、资金划转、配置或数据库结构。执行一路独立只读子代理审查，作者逐条处理全部 P2 与相关 P3 后重跑类型检查、构建与相关测试。
- **回滚版本**：`v0.194.0`（`sudo bash install.sh --version v0.194.0`，仅前端判定变化，不改动配置或数据）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0（2 条 P2 已同批修复/登记）**，满足 R2 合并门槛。

### 已核实要点（D1–D7）

- **D1 / D4 传输链路判定与边界**：`web/src/page-transport.ts` 将协议归一化为小写，仅针对 `http:` 判定，空主机名默认返回 `true`（fail-closed）；本机回环严格匹配 `localhost` / `localhost.`、IPv4 `127.0.0.0/8`（拒绝前导零与越界八位组）及 IPv6 `::1/128`；Tailscale 严格匹配 IPv4 `100.64.0.0/10`（与后端 `src/service/mev-config.ts`、`src/apyx/contracts.ts` 同段）、IPv6 `fd7a:115c:a1e0::/48` 及 RFC 1035 合法标签的 `*.ts.net`。公网 IP、普通私有内网（`10/8`、`172.16/12`、`192.168/16`）、IPv4-mapped IPv6、带 zone ID 的 IPv6、畸形/伪造域名及网段边界外地址均继续返回 `true` 提示明文风险。
- **D6 / D7 收敛、兼容与测试**：`apyx-exec-form.ts`、`aster-wick-form.ts`、`mev-form.ts` 保持原函数名 `insecurePage` 兼容导出；`web/src/` 内旧版仅判回环的 3 处实现全部清理无残留；`web/test/page-transport.test.mjs` 由 `scripts/test.ts` 的 `web/test/*.test.mjs` 自动纳入。

### 问题与处理

| 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- |
| P2 | `docs/frontend.md:1157` | 《Aster 接针页》仍写“非 HTTPS 非本机访问时显示明文提醒”，未同步 Tailscale 排除口径 | 已修复：同步改为“非 HTTPS 且非本机/Tailscale 访问时显示明文提醒” |
| P2 | `web/src/varlighter/VarLighterLive.tsx:314`、`web/src/AssetConnections.tsx`、`web/src/MonitorVariationalSession.tsx`、`web/src/ApyxWalletTab.tsx:778-781` | 全仓另有若干原无动态明文告警的凭据/RPC 表单未接入 `insecurePage`，文档未写明本次范围边界 | 已登记：在 `docs/frontend.md` 与本记录中明确本批聚焦收敛已有动态明文告警的 3 处，上述表单原样保留、后续按需统一补齐 |
| P3 | `web/src/page-transport.ts:86`、`web/test/page-transport.test.mjs` | `*.ts.net` 允许 3 级标签（无公网伪造风险）；单测缺少大写 `HTTP:`、IPv4-mapped IPv6、zone ID 及超长域名负例 | 已采纳测试部分：补充全部边界负例；保留 `labels.length >= 3`（`ts.net` 为 Tailscale 独占封闭域） |
| P3 | `web/src/ApyxWalletTab.tsx:653` | 警告前半句仍写“非本机明文 HTTP 访问”，未提非 Tailscale | 已采纳：微调为“当前为非本机且非 Tailscale 的明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。” |
| P3 | `web/src/AsterWickSetup.tsx`、`web/src/mev/MevSetup.tsx` | 两处未加 `typeof window` 守卫（纯 Vite SPA 无 SSR 问题） | 暂不改：保持最小变更范围 |

## 已运行与未运行

- **已运行（本机 Windows）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - 定向单测：`node --test web/test/page-transport.test.mjs web/test/mev-form.test.mjs test/apyx-page.test.ts`（21/21 通过）与 `node --test test/aster-wick-setup.test.ts`（8/8 通过）
  - 本地替身浏览器验收（`node scripts/dev-apyx.ts --port 4749 --unconfigured`，`http://127.0.0.1:4749/#/apyx/wallet`，1280×800 与 390×844 双视口）：未录入态 ERC-1271 与传统 EOA 切换正常，不显示明文 HTTP 警告，零横向溢出、零 JS/pageerror/CSP 报错（P3 文案微调前验证，未改布局与条件分支）。
- **未运行（交由 Linux CI 验证）**：
  - 全量 Linux `pnpm test` 及 `deploy/test-install.sh`（本机为 Windows，交由分支 CI 与主线 GitHub Actions Ubuntu CI 覆盖）；真实 Tailscale `100.x.y.z` / `*.ts.net` 线上访问由用户在服务器更新后直观验证。

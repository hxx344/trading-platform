# EVM 钱包地址资产扫描审查记录

- 日期：2026-12-10
- 功能基线：`4764122c4313ad254c52bbb09d5614f86ee6deb0`（`feat(asset): 增加 EVM 地址资产扫描`，已变基到 v0.246.0 主线）；CI 测试修复：`7f624f5cbc94143cc2f5d3a29f8bc3de4fefb92e`
- 范围：v0.246.0 主线到 `7f624f5c` 的资产账本、Zerion 读取、连接页面、测试与文档；本文件及回滚版本更新为后续纯文档提交
- 等级：R3（Zerion API Key 加密存放、新增外部读取、资产账本与快照写入）
- 审查方式：作者自审；独立 R3 首轮审查；修复后新审查者增量复审；按 `security-review` diff 流程进行独立安全审查
- 回滚版本：v0.246.0。配置与库结构不变；旧版忽略新增设置和连接行，EVM 汇总行按普通资产保留最后估值

## 结论

P0、P1、P2、P3 均为 0，达到 R3 合并门槛。增量复审确认首轮问题全部闭环；安全审查未发现安全问题。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P1 | EVM 正常 30 分钟样本仍按 15 分钟判陈旧，日快照和每日波动被误标为部分 | `src/asset/asset-values.ts` 对 `evm-wallet` 使用与页面一致的 45 分钟阈值；`test/asset-values.test.ts` 覆盖 30、45、45 分钟 +1ms 和其他来源 15 分钟边界，`test/asset-daily-changes.test.ts` 覆盖完整与过期归因。复审确认闭环 |
| P2 | 添加地址实读后的租约事务未重新检查重复地址 | `src/asset/sync.ts` 的 `checkEvmAddress()` 在实读前后用同一小写地址口径检查；第二次在事务内、任何写入之前。竞争用例证明迟到添加被拒绝且不重复计值 |
| P2 | 并发与解密失败测试不足 | 新增真实可控 Promise 竞争：同地址抢先添加、换 Key、删除最后地址、删除 Key、同编号密文替换；新增 Key 与单地址解密失败的固定文案、退避和不泄露断言 |
| P2 | 新页面缺少浏览器验收 | `web/browser/asset.test.mjs` 新增 1280 与 390 完整流程；`docs/frontend.md` 回填实际结果 |

## 复审与安全边界

- 事务内重复检查或快照异常会整体回滚，不留下连接行、设置、汇总行或半份快照；迟到读取在写回前重新核对 Key、地址列表与密文版本。
- 完整 Key 与地址仅以 AES-256-GCM 密文存入 `connections`；设置、账本视图和 DOM 只有末 4 位，错误使用固定文案。只读令牌与 MCP 不开放新增账本视图和写入路由。
- 新路由沿用登录、页面请求标记、JSON 与严格字段校验；Cookie 为 `HttpOnly; SameSite=Strict`。
- Zerion 主机、HTTPS 与查询参数固定，地址严格校验，`redirect: 'manual'` 防止重定向泄露 Authorization；单次请求、总预算、响应字节、条目数和重试均有界。
- 外部币名与协议名经过字符和长度白名单，React 文本插值展示；SQLite 动态值均参数化。安全审查两轮候选核验后无可触发发现。

## 已运行

- `pnpm check`：通过。
- `pnpm build:web`：通过。
- 修复专项：`node --test test/asset-evm-wallets.test.ts test/asset-values.test.ts test/asset-daily-changes.test.ts test/asset-sync.test.ts test/asset-store.test.ts`，83 通过、0 失败。
- 最终定向测试：168 项中 166 通过、1 项仅 Linux 跳过；唯一失败为未改动的 Windows `symlink` 权限用例（`EPERM`），不是本功能断言失败。
- `node --test web/browser/asset.test.mjs`：7/7 通过，其中 EVM 1280×800、390×844 两例覆盖 Key 保存与拒绝、地址添加/改名/删除、删除 Key 保留旧值、借款负值、无价代币、无横向溢出、无页面异常/CSP 违规及秘密不回显。
- `git diff --check`：通过。
- 候选 CI：首轮 [48352689325](https://github.com/hxx344/trading-platform/actions/runs/48352689325) 发现窄屏测试标题定位与生产装配白名单两处测试问题，由 `7f624f5c` 修复；最终 [48363933170](https://github.com/hxx344/trading-platform/actions/runs/48363933170) 为 `success`，完整测试、两组浏览器、安装、巡检及九组真实 systemd（Ubuntu 24 / X64 / systemd 255.4-1ubuntu8.19）全部通过。

## 未运行与待实测

- 未访问真实 Zerion：免费档日配额、`no_filter` 的 25% 高级请求上限、`GET /v1/chains/` 对无效 Key 的响应及真实估值抽样，需用户配置真实 API Key 后按 `docs/live-results.md` 回填。
- 本机未跑完整 `pnpm test`：Windows 既有目录 `fsync`、符号链接权限和路径语义会产生环境失败；Linux 完整测试已由上述候选 CI 执行并通过。
- 未做服务器部署或生产账户验证；真实 systemd 已在 CI 的一次性 Ubuntu runner 通过。本流程只发布安装包，服务器由用户自行更新。

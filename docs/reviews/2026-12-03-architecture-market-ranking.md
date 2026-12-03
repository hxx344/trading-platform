# 架构样板 · 公开资金费率排行

日期 2026-12-03。基线及回退版本为 `5fbd19b`（`v0.164.0`）。**R3，作者自审完成，待独立审查。** 风险来自 market 状态目录的引入、服务启动时的目录归属及相邻包交接。业务语义与回退见 [公开资金费率排行](../funding-ranking.md)。

本次范围为 `5fbd19b..codex/arch-v164-market`。排行和检查点在 `src/funding-ranking/`，IPC 入口与装配在 `src/market/`，沿用的采集器和费率函数位于 `src/monitor/perpetual-feed.ts`、`src/vendor/perpetual-spreads.ts`。接入合约价差工作区的文件在 `web/src/`。部署变动集中于 market 单元、独占状态目录的安装校验和该组件的 systemd 验收。HTTP 会话检查、执行面装配与发布由中央集成核实。

| 自审范围 | 核对结果 |
| --- | --- |
| 口径与时效 | 复用 8 小时归一化和 5 分钟有效期。测试覆盖结算周期、真实零值、负值、缺周期、并列排序、下架与过期。盘口或迟到数据不能推进资金费时刻。 |
| 连接与回退 | 独立操作沿用既有 IPC 代次和取消。Windows 替身覆盖旧协议 404、新读入口的 503、旧流继续工作、共享同一盘口连接、market 失联和重启后恢复原时间。 |
| 状态与权限 | 文件由 market 的公开排行写入，0700 目录、0600 文件且原子替换。检查点损坏或超过 24 小时会重新采集。目录与其他服务目录重合时安装提前拒绝。新装、目录读取边界、重复安装、重启与失败回退已接入现有系统级用例。 |
| 页面 | 用共用状态组件展示加载、部分覆盖、失联和上次快照。修复作者验收中发现的窄屏工作区导航溢出。验证了 390 宽度的整页无横向溢出，排行表在自己的表框内滚动。 |

## 已运行

- Windows Node 24.22.1 上 `pnpm check` 与 `pnpm build:web` 通过。
- 最终行情源码运行 `node --test test/market-funding-ranking.test.ts test/market-monitor.test.ts test/market-continuity.test.ts`，14 项通过。同批前置检查还通过了架构依赖 8 项、通用 market IPC 2 项和工作区链接 4 项，后续改动未影响这些检查的入口。
- Git for Windows 的 Bash 对 `deploy/install.sh`、`deploy/test-platform-systemd.sh` 运行 `-n`，语法检查通过。
- Playwright 和 Edge 在替身后端以 1280 与 390 宽度验证。用排行函数生成应答，核对排名、费率周期、来源与采集时间、缺数与过期计数、503 后保留陈旧结果、上次快照、恢复、前进后退。未发现 CSP 或页面脚本错误。

## 待核实

- 中央装配后的登录态 HTTP 转发及相邻正式包的发布门禁。
- Ubuntu CI 里的实际安装与 systemd 场景。Windows 使用本机工具与替身，真实交易账户和服务器未参与验收。

`test/market-funding-ranking.test.ts` 由 `scripts/test.ts` 当前的 `test/*.test.ts` 自动收录。

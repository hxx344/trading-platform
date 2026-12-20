# 2026-12-21 本机 MCP 只读查询与分析审查

## 范围和结论

R3，见 [本机桥三批优化](../mcp.md#12-本机桥三批优化r32026-12-21)。发布前基线 `3a4d9784`，本次功能与修正 `8f4dc553`、`c9e1219d`。覆盖 `tools/mcp/{readonly,snapshot,var-screener,budget,history,modules,portfolio,dex-analysis,jobs}.ts`、`test/{mcp-bridge,mcp-dex-analysis,mcp-portfolio,mcp-readonly,varlighter-local}.test.ts`、`docs/{mcp,module-index}.md`。另有 `4bbca1f6` 单条行情测试的 R1 隔离修正。

- 作者核对接口和数据口径。两名隔离上下文的只读审查者分别检查传输与资金费、持仓与执行分析，固定差异 `3c3d1512..a3c702f2`。第三名独立审查者对 `a3c702f2..f54262c9` 的 8 个文件做增量深审，核对调用方和失败断言。本地按 codex-security 固定差异评估授权及只读边界。
- 同步主线后 `git range-diff` 三笔补丁相同。两轮 `git diff --binary` 的 SHA-256 分别仍为 `2ce3590bc3be5615eac5fd4563fc54bfffff421bd5d8dadfec2a0fba5f8c15c9` 和 `bede25c63588d69614f12556feea9bb0fdad748f63608101c57fb35245790e7e`。
- 首轮 P0 为 0，5 项 P1、2 项 P2 已全部修复并复核，无新增问题。没有新增服务端路由、权限、凭据存储、交易操作或数据库迁移。401 清空授权、缓存和比较基线，迟到的 200/304 不得回填。日志按已交付的末条记录续页，DEX 使用服务端游标，增量历史不拆同刻记录。

## 发现与处理

| 级别 | 触发及影响 | 修正与回归证据 |
| --- | --- | --- |
| P1 | 资金费详情只传单边场所，服务端可能改选全场最优 | `modules.ts` 要求同时提供或省略，`mcp-bridge` 验证两种单腿零请求和有效双腿透传。 |
| P1 | 无源时新生成的空页容易误读为零匹配 | 机会保留行情来源、场所状态、计数、更新时间与历史库可用性，测试覆盖真实离线投影、部分失败和正常空页。 |
| P1 | Guardian 时间倒退或过期时计入风险变化 | `portfolio.ts` 按场所和共池比较，独立保存最近有效时间，失败不续期。`mcp-portfolio` 覆盖过期、报错、缺值、时间倒退、共池变化及 10 分钟到期。 |
| P1 | CrossEx 两腿匹配时遗漏非目标残仓 | 额外非零合约报警，数量无效标为不完整，零值仍允许匹配。三种分支均有断言。 |
| P1 | DEX 拆分平仓和反手可重复计算同一成交 | `dex-analysis.ts` 只在内存按场所、腿、脱敏编号和时间去重，缺标识行披露计数。`mcp-dex-analysis` 验证滑点 10 和 0 bps 的均值为 5、确认延迟、费用及不回传别名。 |
| P2 | 仅 system 权限可传隐藏的 compact 参数 | `handle` 复用 `describeTool` 的参数集合，覆盖零 GET 拒绝。 |
| P2 | 账户换绑后可能沿用槽位别名 | 比较输出和文档说明别名不能证明 UID 相同，换绑需重启清空基线。 |

## 验证与回滚

- Windows 原生 Node 24，`pnpm check`、`pnpm run lint:ts`、`pnpm build:web`、`git diff --check` 通过。首次回归暴露的超长回测文本截断改为保留完整汇总和最近成交，并与本机回放对照。
- 最终执行 `node --test --test-reporter=spec test/mcp-*.test.ts test/read-token.test.ts test/read-token-dex.test.ts test/varlighter-local.test.ts test/funding-arb.test.ts test/market-monitor.test.ts`，170/170 通过。隔离 stdio 连接模拟平台成功，15 个工具，分析与摘要共 17 次白名单 GET。每 5 秒全量快照的模拟窗口内，12 轮读取 13 个来源实际发起 78 次。
- [前版 CI](https://github.com/hxx344/trading-platform/actions/runs/50649692923) 的合约详情用例在本机复现超时。全目录随机行情使 ETH 在资金费归档队列等待，报价与价格历史已就绪。R1 自审 `test/market-monitor.test.ts`，只给本例提供 Binance 和 Bybit 的 ETHUSDT 目录与推送，保留跨进程读取、落库断言和 5 秒限制。定向连续三次通过，随后随整文件通过。
- 本批无页面改动，未单独做浏览器验收。Linux 全量、安装验证和签名由发布 SHA 的 CI 把关。未使用 WSL、真实平台、交易所或用户令牌，未部署服务器。
- 回滚可使用已核实发布且包含完整签名附件的 `v0.341.0` 客户端，重启本机 stdio 清空内存状态。本机桥不在服务器安装包中。

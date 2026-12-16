# 跨所资金费收益、复盘、持仓与交易规则

2026-12-17，R3。固定审查范围为原分支 `codex/funding-arb-291` 的 `5a167103..6f455692`。验收期间主线加入资产趋势图，发布前将同一组补丁移到 `c444328c` 之上，重验共用图表。三名独立审查者分组核对固定基线 `3e070901`，按增量提交复审。修复后没有未解决的 P0、P1、P2。回滚至 `v0.291.0`，步骤和适用范围见 [资金费套利](../funding-arb.md) 与 [原生规则](../native-spread.md)。

## 文件范围

- 市场采集和执行包括 `src/monitor/perpetual{,-feed}.ts`、`src/market/monitor-data.ts`、`src/service/{main,remote-monitor}.ts`、`src/vendor/{perpetual-stream.d.mts,variational-stats.ts}`、`src/native-contracts.ts`、`src/native-spread/{execution,funding-guard,records,rules}.ts`。
- 策略涉及 `src/funding-arb/` 的行情、快照、经济测算、历史、深度、复盘、持仓与分配、接口和告警。页面包括 `web/src/FundingArb*`、`web/src/funding-arb*`、`NativeSpreadPage.tsx` 和 `native-spread-form.ts`。
- 检查涉及 `test/funding-arb*.test.ts`、`test/{market-monitor,native-spread-strategy}.test.ts`、`web/{test,browser}/funding-arb*.test.mjs` 和 `scripts/dev-funding-arb.ts`。另包含模块文档、AGENTS 和 LESSONS。

## 独立审查与复审

| 定级 | 复现及影响 | 处理与验证 |
| --- | --- | --- |
| P0 | 盘口在线时独立费率连接断开，旧费率仍可触发交易 | `b26cc11c` 传递实际费率连接来源和时间，旧进程缺证据时不可触发。复审发现批量发布间隙收到空费率再断线时，仍能短暂读取旧信号。`6f455692` 分开记录已发布与待发布来源，120 毫秒批次用例修复前失败，修复后立即失效。核对本地、IPC 和重连。 |
| P0 | 稀疏行情跨结算先更新下一时刻，上一期费率仍能触发 | `b26cc11c` 在执行器核对本期起点。`4800aef3` 同步限制估算及草稿。验证错期与本期两种输入。 |
| P1 | 缺信号或股票合约拒绝启动后，原请求状态未知 | `b26cc11c` 将不满足启动前置条件的预览记为明确拒绝。原号重试在行情恢复后仍拒绝。 |
| P1 | 盘口错时仍计成交、发告警或重置迟滞 | `4800aef3` 统一复盘和告警的五秒时间差要求。核对当前和历史盘口、反向恢复和新旧换腿组合。 |
| P1 | 限流、超时、换约被记为成交失败，重启可能超期补算 | `4800aef3` 区分未成交和缺数，固定退出后 20 小时为最后补数时刻。验证薄盘、断流、错时和停机恢复。 |
| P1 | 缺少第三所或账户失效后误认两腿唯一，现金流不完整时高估平仓净利润 | `4800aef3` 核对所有已配置账户和最新结算边界。验证过期账户及跨整点现金流。复审提出的空场所列表也由 `6f455692` 拦截。 |
| P1 | 从持仓进入详情可能选到旧组合或反向组合 | `4800aef3` 显式带入持仓方向、历史窗口和测算参数，浏览器验证。 |
| P2 | 跨代停止证据测试不足、漏采未含两端、草稿取用旧费率、曲线断点不一致 | 分别由 `b26cc11c` 与 `4800aef3` 补充存盘停用与身份缺失用例、窗口首尾检查、草稿时效和三图缺桶断线。 |

执行侧保留原有账户绑定、执行器唯一写者、事务受理、同账户规则占用及普通价差平仓。历史复盘与公开告警不持久化账户信息。账户核对仅使用登录会话。Codex Security 插件未能识别本机 Git 工作树，未生成插件报告。交易边界采用本地固定差异独立审查和失败路径验证。

## 验证

Windows 原生执行 `pnpm check`、`pnpm build:web`，相关资金费、原生规则、行情、架构、内存、页面表单和 CSS 测试通过。基线独立执行 `node scripts/test-native-rollback.ts` 的四项旧版矩阵通过。增量验证覆盖断连窗口、过期和缺所、持仓与规则。两组 Playwright 验收覆盖 1280 和 390 宽度，含自选、告警配置冲突、复盘、详情、持仓、预算及预览，不启动规则。

[分支 CI](https://github.com/hxx344/trading-platform/actions/runs/49863327092) 核对 Linux 测试和安装、进程交接。未运行真实账户下单或生产部署，亦未用实际交易收益验证盈利能力。

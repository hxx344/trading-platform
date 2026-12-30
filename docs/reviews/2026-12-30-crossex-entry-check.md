# 合约价差带入 CrossEx 前的在售核验

2026-12-30，R2。发布基线为 `ed60915f`，功能区间为 `ed60915f..6e7ae76b`。回退至已核实含九项锁定附件的 [v0.425.0](https://github.com/hxx344/trading-platform/releases/tag/v0.425.0)，无需迁移数据。

## 范围和证据

- 北京时间 15:40 查询 [Gate 完整目录](https://api.gateio.ws/api/v4/crossex/rule/symbols) 与 [指定合约](https://api.gateio.ws/api/v4/crossex/rule/symbols?symbols=LIGHTER_FUTURE_AVNT_USDC)。前者有 177 条 Lighter 记录，未见该代码，后者返回空数组。15:51 [Lighter 原生目录](https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails?symbol=AVNT) 的 AVNT 仍为活跃永续，市场编号 82。以上是当时的公开信息，未将某个币种或交易所写死为禁用。
- `web/src/monitor-perpetual/` 的 MonitorPerpetual、PerpetualScannerTable 和 CrossExImportButton 仅对点击的组合查询。列表与详情共用结果，重新核对双腿方向、上市身份、报价时效和当前选择。缺腿留在列表，允许重查。链接只携带两腿合约代码。
- `web/src/crossex/` 的 crossex-entry、use-crossex-entry 和 CrossExPage 共用校验和有限重试。排行点击和手动重查强制刷新。工作台打开时使用独立的读取地址，再核对本机目录，服务器可命中刚读取的定向缓存。未修改执行器、账户、目录过滤和交易权限。

## 独立审查

首审 `c92bcad1..ef6ecbb2`，修复后由另一位只读审查者增量复核 `ef6ecbb2..0a1ad227`。主线新增质量治理后，按发布流程将两次提交集成到新基线，分别为 `a2d15a3b`、`6e7ae76b`。`git range-diff` 仅有索引新增行的上下文差异，`git diff 0a1ad227 6e7ae76b -- web` 为空。

| 问题 | 复现及处理 | 验收 |
| --- | --- | --- |
| P1-1 改看详情后仍可能跳到原组合 | 冻结排行中展开 ETH 并等待目录时改看 BNB，旧行仍在表里。修复前浏览器回放未能恢复 ETH 入口。CrossExImportButton 在跳转前核对 PerpetualScannerTable 的选中组合变化，改看其他组合即撤销 | 改看 BNB 后 ETH 迟到回复不能打开交易页，允许主动点击其他行。相同组合展开仍能重查 |
| P2-1 离开页面和冻结报价过期缺少回放 | 在等待目录期间进入资金费率排行，另在冻结详情后推进单调时钟 | 断言目标页或原地址保留、过期提示、旧组合状态请求为零 |

增量复核确认闭环，未发现新增阻断问题。P0、P1、P2 未决均为零。

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web` 通过。新基线上 `pnpm quality:plan` 识别跨模块，`pnpm quality:test --browser` 通过 10 个单测文件、构建及 4 个浏览器文件共 35 项浏览器测试。
- [入口单测](../../web/test/crossex-entry.test.mjs) 覆盖 AVNT 双向、缺失、重复、身份不符、恢复和其他特殊合约。额外运行 [目录定向查询](../../test/audit-exec-crossex-defects.test.ts) 与 [PEPE 稳定资金费排行导入](../../web/browser/monitor-loading-stability.test.mjs)，同输入结果复用。
- [价差入口](../../web/browser/monitor-loading-spread.test.mjs) 及 [直链与重试](../../web/browser/crossex-pairs.test.mjs) 在替身后端核对 1280 和 390 宽度、无横向溢出和 CSP 违规。覆盖切页、改看、过期、瞬态错误、反向跳转时目录失效、重查恢复与空金额，未触发交易。
- 未启动真实服务或连接真实账户，未做实盘交易。Linux 全量分片和签名发布分别由候选及正式工作流核验。

~~~quality
{
  "reviewed":"6e7ae76bdd1c13a7339d2700ffc5a4156832fee0",
  "findings":[
    {"id":"P1-1","severity":"P1","cause":"stale-import-selection","file":"web/browser/monitor-loading-spread.test.mjs","title":"改看另一组合详情撤销旧核验，已展开详情不阻止主动导入其他行"}
  ]
}
~~~

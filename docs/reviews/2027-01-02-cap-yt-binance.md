# Cap YT 的 Binance 自动空单（2027-01-02）

## 范围与回退

R2。功能差异 `76be66d2..0dadd1a6` 涉及 [资产持仓](../../src/asset/positions-service.ts)、[合约匹配](../../src/cap-yt/contracts.ts)、[持仓汇总](../../src/cap-yt/model.ts)、`web/src/cap-yt/{CapYtPage.tsx,cap-yt-form.ts}`、`scripts/dev-cap-yt.ts`、相关测试与模块文档。已按[审查标准](../code-review.md)自审并由隔离上下文的独立只读审查者检查固定提交。

可回退至 [v0.439.2](https://github.com/hxx344/trading-platform/releases/tag/v0.439.2)，已核对正式版及九个附件。无需迁移。回退会恢复多所自动读取，届时须核对其他平台手动登记是否已被自动计入。

## 验证要点

- [资产服务替身](../../test/asset-positions-service.test.ts)验证 Binance 未连接和无关账户目录错误、两个保证金模式、并发普通读取、完整缓存、空仓与撤权。专用入口不调度其他账户、币本位、期权或逐仓成交统计。直接复用 Binance 已验的完整 USDⓈ-M 快照，先按 CAPUSDT 多空两侧核账，再筛选返回副本。
- [模型](../../test/cap-yt.test.ts)与[方案](../../web/test/cap-yt-hedge-plan.test.mjs)验证其他平台失败或持有相同标的、多单、近似代码、交割、未配置与已确认空仓、双模式冲突、金额币种、手动记录、满 90 秒失效与失败后旧快照不能恢复建议。
- [Cap YT 页面](../../web/browser/cap-yt.test.mjs)加入 Bybit 失败替身。检查数据源、汇总、明细、手动登记、Binance 过期与未配置，公开多所资金费率保持可用。工作台没有同功能页面，沿用现有组件。

## Windows 原生检查

- `pnpm quality:plan`、`pnpm quality:test` 通过。首轮 `pnpm check` 发现新增测试的空数组断言导致类型收窄，改用长度断言并增加双向持仓用例后，`pnpm check` 与 `node --test --test-timeout=90000 test/asset-positions-service.test.ts web/test/cap-yt-form.test.mjs`（51 项）通过。其他定向文件复用同一实现的通过结果。
- `pnpm build:web`、`node --test --test-timeout=90000 web/browser/cap-yt.test.mjs`（9 项）、`node --test --test-timeout=90000 --test-name-pattern '持仓' web/browser/tab-resume.test.mjs`（4 项）通过。核对 1280 和 390 截图、横向溢出与 CSP。
- 使用替身和临时库。未连接真实账户、运行实盘服务或升级服务器。跨模块候选须由 `pnpm quality:preflight` 核验后再发布。

## 独立审查和复核

首审发现 P1-1，采用修复建议。原先不需要成交回放的 Cap YT 读取也会跳过已平仓记录清理。普通资产页先统计 BTCUSDT，随后仅由 Cap YT 看到平仓和同方向、同价、同量重开，旧周期可能被复用，平仓前开始的回放也可能迟到写回。变更前以 `node --test --test-name-pattern 'Cap YT 单独采样' test/asset-positions-service.test.ts` 复现，重开仓位的净额仍为 8。

`0dadd1a6..1bef54f6` 只修改资产持仓服务与对应测试。每次完整快照成功后，`discardClosedCycles` 清理已消失仓位的周期缓存，并从旧任务的待统计集合移除其 ID。重开不会进入原批次。未平仓的同批 ETH 持仓仍保留统计。修复后该用例通过，重新执行 `pnpm check` 与 `pnpm quality:test`（381 项）通过。未改动浏览器输入与前端代码，沿用构建和界面验证结果。

独立增量复审只检查上述修复、相关调用和回归测试。另用内存替身核对了排队时已平仓的任务不会再执行，时钟回拨后旧批次结束也不会清掉新批次。P1-1 已关闭，无其他 P0 至 P3 问题。

~~~quality
{
  "reviewed": "1bef54f6a4cddcda32ab2fc0df8d87de901637d5",
  "findings": [
    {"id":"P1-1","severity":"P1","cause":"stale-position-cycle","file":"test/asset-positions-service.test.ts","title":"Cap YT 单独采样发现平仓后，同价同量重开不复用旧周期或迟到的成交统计"}
  ]
}
~~~

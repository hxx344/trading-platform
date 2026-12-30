# CrossEx 交易工作台与按需成交行情审查

2026-12-30 · R3。基线 `3766f4a5`，功能提交 `632a0968`，修订 `16acd005` 与 `c10a81f5`。范围见 [CrossEx 模块说明](../crossex.md#统一交易工作台和按需成交行情2026-12-30r3) 和 [模块索引](../module-index.md)。

- 行情路径包括 `src/crossex/{module,price-window,price-history,price-history-source}.ts`、`src/service/module-registry.ts` 和对应接口及只读令牌测试。
- 页面路径包括 `web/src/crossex/` 的工作台、历史行情、盘口、账户、任务、收益与风险组件，`web/src/styles.css` 下的模块样式，以及 `web/{browser,test}/crossex-*` 的用例与替身。
- 首轮在固定区间独立只读核查页面状态与交易边界、公开行情路由和调用方。第二轮在独立上下文深审 `632a0968..16acd005` 的修复、直接调用点及失败断言。本轮确认 P0/P1 已清，新增 P2 CX-LIST。第三轮仅复核 `16acd005..c10a81f5` 和直接调用路径，确认 CX-LIST 已闭环，无新增问题。

## 核查结论

历史行情只允许已登录会话按指定组合和窗口读取。固定交易所公开接口不接收账户凭据，限制响应大小、并发、超时和重试，最后一名等待者退出时取消上游请求。合约身份变化会清缓存。双腿按收盘右边界对齐，未收盘、缺成交或缺一腿不合成价差。没有新增采集任务、历史持久化或行情租约。图表不参与开平仓、对冲、暂停、恢复或原号核验。

首轮无 P0。下表合并重复发现，按根因登记修订与回归证据。

| 等级与编号 | 问题与修订 | 回归断言 |
| --- | --- | --- |
| P1 CX-QUOTE | 切面板重建订阅会清空撤盘及规格信息。`QuoteSource` 按会话和绑定包住两种布局。 | 撤盘后往返详情，保留一条订阅和无效状态，新推送可恢复。 |
| P1 CX-CLOCK | 断源回退可让单腿报价时间倒退。按合约保留已展示时间，旧深度注明来源，暂停实时合成及批量试算。 | 单腿回到较旧 REST 时顶部价差消失，新报价到达后重新同步。 |
| P1 CX-ORDERS | 过期挂单曾只隐藏数量。工作台和详细记录共用有效账户快照门槛。 | 超过 6 秒不展示挂单、数量或空结果，刷新后恢复。 |
| P1 CX-SCOPE | 组合挂单已排除同户其他组的已核实订单。撤下全账户标签，标明本组视图及账户时间。 | 显示范围说明，不出现全账户标签。 |
| P1 CX-KORU | 旧 KORU 记录允许省略代码。仅在原契约支持的场所按 `intentSymbol` 恢复。 | 近期委托、成交保留双腿，排除其他场所和显式异标的。 |
| P1 CX-UNIT | Hyperliquid 报价与结算口径混用。列表、历史、一档、深度、开仓和持仓展示统一原生计价。 | ETH 跨报价币隐藏价差，ETH 同报价币和 HYPE 依实际报价展示。 |
| P1 CX-BALANCE | 旧补开预览重挂后可与默认只减表单不符。恢复有效预览参数，确认前核对策略、只减属性与滑点。 | 两次切页仍显示补齐 37 bp，改为只减时撤下补齐预览。 |
| P2 | 设置抽屉曾遮挡拒绝原因，手机风险页可能错切任务。反馈出现后关闭抽屉并展示提示，手机按所选页面显示内容。 | 并发修改被拒时可见原因且无重复写入，新任务到达时风险页仍选中并可见。 |
| P2 CX-LIST | 手机切换组合抽屉中也有暂停全部开仓操作，反馈出现后关闭该抽屉。 | 已在旧构建复现提示被挡。确认期间组合版本变化，修订后显示重新核对提示，无写请求或订单。 |

## 验收与回滚

- Windows 原生执行 `pnpm check`、`pnpm build:web` 和 `git diff --check` 通过。`pnpm quality:test --risk R3 --browser` 本地选取 16 个单测文件和 5 个浏览器文件，均通过。最终构建包含列表抽屉修订，浏览器回归 33/33 通过。
- 单独核对行情与图表、主盘计价、表单、组合和持仓。修订后 98 项前端单测与 13 项定向浏览器验收通过。覆盖确认取消、条件退出残腿、断源回退、切换组合、预览时效、抽屉反馈与任务状态。加载历史时账户暂不可用，原先期望挂单为 0 的断言改为显示「—」。最终抽屉修订后复验三栏与手机工作台 5 项。首轮另验配对、收益、资金费、挂单建议及历史等 20 项浏览器用例，以 320 至 1680 像素实测手机、横屏、平板和桌面布局。
- 采用隔离数据、公开行情响应样本和替身交易接口，未访问实盘账户、生产服务器或运行探针。Linux 全量及发布验证由候选和正式工作流完成。无数据库迁移。
- 回滚先停止新任务，核清原号、在途委托、残腿、仓位归属与授权，保留配置及账本，退回已核实的签名正式版 [v0.425.1](https://github.com/hxx344/trading-platform/releases/tag/v0.425.1)。

~~~quality
{
  "reviewed": "c10a81f5601b07b5b2fc7925c4d92bd65802ab58",
  "findings": [
    {
      "id": "CX-QUOTE",
      "severity": "P1",
      "cause": "crossex-book-subscription-remount",
      "file": "web/browser/crossex-portfolio.test.mjs",
      "title": "CrossEx 切换工作台区域保留撤盘证据，较旧的单腿回退不能恢复同步价差"
    },
    {
      "id": "CX-CLOCK",
      "severity": "P1",
      "cause": "crossex-book-leg-time-regression",
      "file": "web/browser/crossex-portfolio.test.mjs",
      "title": "CrossEx 切换工作台区域保留撤盘证据，较旧的单腿回退不能恢复同步价差"
    },
    {
      "id": "CX-ORDERS",
      "severity": "P1",
      "cause": "crossex-stale-open-orders",
      "file": "web/browser/crossex-portfolio.test.mjs",
      "title": "CrossEx 挂单仅展示当前组合的账户投影，过期时同步隐藏角标、挂单和空态"
    },
    {
      "id": "CX-SCOPE",
      "severity": "P1",
      "cause": "crossex-projected-order-scope",
      "file": "web/browser/crossex-portfolio.test.mjs",
      "title": "CrossEx 挂单仅展示当前组合的账户投影，过期时同步隐藏角标、挂单和空态"
    },
    {
      "id": "CX-KORU",
      "severity": "P1",
      "cause": "crossex-legacy-record-symbol",
      "file": "web/browser/crossex-portfolio.test.mjs",
      "title": "CrossEx 本组合约保留省略代码的旧 KORU 委托与成交，排除其他腿及显式异标的"
    },
    {
      "id": "CX-UNIT",
      "severity": "P1",
      "cause": "crossex-price-settlement-confusion",
      "file": "web/test/crossex-trade-trend.test.mjs",
      "title": "Hyperliquid 的合约结算币不决定报价单位，组合列表与历史、开仓价差采用相同口径"
    },
    {
      "id": "CX-BALANCE",
      "severity": "P1",
      "cause": "crossex-balance-preview-remount",
      "file": "web/browser/crossex-balance.test.mjs",
      "title": "CrossEx 常驻持仓情况、拒单后自动待补对冲恢复与双腿一键平衡（默认只减/切补齐），1280 / 390"
    }
  ]
}
~~~

# 跨所资金费平仓基差测算审查

2026-12-17，R2，回滚基线 v0.297.0。独立只读审查固定差异 `106658ba..89c9138c`，包含 `src/funding-arb/{basis,feed,store,types}.ts`、`web/src/FundingArb{Page,Returns}.tsx`、`web/src/funding-arb.css`、对应存储、测算、采集和浏览器测试及 `docs/funding-arb.md`。

## 结论

按 D1–D7 自审和独立复核，P0、P1、P2 均为 0。基准净额只加中价基差变化，往返成本扣一次。核对了原价精度、方向互换、币种与倍率、换约及重启、跨桶重复报价、过期和历史缺数。仅当前页及详情选中对计算，不影响排序、执行、草稿、预算、复盘或告警。无数据库结构或写者变更。

每桶只留首条记录，同桶内临时换约再切回相同身份无法从落盘历史区分。Var 历史只支持 1k 档。窗口只统计通过对齐校验的样本，未补造缺失盘口。

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。Node 定向测试共 70 项通过，覆盖 `test/funding-arb{,-basis-store,-economics,-tracking,-alerts}.test.ts` 和 `web/test/funding-arb-{form,portfolio}.test.mjs`。新增 Var 档位用例后重跑采集测试，其他复用未变源码的通过结果。
- `web/browser/funding-arb.test.mjs` 4 项通过。Playwright 在严格 CSP 下验证 1280×800 与 390×844，覆盖三种情景、修改金额与时长、换向、Maker、异币种与样本不足。首次截图滚动干扰手机布局断言，改为布局核对后截取对照表，保留原断言。
- 离线内存 SQLite 造数 500 标的 × 12 所 × 673 桶，33,000 对分页 200 行，历史求交和情景测算增量中位数约 2.4 ms。只计算返回行，未新增外部请求。完整单腿索引由原 1024 × 16 字节调整为常规 678 × 30 字节，6,000 腿估算净增约 23 MiB。
- [分支 CI](https://github.com/hxx344/trading-platform/actions/runs/49903771334) 通过。未连接真实交易所或账户，未执行真实交易、生产磁盘性能测试或服务器部署。

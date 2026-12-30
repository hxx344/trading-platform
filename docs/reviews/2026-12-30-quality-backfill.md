# 质量记录起始样本

仅回填已有独立审查和运行记录的三条历史样本，用于校验根因分类与测试留存。历史审查总量和覆盖率未知。原始证据见 [路由修复](2026-12-30-crossex-repair.md) 的 P0-1、P0-3 与 [对冲统计](2026-12-30-crossex-quality.md) 的 P1。测试标题按 v0.424.1 核对。

~~~quality
{
  "reviewed": "48a5c7fe",
  "findings": [
    {"id":"repair-1","severity":"P0","cause":"order-evidence-contradiction","file":"test/crossex-portfolio-adl.test.ts","title":"路由核零前保留双 FOK 同号错向、仓位模式及不可读成交反证，重启不按后到净零缩量"},
    {"id":"repair-3","severity":"P0","cause":"batch-order-alias","file":"test/crossex-portfolio-adl.test.ts","title":"路由拒单和已成交对冲复用同合约受理号均不入账，重启保持原号待核"},
    {"id":"stats-1","severity":"P1","cause":"fallback-contract-default","file":"test/crossex-hedge-quality.test.ts","title":"经原号查单落账的双 FOK 可省略 tif 与旧场所 KORU 合约，其他场所及冲突字段不能借用默认值"}
  ]
}
~~~

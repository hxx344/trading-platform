import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCapYtPlotData,
  EMPTY_MANUAL_HEDGE_DRAFT,
  fmtCompactNum,
  fmtCompactUsd,
  fmtDays,
  fmtPct,
  fmtPriceUsd,
  fmtSignedPct,
  fmtSignedUsd,
  fmtUsd,
  fmtWalletTag,
  parseCapYtHistory,
  parseCapYtSnapshot,
  parseCostBasisDraft,
  parseManualHedgeDraft,
} from '../src/cap-yt-form.ts';

test('parseCapYtSnapshot 与 parseCapYtHistory 拒绝畸形输入并接受合法载荷', () => {
  assert.throws(() => parseCapYtSnapshot(null), /格式无效/);
  assert.throws(() => parseCapYtSnapshot({ generatedAt: 1 }), /缺少必要字段/);
  const okSnap = parseCapYtSnapshot({
    generatedAt: 1_770_000_000_000,
    campaign: {},
    market: {},
    position: {},
    hedge: {},
    sources: {},
  });
  assert.equal(okSnap.generatedAt, 1_770_000_000_000);

  assert.throws(() => parseCapYtHistory('bad'), /格式无效/);
  assert.throws(() => parseCapYtHistory({ from: 1, to: 2 }), /缺少序列字段/);
  const okHist = parseCapYtHistory({
    generatedAt: 1,
    range: '7d',
    from: 100,
    to: 200,
    campaignPoints: [],
    localSamples: [],
    storage: { degraded: false, error: null },
  });
  assert.equal(okHist.range, '7d');
});

test('buildCapYtPlotData 处理空序列与双页签百万缩放', () => {
  const empty = buildCapYtPlotData({
    generatedAt: 1,
    range: '7d',
    from: 1_000,
    to: 2_000,
    campaignPoints: [],
    localSamples: [],
    storage: { degraded: false, error: null },
  }, 'yt');
  assert.equal(empty.hasData, false);
  assert.equal(empty.rows.length, 0);

  const hist = {
    generatedAt: 10_000,
    range: '30d',
    from: 1_000,
    to: 9_000,
    campaignPoints: [
      { at: 1_000, ytTotal: 10_000_000, holders: 200, cumulativeCapAllocated: 500_000, ytPriceUsd: null, capPriceUsd: null, myEffectiveYt: null, myAccruedCap: null },
      { at: 5_000, ytTotal: 16_000_000, holders: 360, cumulativeCapAllocated: 1_800_000, ytPriceUsd: null, capPriceUsd: null, myEffectiveYt: null, myAccruedCap: null },
    ],
    localSamples: [],
    storage: { degraded: false, error: null },
  };
  const ytPlot = buildCapYtPlotData(hist, 'yt');
  assert.equal(ytPlot.hasData, true);
  assert.equal(ytPlot.rows[0].ytM, 10);
  assert.equal(ytPlot.rows[1].ytM, 16);
  assert.ok(ytPlot.yDomain[1] >= 16);

  const capPlot = buildCapYtPlotData(hist, 'cap');
  assert.equal(capPlot.hasData, true);
  assert.equal(capPlot.rows[0].capM, 0.5);
  assert.equal(capPlot.rows[1].capM, 1.8);
  assert.ok(capPlot.yDomain[1] >= 1.8);
});

test('parseCostBasisDraft 与 parseManualHedgeDraft 校验边界并拦截 42 位以太坊地址', () => {
  assert.deepEqual(parseCostBasisDraft(''), { ok: true, value: null });
  assert.deepEqual(parseCostBasisDraft(' 42500.556 '), { ok: true, value: 42500.56 });
  assert.equal(parseCostBasisDraft('-10').ok, false);
  assert.equal(parseCostBasisDraft('abc').ok, false);

  const valid = parseManualHedgeDraft({
    ...EMPTY_MANUAL_HEDGE_DRAFT,
    venue: 'Gate',
    qty: '125000.12345',
    entryPriceUsd: '0.04125',
    note: '空单套保',
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.body.venue, 'Gate');
    assert.equal(valid.body.qty, 125000.1235);
    assert.equal(valid.body.entryPriceUsd, 0.04125);
    assert.equal(valid.body.note, '空单套保');
  }

  const addr = '0x' + 'ab'.repeat(20);
  assert.equal(parseManualHedgeDraft({ venue: addr, qty: '100', entryPriceUsd: '', note: '' }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '100', entryPriceUsd: '', note: `钱包 ${addr}` }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '0', entryPriceUsd: '', note: '' }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '0.00001', entryPriceUsd: '', note: '' }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '100', entryPriceUsd: '-0.1', note: '' }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '100', entryPriceUsd: '0.0000001', note: '' }).ok, false);
});

test('格式化函数对 null/负值/标签输出一致', () => {
  assert.equal(fmtCompactNum(null), '—');
  assert.equal(fmtCompactNum(15_970_000, 2), '15.97M');
  assert.equal(fmtCompactNum(48_500), '48.5k');
  assert.equal(fmtUsd(1234.5), '$1,234.50');
  assert.equal(fmtSignedUsd(-12.3), '-$12.30');
  assert.equal(fmtSignedUsd(12.3), '+$12.30');
  assert.equal(fmtCompactUsd(2_500_000), '$2.50M');
  assert.equal(fmtPriceUsd(0.0392, 4), '$0.0392');
  assert.equal(fmtPct(12.52), '12.52%');
  assert.equal(fmtSignedPct(-4.5), '-4.50%');
  assert.equal(fmtDays(236.44), '236.4 天');
  assert.equal(fmtWalletTag('主力钱包', '1a2b'), '主力钱包 (…1a2b)');
});

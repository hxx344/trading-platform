import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRollbackPreview, rollbackErrorText, rollbackOverallText, rollbackPreviewPath, ROLLBACK_VERDICT_LABELS } from '../src/operations/rollback-preview-form.ts';
import { ROLLBACK_VERDICTS } from '../../src/service/rollback-preview-types.ts';

const base = {
  supported: true, current: 'v0.175.0', target: 'v0.173.0', reviewedThrough: 'v0.202.0', overall: 'blocking',
  counts: { blocking: 1, unknown: 0, manual: 0, compatible: 0 }, checkedAt: 123,
  items: [{ id: 'trail-exit', before: 'v0.174.0', verdict: 'blocking', title: 'trail', detail: '旧版不支持', steps: ['先平仓'], evidence: ['trail 配对 1 个'], sources: [{ file: 'docs/dexspread.md', section: '58.3' }] }],
};

test('回退预览表单：目标版本先 trim 再编码，空输入不会另造版本', () => {
  assert.equal(rollbackPreviewPath('  v0.164.0  '), '/api/update/rollback-preview?target=v0.164.0');
  assert.equal(rollbackPreviewPath('v0.1.0?x=私密'), '/api/update/rollback-preview?target=v0.1.0%3Fx%3D%E7%A7%81%E5%AF%86');
  assert.equal(rollbackPreviewPath('   '), '/api/update/rollback-preview?target=');
});

test('回退预览表单：解析支持与不支持应答，异常结构不当作兼容', () => {
  assert.deepEqual(parseRollbackPreview(base), base);
  const unsupported = { supported: false, current: 'v0.202.0', target: 'bad', reviewedThrough: 'v0.202.0', reason: '版本号无效' };
  assert.deepEqual(parseRollbackPreview(unsupported), unsupported);
  const empty = { ...base, overall: 'compatible', counts: { blocking: 0, unknown: 0, manual: 0, compatible: 0 }, items: [] };
  assert.deepEqual(parseRollbackPreview(empty), empty);
  const mixed = { ...base, overall: 'unknown', counts: { blocking: 0, unknown: 1, manual: 1, compatible: 1 },
    items: ['unknown', 'manual', 'compatible'].map((verdict, index) => ({ ...base.items[0], id: `r${index}`, verdict })) };
  assert.deepEqual(parseRollbackPreview(mixed), mixed);
  for (const bad of [null, {}, { ...base, overall: 'safe' }, { ...base, counts: { blocking: 1 } }, { ...base, items: [{ ...base.items[0], evidence: '无' }] }, { ...base, checkedAt: Number.NaN },
    { ...base, overall: 'compatible' }, { ...base, overall: 'unknown' }, { ...base, counts: { ...base.counts, blocking: 0, compatible: 1 } },
    { ...base, counts: { ...base.counts, unknown: 1 } }, { ...base, items: [], counts: { ...base.counts, blocking: 0 } }]) {
    assert.throws(() => parseRollbackPreview(bad), /无法识别/);
  }
});

test('回退预览表单：四类标签齐全，总结合并阻塞、未知、人工与兼容', () => {
  assert.deepEqual(new Set(Object.keys(ROLLBACK_VERDICT_LABELS)), new Set(ROLLBACK_VERDICTS));
  assert.match(rollbackOverallText(base), /1 项阻塞/);
  assert.match(rollbackOverallText({ ...base, overall: 'unknown', counts: { ...base.counts, blocking: 0, unknown: 2 } }), /2 项无法只读确认/);
  assert.match(rollbackOverallText({ ...base, overall: 'manual', counts: { ...base.counts, blocking: 0, manual: 3 } }), /3 项人工步骤/);
  assert.match(rollbackOverallText({ ...base, overall: 'compatible', counts: { ...base.counts, blocking: 0, compatible: 1 } }), /满足兼容条件/);
  assert.match(rollbackOverallText({ ...base, overall: 'compatible', counts: { ...base.counts, blocking: 0 }, items: [] }), /规则表未登记约束，仍须核对模块文档/);
});

test('回退预览表单：读取超时提示点击重试，不说会自动重试', () => {
  const timeout = new DOMException('数据读取超时，稍后自动重试', 'TimeoutError');
  assert.equal(rollbackErrorText(timeout), '读取超时，请点击「预览」重试');
  assert.equal(rollbackErrorText(Object.assign(new Error('回退兼容性预览读取超时'), { status: 504 })), '读取超时，请点击「预览」重试');
  assert.equal(rollbackErrorText(new Error('本服务没有回退兼容性预览')), '本服务没有回退兼容性预览');
});

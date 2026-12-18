import { Plus, X } from 'lucide-react';
import { MAX_NATIVE_LEVELS, type NativeLadder, type NativeLevel } from '../../../src/native-contracts.ts';
import { ladderTargets } from '../../../src/native-spread/ladder.ts';
import { blankLevel, type NativeForm } from './native-spread-form.ts';

type Draft = NonNullable<NativeForm['ladder']>;
const columns = [['openPercent', '开仓 ≥ %'], ['closePercent', '减仓 ≤ %'], ['targetUsdt', '累计 U']] as const;

export function NativeLadderEditor({ value, change }: { value: Draft; change(next: Draft): void }) {
  const { levels } = value;
  function edit(index: number, key: keyof NativeLevel, text: string) {
    change({ ...value, levels: levels.map((level, i) => i === index ? { ...level, [key]: text } : level) });
  }
  return <>
    <label className="execution-choice">单笔开仓下限（U）
      <input required inputMode="decimal" value={value.minOrderUsdt} onChange={event => change({ ...value, minOrderUsdt: event.target.value })} />
    </label>
    <label className="execution-choice">单笔开仓上限（U）
      <input required inputMode="decimal" value={value.maxOrderUsdt} onChange={event => change({ ...value, maxOrderUsdt: event.target.value })} />
    </label>
    <div className="ns-span-all ns-ladder" role="group" aria-label="每腿累计仓位">
      <div className="ns-level-head"><strong>每腿累计仓位</strong>
        <button type="button" className="text-button" disabled={levels.length >= MAX_NATIVE_LEVELS}
          onClick={() => change({ ...value, levels: [...levels, blankLevel()] })}><Plus size={14} aria-hidden="true" />添加一档</button>
      </div>
      <div className="ns-level-row" aria-hidden="true"><span>档</span>{columns.map(([key, label]) => <span key={key}>{label}</span>)}</div>
      {levels.map((level, i) => <div className="ns-level-row" key={level.clientKey ?? i}>
        <span>{i + 1}</span>
        {columns.map(([key, label]) => <input key={key} aria-label={`第 ${i + 1} 档${label}`} required inputMode="decimal"
          value={level[key]} onChange={event => edit(i, key, event.target.value)} />)}
        <button type="button" disabled={levels.length === 1} className="text-button" aria-label={`删除第 ${i + 1} 档`}
          onClick={() => change({ ...value, levels: levels.filter((_, index) => i !== index) })}><X size={15} aria-hidden="true" /></button>
      </div>)}
      <small>三列逐档递增。减仓时退到上一档，第 1 档清仓。每笔按两所共同步长取整，低于开仓下限的余量暂不补。</small>
    </div>
    <label className="ns-span-all ns-repeat"><input type="checkbox" checked={value.repeat}
      onChange={event => change({ ...value, repeat: event.target.checked })} />持续循环，直至切换只平不开或停止</label>
  </>;
}

export function ladderLines(ladder: NativeLadder, base: string) {
  const targets = ladderTargets(ladder);
  return ladder.levels.map((level, i) => `${i + 1} 档 ≥ ${level.openPercent}% 加至 ${targets[i]} ${base}（上限 ${level.targetUsdt} U），≤ ${level.closePercent}% 减至 ${targets[i - 1] ?? '0'} ${base}`);
}

export function NativeLadderSummary({ ladder, base }: { ladder: NativeLadder; base: string }) {
  const targets = ladderTargets(ladder);
  return <div className="ns-ladder-summary">
    <p>每腿单笔开仓 {ladder.minOrderUsdt}–{ladder.maxOrderUsdt} U · 换算价 {ladder.sizing!.price} · 共同步长 {ladder.sizing!.step} {base}</p>
    <div className="table-wrap"><table aria-label={base + ' 梯度仓位'}><thead><tr>
      <th>开仓 ≥</th><th>减仓 ≤</th><th>累计 U</th><th>加至 {base}</th><th>减至 {base}</th>
    </tr></thead><tbody>{ladder.levels.map((level, index) => <tr key={index}>
      <td>{level.openPercent}%</td><td>{level.closePercent}%</td><td>{level.targetUsdt}</td>
      <td>{targets[index]}</td><td>{targets[index - 1] ?? '0'}</td>
    </tr>)}</tbody></table></div>
  </div>;
}

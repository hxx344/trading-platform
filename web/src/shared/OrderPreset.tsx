import { useState } from 'react';
import { orderParameters, presetKey, type Scope, type TemplateValues } from './order-preset.ts';
import './order-preset.css';

type Props = { scope: Scope; values: TemplateValues; apply(values: TemplateValues): void };

function read(scope: Scope, key: string) {
  try {
    const raw = localStorage.getItem(key);
    return raw && raw.length < 512 ? orderParameters(scope, JSON.parse(raw)) : null;
  } catch { return null; }
}

export function OrderPreset(props: Props) {
  return <Slots {...props} key={presetKey(props.scope, 0)} />;
}

function Slots({ scope, values, apply }: Props) {
  const [slot, choose] = useState(1);
  const [note, report] = useState('');
  const key = presetKey(scope, slot);
  const [saved, show] = useState(() => read(scope, key));
  const current = orderParameters(scope, values);
  function store(next: TemplateValues | null) {
    try {
      if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      show(next);
      report(next ? '已保存在本机' : '已清除');
    } catch { report('本机存储不可用，操作未完成'); }
  }
  return <details className="order-preset">
    <summary>常用参数模板</summary>
    <div className="order-preset-row">
      <select aria-label="选择参数模板" value={slot} onChange={e => {
        const n = Number(e.target.value);
        choose(n);
        report('');
        show(read(scope, presetKey(scope, n)));
      }}>{[1, 2, 3].map(n => <option key={n} value={n}>模板 {n}</option>)}</select>
      <button type="button" className="button secondary" disabled={!current} onClick={() => store(current)}>{saved ? '覆盖模板' : '保存模板'}</button>
      <button type="button" className="button secondary" disabled={!saved} onClick={() => {
        if (saved) { apply(saved); report('已带入，请重新预览'); }
      }}>套用模板</button>
      {saved && <button type="button" className="button secondary" onClick={() => store(null)}>清除模板</button>}
    </div>
    <small>{saved ? (saved.batch ? '每批 ' + saved.batch + ' ' + scope.unit + ' · 间隔 ' + saved.interval + ' 秒 · ' : '') +
      '保护 ' + saved.slippage + ' bp' : (scope.timed ? '填写每批上限、间隔和价格保护后保存。' : '仅保存价格保护。')}
      {' '}按本组合、方向和单位保存，不含总量或授权。</small>
    <small role="status">{note}</small>
  </details>;
}

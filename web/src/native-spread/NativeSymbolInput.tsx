import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { matchNativeSymbols } from './native-spread-form.ts';

const LIMIT = 50;

/** Free-text contract input with a themed candidate list; any code may still be typed and submitted. */
export function NativeSymbolInput({ label, className, value, symbols, placeholder, onChange, onCommit }: {
  label: string; className?: string; value: string; symbols: readonly string[]; placeholder?: string;
  onChange: (value: string) => void;
  // Runs when the field loses focus, for the caller's normalisation of what was typed.
  onCommit: () => void;
}) {
  const id = useId(), listId = `${id}-list`;
  const [open, setOpen] = useState(false);
  // Opening on a filled field lists everything; the list narrows only once the user types.
  const [filtering, setFiltering] = useState(false);
  const [active, setActive] = useState(-1);
  const inputRef = useRef<HTMLInputElement | null>(null), listRef = useRef<HTMLUListElement | null>(null);
  const { items, total } = matchNativeSymbols(symbols, filtering ? value : '', LIMIT);
  const current = active >= 0 && active < items.length ? active : -1;
  useEffect(() => {
    if (open && current >= 0) listRef.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [open, current]);

  const show = () => { setOpen(true); setActive(items.indexOf(value)); };
  const close = () => { setOpen(false); setFiltering(false); setActive(-1); };
  const choose = (symbol: string) => { if (!inputRef.current?.disabled) onChange(symbol); close(); };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) { show(); return; }
      if (!items.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive(current < 0 ? (step > 0 ? 0 : items.length - 1) : (current + step + items.length) % items.length);
    } else if (event.key === 'Enter') {
      // Without a highlighted candidate Enter keeps submitting the form with the typed code.
      if (open && current >= 0) { event.preventDefault(); choose(items[current]!); }
      else close();
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      close();
    }
  };

  return <div className={`execution-choice ns-symbol-field${className ? ` ${className}` : ''}`}>
    <label htmlFor={id}>{label}</label>
    <div className={`ns-symbol${open ? ' open' : ''}`}>
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={open && current >= 0 ? `${id}-option-${current}` : undefined}
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={24}
        value={value}
        placeholder={placeholder}
        onChange={event => { onChange(event.target.value.toUpperCase().replace(/\s+/g, '')); setOpen(true); setFiltering(true); setActive(-1); }}
        onClick={() => { if (!open) show(); }}
        onKeyDown={onKeyDown}
        onBlur={() => { close(); onCommit(); }}
      />
      <button type="button" className="ns-symbol-toggle" tabIndex={-1} aria-label={open ? '收起候选合约' : '展开候选合约'}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { if (open) close(); else { inputRef.current?.focus(); show(); } }}>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {open ? <ul ref={listRef} id={listId} className="ns-symbol-list" role="listbox" aria-label={label} onMouseDown={event => event.preventDefault()}>
        {items.map((symbol, index) => {
          const quoted = symbol.endsWith('USDT') && symbol.length > 4;
          return <li key={symbol} id={`${id}-option-${index}`} data-index={index} role="option" aria-selected={symbol === value}
            className={index === current ? 'active' : undefined} onMouseEnter={() => setActive(index)} onClick={() => choose(symbol)}>
            <strong>{quoted ? symbol.slice(0, -4) : symbol}</strong>{quoted ? <span>USDT</span> : null}
          </li>;
        })}
        {items.length === 0 ? <li role="presentation" className="ns-symbol-note">没有匹配的候选合约，仍可直接输入代码</li>
          : total > items.length ? <li role="presentation" className="ns-symbol-note">还有 {total - items.length} 个，继续输入缩小范围</li> : null}
      </ul> : null}
    </div>
  </div>;
}

// 全局快捷命令面板（Ctrl+K / /）：键盘优先搜索模块/策略/风控动作，Enter 即时跳转，Esc / 失焦点击遮罩安全关闭。
import { CornerDownLeft, OctagonAlert, Search, X } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildCommandItems, filterCommandItems, isEditableTarget,
  type CommandPaletteItem,
} from './command-palette-model.ts';
import type { NavEntry } from './workspace-nav.ts';

interface CommandPaletteProps {
  available: ReadonlySet<NavEntry>;
  currentPage: NavEntry;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onOpenKillSwitch?: () => void;
}

function hasOtherOpenDialog(self: HTMLDialogElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const dialogs = document.querySelectorAll('dialog[open]');
  for (const node of dialogs) {
    if (node !== self) return true;
  }
  return false;
}

export const CommandPalette = memo(function CommandPalette({
  available,
  currentPage,
  open,
  onOpenChange,
  onOpenKillSwitch,
}: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const focusRafRef = useRef<number | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const cancelFocusRaf = useCallback(() => {
    if (focusRafRef.current !== null) {
      cancelAnimationFrame(focusRafRef.current);
      focusRafRef.current = null;
    }
  }, []);

  useEffect(() => cancelFocusRaf, [cancelFocusRaf]);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const allItems = useMemo(
    () => buildCommandItems(available, { hasKillSwitch: Boolean(onOpenKillSwitch), currentPage }),
    [available, onOpenKillSwitch, currentPage],
  );
  const matches = useMemo(() => filterCommandItems(allItems, query), [allItems, query]);
  const safeIndex = matches.length === 0 ? -1 : Math.min(activeIndex, matches.length - 1);
  const activeItem = safeIndex >= 0 ? matches[safeIndex]! : null;

  const closePalette = useCallback((restoreFocus: boolean) => {
    cancelFocusRaf();
    const dlg = dialogRef.current;
    if (dlg?.open) dlg.close();
    onOpenChange(false);
    if (restoreFocus && openerRef.current && typeof openerRef.current.focus === 'function') {
      const target = openerRef.current;
      openerRef.current = null;
      focusRafRef.current = requestAnimationFrame(() => {
        focusRafRef.current = null;
        if (!openRef.current) target.focus({ preventScroll: true });
      });
    } else {
      openerRef.current = null;
    }
  }, [cancelFocusRaf, onOpenChange]);

  const executeItem = useCallback((item: CommandPaletteItem) => {
    closePalette(false);
    if (item.kind === 'action' && item.action === 'kill-switch') {
      onOpenKillSwitch?.();
      return;
    }
    if (item.href) {
      if (window.location.hash !== item.href) window.location.hash = item.href;
    }
  }, [closePalette, onOpenKillSwitch]);

  // 全局快捷键：Ctrl+K / Meta+K 开关面板，非输入态 / 快速打开。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'k') {
        if (hasOtherOpenDialog(dialogRef.current)) return;
        if (!openRef.current && isEditableTarget(event.target)) return;
        event.preventDefault();
        if (openRef.current) {
          closePalette(true);
        } else {
          openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          onOpenChange(true);
        }
        return;
      }
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !openRef.current) {
        if (isEditableTarget(event.target) || hasOtherOpenDialog(dialogRef.current)) return;
        event.preventDefault();
        openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        onOpenChange(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closePalette, onOpenChange]);

  // 同步原生 <dialog> 的 showModal / close 生命周期与焦点
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      cancelFocusRaf();
      setQuery('');
      setActiveIndex(0);
      if (!openerRef.current && document.activeElement instanceof HTMLElement) {
        openerRef.current = document.activeElement;
      }
      if (!dlg.open) dlg.showModal();
      focusRafRef.current = requestAnimationFrame(() => {
        focusRafRef.current = null;
        inputRef.current?.focus();
      });
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open, cancelFocusRaf]);

  // 路由切换时确保关闭
  useEffect(() => {
    if (!open) return;
    const onHash = () => closePalette(false);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [open, closePalette]);

  // #85 P2-4：键盘导航时保持当前高亮项处于列表可见视口内
  useEffect(() => {
    if (!open || !activeItem) return;
    const node = document.getElementById(`cmd-opt-${activeItem.id}`);
    node?.scrollIntoView({ block: 'nearest' });
  }, [open, activeItem]);

  function handleInputKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (matches.length > 0) setActiveIndex(prev => (prev + 1) % matches.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length > 0) setActiveIndex(prev => (prev - 1 + matches.length) % matches.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      if (matches.length > 0) setActiveIndex(matches.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeItem) executeItem(activeItem);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closePalette(true);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="tp-dialog cmd-dialog"
      aria-label="全局快捷命令面板"
      data-command-palette=""
      onCancel={event => {
        event.preventDefault();
        closePalette(true);
      }}
      onClick={event => {
        if (event.target === dialogRef.current) closePalette(true);
      }}
    >
      <div className="cmd-head">
        <Search size={16} className="cmd-search-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          enterKeyHint="go"
          className="cmd-input"
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={handleInputKeyDown}
          placeholder="搜索页面、策略、品种或动作（如 crossex / 原油 / 急停）…"
          aria-label="搜索命令或页面"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls="cmd-palette-list"
          aria-activedescendant={activeItem ? `cmd-opt-${activeItem.id}` : undefined}
          autoComplete="off"
          spellCheck={false}
        />
        {query ? (
          <button
            type="button"
            className="cmd-clear"
            aria-label="清空搜索词"
            onClick={() => {
              setQuery('');
              setActiveIndex(0);
              inputRef.current?.focus();
            }}
          >
            <X size={14} aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          className="cmd-close"
          aria-label="关闭命令面板"
          onClick={() => closePalette(true)}
        >
          <kbd>ESC</kbd>
        </button>
      </div>

      <ul
        id="cmd-palette-list"
        className="cmd-list"
        role="listbox"
        aria-label="匹配结果"
      >
        {matches.length === 0 ? (
          <li className="cmd-empty" role="status">未找到匹配「{query}」的页面或动作</li>
        ) : (
          matches.map((item, idx) => {
            const active = idx === safeIndex;
            return (
              <li
                key={item.id}
                id={`cmd-opt-${item.id}`}
                role="option"
                aria-selected={active}
                className={`cmd-item${active ? ' is-active' : ''}${item.kind === 'action' ? ' is-danger' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => executeItem(item)}
              >
                <div className="cmd-item-main">
                  <span className="cmd-item-title">
                    {item.kind === 'action' ? <OctagonAlert size={14} aria-hidden="true" /> : null}
                    {item.title}
                  </span>
                  <span className="cmd-item-sub">{item.subtitle}</span>
                </div>
                <div className="cmd-item-meta">
                  {item.badge ? (
                    <span className={`cmd-badge${item.kind === 'action' ? ' danger' : ''}`}>{item.badge}</span>
                  ) : null}
                  <span className="cmd-ws">{item.workspaceLabel}</span>
                </div>
              </li>
            );
          })
        )}
      </ul>

      <footer className="cmd-foot" aria-live="polite">
        <span className="cmd-preview">
          {activeItem
            ? activeItem.kind === 'action'
              ? `预览动作：${activeItem.title}（需二次确认）`
              : `预览跳转：${activeItem.workspaceLabel} / ${activeItem.title}（${activeItem.href}）`
            : '输入关键字筛选工作台入口'}
        </span>
        <span className="cmd-hints" aria-hidden="true">
          <kbd>↑↓</kbd> 选择 · <kbd><CornerDownLeft size={11} /> Enter</kbd> 执行
        </span>
      </footer>
    </dialog>
  );
});

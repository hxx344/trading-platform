// A lazily loaded module that fails to load (the service was upgraded while the page was open, so the old chunk is gone, or the
// network dropped) would otherwise unmount the whole page. This keeps the failure in place with a reload button.
import { Component, type ReactNode } from 'react';
import { StatePanel } from './StateViews.tsx';

export class LazyBoundary extends Component<
  { what: string; className?: string; onDismiss?: () => void; dismissLabel?: string; fallback?: ReactNode; children: ReactNode },
  { failed: boolean; chunkError: boolean }
> {
  state = { failed: false, chunkError: false };
  static getDerivedStateFromError(error: unknown) {
    const msg = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '');
    const chunkError = /ChunkLoad|dynamically imported module|Importing a module script failed|Failed to fetch/i.test(msg);
    return { failed: true, chunkError };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    const panel = (
      <StatePanel
        kind="error"
        title={`${this.props.what}加载失败`}
        detail={this.state.chunkError
          ? '页面分包拉取失败，可能是网络中断或服务刚完成版本升级，请刷新页面重新载入。'
          : '组件加载或渲染时发生异常，请重试当前区块或刷新页面重新载入最新资源。'}
      >
        <div className="toolbar">
          <button type="button" className="button primary" onClick={() => window.location.reload()}>刷新页面</button>
          {this.props.onDismiss ? (
            <button type="button" className="button secondary" onClick={this.props.onDismiss}>{this.props.dismissLabel ?? '取消'}</button>
          ) : (
            <button type="button" className="button secondary" onClick={() => this.setState({ failed: false, chunkError: false })}>重试</button>
          )}
        </div>
      </StatePanel>
    );
    return this.props.className ? <div className={this.props.className}>{panel}</div> : panel;
  }
}

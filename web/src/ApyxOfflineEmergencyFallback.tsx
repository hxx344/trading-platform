// 静态保底离线冷钱包应急恢复入口（#85 P1-1）：
// 当 ApyxVaultOwnerPanel / ApyxLoopVaultPanel 懒分包在服务宕机、401 过期或版本切换后无法加载时，
// 仍在本地展示固定金库身份并提供标准 pause() 紧急锁定 calldata（0x8456cb59）与 Safe Transaction Builder JSON 导出。
import { Copy, Download, RefreshCw, ShieldAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { copyTextSafe, downloadJsonFile } from './apyx-browser-utils.ts';
import { buildSafeTxBuilderJson, shortHex } from './apyx-exec-form.ts';
import type { FlashLoopVaultBinding } from './apyx-flash-loop-binding.ts';
import type { VaultBinding } from './apyx-vault-binding.ts';
import { Callout } from './StateViews.tsx';

// keccak256("pause()").slice(0, 10)
const PAUSE_CALLDATA = '0x8456cb59' as const;

type FallbackProps =
  | { kind: 'cow'; binding: VaultBinding }
  | { kind: 'loop'; binding: FlashLoopVaultBinding };

export function ApyxOfflineEmergencyFallback(props: FallbackProps) {
  const { kind, binding } = props;
  const title = kind === 'cow' ? 'CoW 金库 · 最小离线应急恢复入口' : '循环贷金库 · 最小离线应急恢复入口';
  const [copiedTag, setCopiedTag] = useState<string | null>(null);
  const [dlError, setDlError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const copyTag = async (tag: string, value: string) => {
    const ok = await copyTextSafe(value);
    setCopiedTag(ok ? tag : `${tag}-fail`);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setCopiedTag(cur => (cur === tag || cur === `${tag}-fail` ? null : cur));
    }, 2_500);
  };

  const exportPauseSafeJson = () => {
    const built = buildSafeTxBuilderJson({
      action: 'pause',
      to: binding.vaultAddress,
      value: '0',
      data: PAUSE_CALLDATA,
      method: 'pause()',
      description: kind === 'cow' ? '离线应急暂停 CoW 代理金库全部签单' : '离线应急暂停循环贷金库 Operator 开平仓',
      warnings: ['由浏览器本地固定身份生成的离线应急暂停交易，请核对目标金库地址后由 Owner 冷钱包签名执行'],
    });
    if (!built.ok) {
      setDlError(built.error);
      return;
    }
    if (!downloadJsonFile(built.filename, built.json)) {
      setDlError('浏览器阻止了下载，请检查下载权限或改用下方复制 Calldata');
      return;
    }
    setDlError(null);
  };

  return <section className="panel apyx-panel" data-apyx-offline-fallback={kind} role="region" aria-label={title}>
    <div className="panel-head">
      <div>
        <h2><ShieldAlert size={16} aria-hidden="true" /> {title}</h2>
        <p className="panel-sub">完整应急控制台分包暂不可达（服务宕机、会话过期或版本刚切换）；以下信息完全来自本机固定金库身份，可直接用 Safe 或冷钱包紧急调用 <code>pause()</code>。</p>
      </div>
    </div>
    <div className="apyx-stack">
      <Callout tone="warning">
        请务必核对下方本机固定金库地址（<code>{shortHex(binding.vaultAddress, 10, 8)}</code>）与 Owner（<code>{shortHex(binding.owner, 10, 8)}</code>）一致后再向主网（chainId 1）发送紧急暂停交易；服务恢复后刷新页面即可重新载入完整冷钱包提资与撤权操作台。
      </Callout>
      {dlError ? <Callout tone="error">{dlError}</Callout> : null}
      <dl className="apyx-mini-kv">
        <div><dt>金库地址（Vault）</dt><dd className="mono">{binding.vaultAddress}</dd></div>
        <div><dt>冷钱包 Owner</dt><dd className="mono">{binding.owner}</dd></div>
        <div><dt>热钱包 Operator</dt><dd className="mono">{binding.operator}</dd></div>
        <div><dt>预期代码指纹（codeHash）</dt><dd className="mono">{binding.expectedCodeHash}</dd></div>
        {kind === 'cow' ? (
          <div><dt>EIP-712 域</dt><dd className="mono">{props.binding.domainName} / {props.binding.domainVersion}</dd></div>
        ) : (
          <div><dt>Morpho Market ID</dt><dd className="mono">{props.binding.marketId}</dd></div>
        )}
        <div><dt>紧急暂停 Calldata（pause()）</dt><dd className="mono">{PAUSE_CALLDATA}</dd></div>
      </dl>
      <div className="apyx-btn-row">
        <button type="button" className="button primary" onClick={exportPauseSafeJson}>
          <Download size={14} aria-hidden="true" /> 导出 Safe 紧急暂停 JSON（pause）
        </button>
        <button type="button" className="button secondary" onClick={() => void copyTag('vault', binding.vaultAddress)}>
          <Copy size={14} aria-hidden="true" /> {copiedTag === 'vault' ? '已复制金库地址' : '复制金库地址'}
        </button>
        <button type="button" className="button secondary" onClick={() => void copyTag('calldata', PAUSE_CALLDATA)}>
          <Copy size={14} aria-hidden="true" /> {copiedTag === 'calldata' ? '已复制 pause() Calldata' : '复制 pause() Calldata'}
        </button>
        <button type="button" className="button secondary" onClick={() => window.location.reload()}>
          <RefreshCw size={14} aria-hidden="true" /> 刷新页面重连
        </button>
      </div>
    </div>
  </section>;
}

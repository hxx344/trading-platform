// 轻量级静态导入的部署内存备份面板（#85 P1-1）：
// 独立于懒加载的 ApyxVaultDeployPanel，在 401/离线分支中永不因 chunk 拉取失败卸载 ApyxPage 丢失内存热私钥与 profile.json。
import { Copy, Download, Eye, EyeOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { copyTextSafe, downloadJsonFile } from './apyx-browser-utils.ts';
import {
  readStoredPendingVaultDeploy,
  type DeploySessionMemory,
  type VaultDeployKind,
} from './apyx-deploy-types.ts';
import { shortHex } from './apyx-flash-loop-storage.ts';
import { Callout } from './StateViews.tsx';

const KIND_LABEL: Record<VaultDeployKind, string> = { cow: 'CoW 金库', loop: '循环贷金库' };

export function ApyxDeployMemoryBackup({
  kind,
  session,
  onRetryRefresh,
}: {
  kind: VaultDeployKind;
  session: DeploySessionMemory;
  onRetryRefresh?: () => void;
}) {
  const [copiedTag, setCopiedTag] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [dlError, setDlError] = useState<string | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopyTag = async (tag: string, text: string) => {
    const ok = await copyTextSafe(text);
    setCopiedTag(ok ? tag : `${tag}-fail`);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopiedTag(cur => (cur === tag || cur === `${tag}-fail` ? null : cur));
    }, 2_500);
  };

  const [fallbackDerived, setFallbackDerived] = useState<string | null>(null);
  useEffect(() => {
    if (!session.operatorPrivateKey || session.operatorAddress !== undefined) {
      setFallbackDerived(null);
      return;
    }
    let alive = true;
    void import('./apyx-vault-deploy.ts')
      .then(m => { if (alive) setFallbackDerived(m.operatorAddressFromPrivateKey(session.operatorPrivateKey)); })
      .catch(() => {});
    return () => { alive = false; };
  }, [session.operatorPrivateKey, session.operatorAddress]);

  const pending = readStoredPendingVaultDeploy(kind);
  const deployed = session.lastDeployed;
  const derived = session.operatorAddress !== undefined ? session.operatorAddress : fallbackDerived;
  const hasRelevantMemory = Boolean(deployed || (pending && derived && derived === pending.plan.operator));
  if (!hasRelevantMemory) return null;

  const vaultAddr = deployed?.result.vaultAddress ?? pending?.predictedAddress ?? '';
  const operatorAddr = deployed?.result.operator ?? pending?.plan.operator ?? derived ?? '';
  const keyMatches = Boolean(derived && operatorAddr && derived === operatorAddr.toLowerCase());
  const profileFile = deployed?.profileFile ?? session.autoBind.profileFile ?? null;

  return <section className="panel apyx-panel" data-apyx-memory-backup={kind}>
    <div className="panel-head">
      <div>
        <h2>{KIND_LABEL[kind]} · 本页内存备份与续期恢复</h2>
        <p className="panel-sub">以下信息仅来自当前标签页内存（不含服务端数据，未写入本地存储）；请勿直接刷新页面。</p>
      </div>
    </div>
    <div className="apyx-stack">
      <Callout tone="warning">
        登录会话已失效或服务暂不可达，但刚部署的{KIND_LABEL[kind]}（{vaultAddr ? shortHex(vaultAddr, 10, 8) : '待核对'}）与专用热钱包（{operatorAddr ? shortHex(operatorAddr, 8, 6) : '—'}）已完整暂存在当前页面内存。请先备份热私钥并下载 <code>profile.json</code>，再在新标签页重新登录后点击「重新连接并继续绑定」。
      </Callout>
      {dlError ? <Callout tone="error">{dlError}</Callout> : null}
      <div className="apyx-btn-row">
        {keyMatches && session.operatorPrivateKey ? (
          <button type="button" className="button secondary" onClick={() => setShowKey(v => !v)}>
            {showKey ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />} {showKey ? '隐藏私钥' : '备份私钥'}
          </button>
        ) : null}
        {profileFile ? (
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              if (!downloadJsonFile(profileFile.filename, profileFile.content)) {
                setDlError('浏览器阻止了下载，请检查下载权限');
              } else {
                setDlError(null);
              }
            }}
          >
            <Download size={14} aria-hidden="true" /> 下载 profile.json
          </button>
        ) : null}
        {onRetryRefresh ? (
          <button type="button" className="button primary" onClick={onRetryRefresh}>
            重新连接并继续绑定
          </button>
        ) : null}
      </div>
      {showKey && keyMatches && session.operatorPrivateKey ? (
        <div className="apyx-stack">
          <pre className="apyx-code-block">{session.operatorPrivateKey}</pre>
          <div className="apyx-btn-row">
            <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyTag('mem-pk', session.operatorPrivateKey)}>
              <Copy size={12} aria-hidden="true" /> {copiedTag === 'mem-pk' ? '已复制私钥' : '复制私钥备份'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  </section>;
}

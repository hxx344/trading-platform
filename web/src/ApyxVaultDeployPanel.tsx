// 页面一键部署金库与部署绑定指南（docs/apyx.md §14），CoW 金库与循环贷金库共用；经 React.lazy 动态加载。
// 冷钱包签名并付 Gas，服务端全程不参与；编译产物只在浏览器内存使用。
import { ChevronDown, Download, ExternalLink, LoaderCircle, Rocket, Upload, Wallet } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { computeAddress } from 'ethers/transaction';
import { FLASH_LOOP_MARKETS, type FlashLoopMarketKey } from '../../src/apyx/flash-loop-types.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { downloadJsonFile } from './apyx-browser-utils.ts';
import {
  DEFAULT_VAULT_V3_GUARD_DRAFT, etherscanTxUrl, shortHex, validateVaultGuardDraft, type VaultGuardDraft,
} from './apyx-exec-form.ts';
import {
  DEFAULT_FLASH_LOOP_GUARD_DRAFT, validateFlashLoopGuardDraft, type FlashLoopGuardDraft,
} from './apyx-flash-loop-form.ts';
import { readFlashLoopBinding } from './apyx-flash-loop-binding.ts';
import { readVaultBinding } from './apyx-vault-binding.ts';
import { useBrowserWalletSession, type ApyxNotice } from './apyx-vault-shared.tsx';
import {
  LOOP_DEPLOY_ROUTERS, VAULT_ARTIFACT_MAX_BYTES, VAULT_DEPLOY_CONTRACT_NAME,
  buildCowDeployPlan, buildDeployedProfile, buildLoopDeployPlan, clearPendingVaultDeploy,
  parseVaultArtifact, predictDeployAddress, probeVaultDeploy, readPendingVaultDeploy, savePendingVaultDeploy, stripPlanData,
  type LoopDeployRouterId, type PendingVaultDeploy, type VaultArtifact, type VaultDeployKind, type VaultDeployPlan,
} from './apyx-vault-deploy.ts';
import {
  chainIdLabel, fetchBrowserTxReceiptOnce, formatBrowserWalletError, readBrowserCode, readBrowserLatestNonce, readBrowserPendingNonce,
  readBrowserTxSenderNonce, sendBrowserDeployTx, switchToEthereumMainnet, type Eip1193Provider,
} from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

export interface DeployedVaultResult {
  kind: VaultDeployKind;
  vaultAddress: string;
  expectedCodeHash: string;
  owner: string;
  operator: string;
  domainName?: string;
  domainVersion?: string;
  marketId?: string;
}

export interface ApyxVaultDeployPanelProps {
  kind: VaultDeployKind;
  /** 下方绑定表单里已填的 Operator 私钥（只在本机内存推导地址，不保存、不发送）。 */
  operatorPrivateKey: string;
  disabled?: boolean;
  /** 两个模块已知的 Operator 地址（服务端状态里的 Operator 等），部署时一律拒绝作发送方或 Owner（L207）。 */
  knownOperators?: readonly (string | null | undefined)[];
  onDeployed: (result: DeployedVaultResult) => void;
}

const KIND_LABEL: Record<VaultDeployKind, string> = { cow: 'CoW 金库', loop: '循环贷金库' };

function operatorFromKey(key: string): string | null {
  const clean = key.trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(clean)) return null;
  try { return computeAddress(clean.startsWith('0x') ? clean : `0x${clean}`).toLowerCase(); } catch { return null; }
}

function isUserRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  return Number(err.code) === 4001 || (typeof err.message === 'string' && /user rejected|user denied|rejected the request/i.test(err.message));
}

/** 本机绑定记录里两个模块的 Operator（本机 pin 可信）与父组件传入的已知 Operator。 */
function collectKnownOperators(extra: readonly (string | null | undefined)[]): { cow: string[]; loop: string[]; all: string[] } {
  const norm = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) && !/^0x0{40}$/.test(v.trim()) ? v.trim().toLowerCase() : null);
  const cow = [norm(readVaultBinding()?.operator)].filter((v): v is string => v !== null);
  const loop = [norm(readFlashLoopBinding()?.operator)].filter((v): v is string => v !== null);
  const all = [...new Set([...cow, ...loop, ...extra.map(norm).filter((v): v is string => v !== null)])];
  return { cow, loop, all };
}

function isSameRecord(a: PendingVaultDeploy | null, b: PendingVaultDeploy): boolean {
  return a !== null && a.startedAt === b.startedAt && a.from === b.from && a.nonce === b.nonce && a.kind === b.kind;
}

function resultFromPlan(plan: PendingVaultDeploy['plan'], vaultAddress: string, expectedCodeHash: string): DeployedVaultResult {
  return {
    kind: plan.kind,
    vaultAddress,
    expectedCodeHash,
    owner: plan.owner,
    operator: plan.operator,
    ...(plan.kind === 'cow' ? { domainName: plan.domainName, domainVersion: plan.domainVersion } : { marketId: plan.marketId }),
  };
}

export function ApyxVaultDeployGuide({ kind }: { kind: VaultDeployKind }) {
  return <details className="apyx-details">
    <summary><ChevronDown size={14} aria-hidden="true" />部署与绑定指南（CoW 金库与循环贷金库通用）</summary>
    <div className="apyx-details-body">
      <p>两个金库是两份独立合约，各部署一次、各绑定一次。它们可以共用一个冷钱包当 Owner，但必须使用两把不同的 Operator 热钱包。</p>
      <ol className="apyx-guide-steps">
        <li><strong>准备钱包</strong>：浏览器装好冷钱包插件（Owner，持有少量 ETH 付部署 Gas，约 0.01–0.03 ETH），另准备两把全新的 Operator 热私钥（CoW 一把、循环贷一把），不要与其他模块共用。</li>
        <li><strong>取编译产物</strong>：在私有合约仓 <code>hxx344/vault-contracts</code> 的 <code>artifacts/</code> 目录找到 <code>{VAULT_DEPLOY_CONTRACT_NAME[kind]}.json</code>（另一个金库用另一份产物）。页面只在浏览器内存读取，不上传服务器。</li>
        <li><strong>一键部署</strong>：在上方面板选择产物、连接冷钱包。Owner 默认就是冷钱包，也可以改成 Safe 地址。先把 Operator 私钥填进下方绑定表单，Operator 地址会自动推导；也可以只填 Operator 地址。核对护栏参数后，点「用冷钱包部署」并在钱包里确认。</li>
        <li><strong>等待核验</strong>：页面等上链后，会核对合约地址与链上代码指纹，通过后自动填好下方绑定表单，并可下载 <code>profile.json</code> 留存。刷新页面或在钱包里加速交易都不影响结果，回到这里点「核对部署结果」即可。</li>
        <li><strong>绑定</strong>：确认下方 Operator 私钥无误，点绑定按钮。服务器会独立核验链上 Owner、Operator、协议地址与市场参数。</li>
        <li><strong>授权与入金</strong>：绑定后在 Owner 操作台用冷钱包授权或入金。CoW 金库授权 CoW Relayer 与 Kyber DSLO；循环贷金库注入本金。再给 Operator 热钱包转少量 ETH 作 Gas。</li>
        <li><strong>另一个金库</strong>：切到另一个页签（「热钱包与授权」或「循环贷」）重复以上步骤，记得换用另一把 Operator 私钥。</li>
      </ol>
      <p>也可以继续在私有仓用命令行离线部署，再从上方导入 <code>profile.json</code>，两条路径结果相同。</p>
    </div>
  </details>;
}

export default function ApyxVaultDeployPanel({ kind, operatorPrivateKey, disabled = false, knownOperators = [], onDeployed }: ApyxVaultDeployPanelProps) {
  const dialog = useDialogGuard();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => { busyRef.current = next; setBusy(next); };
  const [notice, setNotice] = useState<ApyxNotice | null>(null);
  const session = useBrowserWalletSession({
    busyRef, setBusySync, setNotice,
    connectErrorFallback: '连接冷钱包失败', switchSuccessText: '已切换到以太坊主网',
  });
  const { wallets, selectedWalletId, setSelectedWalletId, activeWallet, walletConn, handleConnectWallet } = session;

  const [artifact, setArtifact] = useState<VaultArtifact | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [ownerInput, setOwnerInput] = useState('');
  const [ownerTouched, setOwnerTouched] = useState(false);
  const [operatorInput, setOperatorInput] = useState('');
  const derivedOperator = operatorFromKey(operatorPrivateKey);
  const operatorAddr = operatorInput.trim() || derivedOperator || '';

  const [domainName, setDomainName] = useState('Vault');
  const [domainVersion, setDomainVersion] = useState('1');
  const [enableKyber, setEnableKyber] = useState(true);
  const [enableApyUsd, setEnableApyUsd] = useState(true);
  const [cowGuard, setCowGuard] = useState<VaultGuardDraft>({ ...DEFAULT_VAULT_V3_GUARD_DRAFT });
  const [market, setMarket] = useState<FlashLoopMarketKey>('apyusd-usdc');
  const [routers, setRouters] = useState<LoopDeployRouterId[]>(LOOP_DEPLOY_ROUTERS.filter(r => r.defaultOn).map(r => r.id));
  const [loopGuard, setLoopGuard] = useState<FlashLoopGuardDraft>({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT });

  const [pending, setPending] = useState<PendingVaultDeploy | null>(() => readPendingVaultDeploy(kind));
  const [deployed, setDeployed] = useState<{ result: DeployedVaultResult; profile: Record<string, unknown> } | null>(null);

  useEffect(() => {
    if (!ownerTouched && walletConn?.address) setOwnerInput(walletConn.address);
  }, [walletConn?.address, ownerTouched]);

  const onArtifactFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > VAULT_ARTIFACT_MAX_BYTES) { setNotice({ tone: 'error', text: '编译产物文件过大（上限 512 KB）' }); return; }
    let text: string;
    try { text = await file.text(); } catch { setNotice({ tone: 'error', text: '读取本地编译产物失败' }); return; }
    const parsed = parseVaultArtifact(text, kind);
    if (!parsed.ok) { setArtifact(null); setNotice({ tone: 'error', text: parsed.error }); return; }
    setArtifact(parsed.artifact);
    setNotice({ tone: 'info', text: `已载入 ${parsed.artifact.name}（运行码 ${parsed.artifact.runtimeBytes.toLocaleString()} B，代码指纹 ${shortHex(parsed.artifact.runtimeCodeHash, 10, 8)}）` });
  };

  const buildPlan = (): { ok: true; plan: VaultDeployPlan; summary: string } | { ok: false; error: string } => {
    if (!artifact) return { ok: false, error: '请先选择编译产物' };
    if (kind === 'cow') {
      const checked = validateVaultGuardDraft({
        ...cowGuard,
        vaultVersion: 3,
        ...(enableApyUsd ? {} : { secondaryMaxBuyPrice: '0', secondaryMinSellPrice: '0', allowSecondarySellOrders: false }),
      });
      if (!checked.ok) return checked;
      const plan = buildCowDeployPlan(artifact, { owner: ownerInput, operator: operatorAddr, domainName, domainVersion, enableKyber, enableApyUsd, guard: checked.guardConfig });
      if (!plan.ok) return plan;
      const g = cowGuard;
      return {
        ok: true,
        plan: plan.value,
        summary: [
          `apxUSD 买价 ≤ ${g.maxBuyPrice}，卖价 ≥ ${g.minSellPrice}，${g.allowSellOrders ? '允许' : '禁止'}卖单，有效期 ≤ ${g.maxOrderDuration} 秒`,
          enableApyUsd ? `apyUSD 买价 ≤ ${g.secondaryMaxBuyPrice}，卖价 ≥ ${g.secondaryMinSellPrice}，${g.allowSecondarySellOrders ? '允许' : '禁止'}卖单` : '不启用 apyUSD 副标的',
          enableKyber ? `启用 Kyber DSLO，协议费上限 ${g.maxProtocolFeeUnits} units` : '不启用 Kyber DSLO',
          `EIP-712 域：${domainName.trim()} / ${domainVersion.trim()}`,
        ].join('\n'),
      };
    }
    const spec = FLASH_LOOP_MARKETS[market];
    const checked = validateFlashLoopGuardDraft(loopGuard, spec.lltv18, spec.loanDecimals);
    if (!checked.ok) return checked;
    const plan = buildLoopDeployPlan(artifact, { owner: ownerInput, operator: operatorAddr, market, routers, guard: checked.guardConfig });
    if (!plan.ok) return plan;
    const g = loopGuard;
    return {
      ok: true,
      plan: plan.value,
      summary: [
        `市场：${spec.label}（LLTV ${spec.lltvBps / 100}%）`,
        `路由：${LOOP_DEPLOY_ROUTERS.filter(r => routers.includes(r.id)).map(r => r.label).join('、')}`,
        `买价 ≤ ${g.maxBuyPrice}，卖价 ≥ ${g.minSellPrice}，紧急卖价 ≥ ${g.emergencyMinSellPrice}`,
        `LTV 硬顶 ${g.maxLtvBps} bps，紧急 LTV ${g.emergencyLtvBps} bps，总债务 ≤ ${g.maxTotalDebt} ${spec.loanSymbol}`,
        `热钱包平仓：${g.allowOperatorDeLoop ? '开' : '关'}`,
      ].join('\n'),
    };
  };

  const ensureMainnet = async (provider: Eip1193Provider) => {
    const chain = await provider.request({ method: 'eth_chainId' });
    if (typeof chain === 'string' && chain.toLowerCase() === '0x1') return;
    await switchToEthereumMainnet(provider);
  };

  const persistRecord = (record: PendingVaultDeploy) => {
    savePendingVaultDeploy(record);
    setPending(record);
  };

  const finishDeployed = (record: PendingVaultDeploy) => {
    const address = record.predictedAddress;
    const result = resultFromPlan(record.plan, address, record.expectedCodeHash);
    const profile = buildDeployedProfile(record.plan, address, record.expectedCodeHash);
    clearPendingVaultDeploy(kind);
    setPending(null);
    setDeployed({ result, profile });
    onDeployed(result);
    setNotice({ tone: 'info', text: `部署成功：${KIND_LABEL[kind]}地址 ${address}，链上代码指纹已核对。下方绑定表单已自动填好，请核对 Operator 私钥后点绑定。` });
  };

  /** 轮询核对在途部署；只有链上确定的结果才进入终态，读不到一律视为「仍在等待」（L039/L092/L093）。 */
  const checkPending = async (initial: PendingVaultDeploy, provider: Eip1193Provider, waitMs: number) => {
    let record = initial;
    let nonceConsumedOnce = false;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const probe = await probeVaultDeploy(record, {
        receipt: txHash => fetchBrowserTxReceiptOnce(provider, txHash),
        txSenderNonce: txHash => readBrowserTxSenderNonce(provider, txHash),
        code: address => readBrowserCode(provider, address),
        latestNonce: address => readBrowserLatestNonce(provider, address),
      });
      if (!dialog.isAlive()) return;
      if (probe.kind === 'deployed') { finishDeployed(probe.record); return; }
      if (probe.kind === 'reverted') {
        setNotice({ tone: 'error', text: '部署交易在链上执行失败（reverted），参数可能不满足合约约束。请清除记录后核对参数重试。' });
        return;
      }
      if (probe.kind === 'address-mismatch') {
        setNotice({ tone: 'error', text: `回执中的合约地址（${probe.contractAddress ?? '空'}）与冷钱包这笔交易的 nonce 推算结果不一致，已停止自动填表。请到 Etherscan 核对后再清除这条部署记录。` });
        return;
      }
      if (probe.record !== record) { record = probe.record; persistRecord(record); }
      if (probe.kind === 'code-mismatch') {
        setNotice({ tone: 'error', text: `地址 ${record.predictedAddress} 上的代码与编译产物指纹不一致，已停止自动填表。请到 Etherscan 核对后再清除这条部署记录。` });
        return;
      }
      if (probe.kind === 'nonce-consumed') {
        if (nonceConsumedOnce) {
          setNotice(probe.verified ? {
            tone: 'error',
            text: `冷钱包 nonce ${record.nonce} 已被其他交易占用，预测地址上没有合约：这笔部署没有上链（可能在钱包里被取消）。请到 Etherscan 查看冷钱包 ${record.from} 的交易，确认没有新合约后再清除记录、重新部署。`,
          } : {
            tone: 'warning',
            text: `无法确认部署结果：按发送前预估的 nonce ${record.nonce} 推算的地址上没有合约，但该 nonce 已被使用，钱包可能改用了别的 nonce。请到 Etherscan 查看冷钱包 ${record.from} 的交易：若有新合约，按其地址手动绑定；确认没有后再清除记录。`,
          });
          return;
        }
        // 隔一轮复读仍如此才判终态，排除节点读数不一致
        nonceConsumedOnce = true;
      } else {
        nonceConsumedOnce = false;
        if (Date.now() >= deadline) {
          setNotice({
            tone: 'warning',
            text: probe.kind === 'waiting' && probe.receiptConfirmed
              ? '部署交易已成功上链，但钱包节点暂时读不到合约代码。稍后点「核对部署结果」，请勿重复部署。'
              : record.txHash
              ? '部署交易尚未确认，可能仍在打包。稍后点「核对部署结果」，或到 Etherscan 查看。'
              : '钱包没有返回交易哈希，部署结果未知。请勿重复部署：先在钱包里查看是否已发出，稍后点「核对部署结果」。',
          });
          return;
        }
      }
      await new Promise(resolve => window.setTimeout(resolve, 4_000));
      if (!dialog.isAlive()) return;
    }
  };

  const handleDeploy = async () => {
    if (busyRef.current || !activeWallet) return;
    const existing = readPendingVaultDeploy(kind);
    if (pending || existing) {
      if (existing) setPending(existing);
      setNotice({ tone: 'error', text: '已有一笔部署待核对，请先核对结果或确认未发生后清除记录，避免重复部署。' });
      return;
    }
    const built = buildPlan();
    if (!built.ok) { setNotice({ tone: 'error', text: built.error }); return; }
    const plan = built.plan;
    const known = collectKnownOperators(knownOperators);
    const otherModuleOperators = kind === 'cow' ? known.loop : known.cow;
    if (known.all.includes(plan.owner)) { setNotice({ tone: 'error', text: 'Owner 不能是平台已知的 Operator 热钱包地址' }); return; }
    if (otherModuleOperators.includes(plan.operator)) {
      setNotice({ tone: 'error', text: `Operator 与${kind === 'cow' ? '循环贷金库' : 'CoW 金库'}已绑定的 Operator 相同，两个金库必须使用不同的 Operator` });
      return;
    }
    setBusySync('deploy');
    setNotice(null);
    const intentBox: { record: PendingVaultDeploy | null } = { record: null };
    try {
      const provider = activeWallet.provider;
      await ensureMainnet(provider);
      const accounts = await provider.request({ method: 'eth_requestAccounts' });
      const from = Array.isArray(accounts) && typeof accounts[0] === 'string' ? accounts[0].toLowerCase() : '';
      if (!from) throw new Error('浏览器钱包未返回账号');
      if (from === plan.operator || known.all.includes(from)) throw new Error('冷热分权拦截：当前钱包地址是 Operator 热钱包，请切换到冷钱包');
      const nonceGuess = await readBrowserPendingNonce(provider, from);
      const ok = await dialog.confirm(
        `用冷钱包 ${shortHex(from, 8, 6)} 部署 ${KIND_LABEL[kind]}？\n\nOwner：${plan.owner}\nOperator：${plan.operator}\n预测地址：${predictDeployAddress(from, nonceGuess)}\n\n${built.summary}\n\n部署后 Owner、Operator 可由冷钱包修改，护栏也可在 Owner 操作台调整。Gas 由冷钱包支付。`,
        { title: `部署 ${KIND_LABEL[kind]}`, confirmLabel: '用冷钱包部署' },
      );
      if (!ok) return;
      if (readPendingVaultDeploy(kind)) throw new Error('已有一笔部署待核对（可能在另一个标签页发出），已停止发送');
      const sent = await sendBrowserDeployTx(provider, {
        expectedFrom: from,
        rejectFrom: [plan.operator, ...known.all],
        data: plan.data,
        // 本地校验全部通过、调用 eth_sendTransaction 之前先落意图记录：之后任何异常都按「结果未知」处理，不提示重试
        onBeforeSend: sender => {
          const record: PendingVaultDeploy = {
            kind, txHash: null, from: sender, nonce: nonceGuess, predictedAddress: predictDeployAddress(sender, nonceGuess),
            expectedCodeHash: artifact!.runtimeCodeHash, startedAt: Date.now(), plan: stripPlanData(plan),
          };
          if (readPendingVaultDeploy(kind)) throw new Error('已有一笔部署待核对（可能在另一个标签页发出），已停止发送');
          savePendingVaultDeploy(record);
          // 读回确认确实是本标签页写入的记录；存储不可用或被并发覆盖时，在发送前中止
          if (!isSameRecord(readPendingVaultDeploy(kind), record)) throw new Error('无法在本机保存部署记录（存储不可用或另一标签页同时部署），已停止发送');
          intentBox.record = record;
          setPending(record);
        },
      });
      const base = intentBox.record;
      if (!base) throw new Error('内部错误：缺少部署意图记录');
      let nonce = nonceGuess;
      for (let i = 0; i < 5; i += 1) {
        const tx = await readBrowserTxSenderNonce(provider, sent.txHash).catch(() => null);
        if (tx && tx.from === sent.from) { nonce = tx.nonce; break; }
        await new Promise(resolve => window.setTimeout(resolve, 1_000));
      }
      const record: PendingVaultDeploy = { ...base, txHash: sent.txHash, from: sent.from, nonce, predictedAddress: predictDeployAddress(sent.from, nonce) };
      persistRecord(record);
      setNotice({ tone: 'info', text: '部署交易已发出，正在等待上链确认…' });
      await checkPending(record, provider, 180_000);
    } catch (error) {
      if (intentBox.record && isUserRejection(error)) {
        // 只删本标签页写入的那条，避免误删另一标签页的在途记录
        if (isSameRecord(readPendingVaultDeploy(kind), intentBox.record)) clearPendingVaultDeploy(kind);
        setPending(readPendingVaultDeploy(kind));
        setNotice({ tone: 'error', text: formatBrowserWalletError(error, '部署失败') });
      } else if (intentBox.record) {
        setNotice({ tone: 'warning', text: `${formatBrowserWalletError(error, '钱包没有返回结果')}。部署交易可能已经发出，请勿重复部署：稍后点「核对部署结果」，或到 Etherscan 查看冷钱包的交易。` });
      } else {
        setNotice({ tone: 'error', text: formatBrowserWalletError(error, '部署失败') });
      }
    } finally {
      setBusySync(null);
    }
  };

  const handleRecheck = async () => {
    if (busyRef.current || !pending || !activeWallet) return;
    setBusySync('recheck');
    setNotice(null);
    try {
      await ensureMainnet(activeWallet.provider);
      await checkPending(pending, activeWallet.provider, 0);
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '核对部署结果失败') });
    } finally {
      setBusySync(null);
    }
  };

  const handleClearPending = async () => {
    if (busyRef.current) return;
    const ok = await dialog.confirm('清除这条部署记录？只删除本机浏览器里的记录，不影响链上交易。', { title: '清除部署记录', confirmLabel: '清除' });
    if (!ok) return;
    clearPendingVaultDeploy(kind);
    setPending(null);
  };

  const cowField = (key: keyof VaultGuardDraft, label: string, id: string) => (
    <div className="apyx-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="text" value={String(cowGuard[key] ?? '')} onChange={e => setCowGuard(prev => ({ ...prev, [key]: e.target.value }))} />
    </div>
  );
  const loopField = (key: keyof FlashLoopGuardDraft, label: string, id: string) => (
    <div className="apyx-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="text" value={String(loopGuard[key])} onChange={e => setLoopGuard(prev => ({ ...prev, [key]: e.target.value }))} />
    </div>
  );
  const loanSymbol = FLASH_LOOP_MARKETS[market].loanSymbol;
  const idp = `vd-${kind}`;
  const locked = disabled || busy !== null;

  return <details className="apyx-details" open={open} onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
    <summary><ChevronDown size={14} aria-hidden="true" /><Rocket size={14} aria-hidden="true" />一键部署新的 {KIND_LABEL[kind]}（冷钱包签名）</summary>
    <div className="apyx-details-body">
      {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
      {pending ? (
        <Callout tone="info">
          <div className="apyx-stack">
            <span>有一笔 {KIND_LABEL[kind]} 部署交易待核对：{pending.txHash ? <a href={etherscanTxUrl(pending.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">{shortHex(pending.txHash, 10, 6)} <ExternalLink size={12} aria-hidden="true" /></a> : <>钱包未返回哈希（冷钱包 <code>{pending.from}</code>，nonce {pending.nonce}）</>}，预测地址 <code>{pending.predictedAddress}</code>。核对完成或确认未发生前不能再次部署。</span>
            <div className="apyx-btn-row">
              <button type="button" className="button secondary" disabled={locked || !activeWallet} onClick={() => void handleRecheck()}>
                {busy === 'recheck' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : null}核对部署结果
              </button>
              <button type="button" className="apyx-seg-btn" disabled={locked} onClick={() => void handleClearPending()}>清除记录</button>
            </div>
          </div>
        </Callout>
      ) : null}
      {deployed ? (
        <div className="apyx-btn-row">
          <span className="apyx-pill ok">已部署 {shortHex(deployed.result.vaultAddress, 10, 8)}</span>
          <button type="button" className="button secondary" onClick={() => onDeployed(deployed.result)}>重新填入绑定表单</button>
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              if (!downloadJsonFile(`profile-${kind}-${deployed.result.vaultAddress.slice(2, 10)}.json`, `${JSON.stringify(deployed.profile, null, 2)}\n`)) {
                setNotice({ tone: 'error', text: '浏览器阻止了下载，请检查下载权限' });
              }
            }}
          >
            <Download size={14} aria-hidden="true" /> 下载 profile.json
          </button>
        </div>
      ) : null}

      <p><strong>1. 选择编译产物</strong>：私有合约仓 <code>artifacts/{VAULT_DEPLOY_CONTRACT_NAME[kind]}.json</code>，只在浏览器内存里读取。</p>
      <div className="apyx-btn-row">
        <input ref={fileRef} type="file" accept=".json,application/json" className="visually-hidden" onChange={e => { void onArtifactFile(e.target.files?.[0]); e.target.value = ''; }} />
        <button type="button" className="button secondary" disabled={locked} onClick={() => fileRef.current?.click()}><Upload size={14} aria-hidden="true" /> 选择 {VAULT_DEPLOY_CONTRACT_NAME[kind]}.json</button>
        {artifact ? <span className="apyx-pill ok">{artifact.name} · {artifact.runtimeBytes.toLocaleString()} B · {shortHex(artifact.runtimeCodeHash, 8, 6)}</span> : <span className="apyx-pill warn">未选择</span>}
      </div>

      <p><strong>2. 连接冷钱包</strong>：部署交易由它签名并付 Gas。</p>
      <div className="apyx-btn-row">
        {wallets.length > 1 ? (
          <select className="apyx-wallet-select" aria-label="选择浏览器钱包" value={selectedWalletId} disabled={locked} onChange={e => setSelectedWalletId(e.target.value)}>
            {wallets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        ) : null}
        {!activeWallet ? <span className="apyx-pill warn">未检测到浏览器钱包插件</span> : walletConn ? <>
          <span className="apyx-pill info">{activeWallet.name} · {shortHex(walletConn.address, 8, 6)}</span>
          <span className={`apyx-pill ${walletConn.isMainnet ? 'ok' : 'warn'}`}>{chainIdLabel(walletConn.chainIdHex)}</span>
        </> : (
          <button type="button" className="button secondary" disabled={locked} onClick={() => void handleConnectWallet()}>
            {busy === 'connect' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Wallet size={14} aria-hidden="true" />} 连接 {activeWallet.name}
          </button>
        )}
      </div>

      <p><strong>3. 核对参数</strong></p>
      <div className="apyx-form-grid">
        <div className="apyx-field apyx-field-span-2">
          <label htmlFor={`${idp}-owner`}>冷钱包 Owner（默认为当前连接的钱包，可改为 Safe）</label>
          <input id={`${idp}-owner`} type="text" value={ownerInput} onChange={e => { setOwnerTouched(true); setOwnerInput(e.target.value); }} placeholder="0x…" />
        </div>
        <div className="apyx-field apyx-field-span-2">
          <label htmlFor={`${idp}-operator`}>Operator 热钱包地址{derivedOperator ? '（已由下方私钥推导，留空即用推导值）' : '（或先在下方填 Operator 私钥自动推导）'}</label>
          <input id={`${idp}-operator`} type="text" value={operatorInput} onChange={e => setOperatorInput(e.target.value)} placeholder={derivedOperator ?? '0x…'} />
        </div>
        {kind === 'cow' ? <>
          <div className="apyx-field">
            <label htmlFor={`${idp}-dn`}>EIP-712 domainName</label>
            <input id={`${idp}-dn`} type="text" value={domainName} onChange={e => setDomainName(e.target.value)} />
          </div>
          <div className="apyx-field">
            <label htmlFor={`${idp}-dv`}>EIP-712 domainVersion</label>
            <input id={`${idp}-dv`} type="text" value={domainVersion} onChange={e => setDomainVersion(e.target.value)} />
          </div>
          {cowField('maxBuyPrice', 'apxUSD 静态最高买价', `${idp}-mb`)}
          {cowField('minSellPrice', 'apxUSD 静态最低卖价', `${idp}-ms`)}
          {cowField('maxOrderDuration', '订单最长有效期（秒，60–600）', `${idp}-dur`)}
          <label className="apyx-check"><input type="checkbox" checked={cowGuard.allowSellOrders} onChange={e => setCowGuard(prev => ({ ...prev, allowSellOrders: e.target.checked }))} /> 允许 apxUSD 卖单</label>
          <label className="apyx-check"><input type="checkbox" checked={enableApyUsd} onChange={e => setEnableApyUsd(e.target.checked)} /> 启用 apyUSD 副标的</label>
          {enableApyUsd ? <>
            {cowField('secondaryMaxBuyPrice', 'apyUSD 静态最高买价', `${idp}-smb`)}
            {cowField('secondaryMinSellPrice', 'apyUSD 静态最低卖价', `${idp}-sms`)}
            <label className="apyx-check"><input type="checkbox" checked={Boolean(cowGuard.allowSecondarySellOrders)} onChange={e => setCowGuard(prev => ({ ...prev, allowSecondarySellOrders: e.target.checked }))} /> 允许 apyUSD 卖单</label>
          </> : null}
          <label className="apyx-check"><input type="checkbox" checked={enableKyber} onChange={e => setEnableKyber(e.target.checked)} /> 启用 Kyber DSLO 通道</label>
          {enableKyber ? cowField('maxProtocolFeeUnits', 'Kyber 最高协议费（units / 100k，100–500）', `${idp}-fee`) : null}
        </> : <>
          <div className="apyx-field">
            <label htmlFor={`${idp}-market`}>Morpho 市场</label>
            <select id={`${idp}-market`} value={market} onChange={e => setMarket(e.target.value as FlashLoopMarketKey)}>
              {Object.values(FLASH_LOOP_MARKETS).map(m => <option key={m.key} value={m.key}>{m.label}（LLTV {m.lltvBps / 100}%）</option>)}
            </select>
          </div>
          {LOOP_DEPLOY_ROUTERS.map(r => (
            <label key={r.id} className="apyx-check">
              <input type="checkbox" checked={routers.includes(r.id)} onChange={e => setRouters(prev => e.target.checked ? [...prev, r.id] : prev.filter(x => x !== r.id))} /> 初始路由 {r.label}
            </label>
          ))}
          {loopField('maxBuyPrice', `静态最高买价（${loanSymbol} / apyUSD）`, `${idp}-mb`)}
          {loopField('minSellPrice', `静态最低卖价（${loanSymbol} / apyUSD）`, `${idp}-ms`)}
          {loopField('emergencyMinSellPrice', '紧急降杠杆最低卖价', `${idp}-ems`)}
          {loopField('maxLtvBps', 'LTV 硬顶（bps）', `${idp}-ltv`)}
          {loopField('emergencyLtvBps', '紧急降杠杆 LTV（bps）', `${idp}-eltv`)}
          {loopField('maxTotalDebt', `总债务硬顶（${loanSymbol}）`, `${idp}-debt`)}
          {loopField('maxDebtIncreasePerTx', `单笔新增债务上限（${loanSymbol}）`, `${idp}-dinc`)}
          {loopField('maxEquityPerTx', `单笔自有本金硬顶（${loanSymbol}）`, `${idp}-eq`)}
          {loopField('maxEquityTopUpPerTx', `单笔平仓补债上限（${loanSymbol}）`, `${idp}-top`)}
          {loopField('maxBribeEth', '单笔条件贿赂硬顶（ETH）', `${idp}-bribe`)}
          <label className="apyx-check"><input type="checkbox" checked={loopGuard.allowOperatorDeLoop} onChange={e => setLoopGuard(prev => ({ ...prev, allowOperatorDeLoop: e.target.checked }))} /> 允许热钱包平仓</label>
        </>}
      </div>
      <p className="apyx-ref-foot">协议、代币与市场地址都取平台内置的主网常量，不可修改。{kind === 'loop' ? '价格护栏请对照当前预言机价格核对后再部署。' : ''}部署后护栏可在 Owner 操作台调整。</p>

      <div className="apyx-btn-row">
        <button type="button" className="button primary" disabled={locked || !artifact || !walletConn || pending !== null} onClick={() => void handleDeploy()}>
          {busy === 'deploy' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Rocket size={14} aria-hidden="true" />} 用冷钱包部署
        </button>
        {pending ? <span className="apyx-ref-foot">先处理上方待核对的部署</span> : !artifact ? <span className="apyx-ref-foot">先选择编译产物</span> : !walletConn ? <span className="apyx-ref-foot">先连接冷钱包</span> : null}
      </div>
    </div>
  </details>;
}

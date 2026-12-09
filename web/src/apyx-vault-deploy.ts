// 页面一键部署金库（docs/apyx.md §14）：编译产物校验、构造参数校验与编码、CREATE 地址预测、在途记录与 profile.json 构造。
// 纯逻辑无 DOM。产物由用户在本机选取、只在浏览器内存使用；公开仓不含任何合约字节码。
import { AbiCoder, Interface, type ParamType } from 'ethers/abi';
import { getCreateAddress } from 'ethers/address';
import { keccak256 } from 'ethers/crypto';
import { computeAddress } from 'ethers/transaction';
import { toUtf8Bytes } from 'ethers/utils';
import {
  APYX_CONTRACTS, COW_CONTRACTS, COW_MAINNET_DOMAIN_SEPARATOR_HEX, KYBER_DSLO_CONTRACTS, KYBER_DSLO_DOMAIN_SEPARATOR_HEX, validEthRpcUrl,
} from '../../src/apyx/contracts.ts';
export { validEthRpcUrl };
import { FLASH_LOOP_CONTRACTS, FLASH_LOOP_MARKETS, type FlashLoopMarketKey } from '../../src/apyx/flash-loop-types.ts';
import type { SerializedVaultGuardConfig } from '../../src/apyx/wallet.ts';
import type { SerializedFlashLoopGuardConfig } from '../../src/apyx/flash-loop-wallet.ts';
import { normalizedApyxAddress } from './apyx-address.ts';
import { generateRandomEthPrivateKey, isValidVaultDomainNameInput, isValidVaultDomainVersionInput } from './apyx-exec-form.ts';

export type VaultDeployKind = 'cow' | 'loop';

export const VAULT_DEPLOY_CONTRACT_NAME: Readonly<Record<VaultDeployKind, 'CowSignerVault' | 'MorphoLoopVault'>> = {
  cow: 'CowSignerVault',
  loop: 'MorphoLoopVault',
};

/** 平台核验所要求的构造函数参数类型（含内层元组）；产物不符即拒绝，防选错文件或旧版本。 */
export const VAULT_DEPLOY_CONSTRUCTOR_TYPES: Readonly<Record<VaultDeployKind, string>> = {
  cow: 'address,address,address,address,bytes32,address,bytes32,address,address,address,address,bytes32,bytes32,(uint256,uint256,uint16,bool,uint256,uint256,bool,uint32)',
  loop: 'address,address,address,(address,address,address,address,uint256),address[],(uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,bool)',
};

export const VAULT_ARTIFACT_MAX_BYTES = 512 * 1024;
const EIP170_RUNTIME_MAX_BYTES = 24_576;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ZERO_BYTES32 = `0x${'0'.repeat(64)}`;
const EMPTY_CODE_HASH = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
const HEX_RE = /^0x(?:[0-9a-f]{2})+$/;

export interface VaultArtifact {
  kind: VaultDeployKind;
  name: string;
  abi: readonly unknown[];
  creation: string;
  runtimeCodeHash: string;
  runtimeBytes: number;
}

function paramTypeString(p: ParamType): string {
  if (p.baseType === 'tuple') return `(${(p.components ?? []).map(paramTypeString).join(',')})`;
  if (p.baseType === 'array' && p.arrayChildren) {
    const len = p.arrayLength === null || p.arrayLength < 0 ? '' : String(p.arrayLength);
    return `${paramTypeString(p.arrayChildren)}[${len}]`;
  }
  return p.type;
}

/** 解析并校验私有仓编译产物 artifacts/<合约>.json（fail-closed）。 */
export function parseVaultArtifact(
  raw: string,
  kind: VaultDeployKind,
): { ok: true; artifact: VaultArtifact } | { ok: false; error: string } {
  if (raw.length > VAULT_ARTIFACT_MAX_BYTES) return { ok: false, error: '编译产物文件过大（上限 512 KB）' };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, error: '编译产物不是合法的 JSON' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: '编译产物根节点须为 JSON 对象' };
  const obj = parsed as Record<string, unknown>;
  const expectedName = VAULT_DEPLOY_CONTRACT_NAME[kind];
  if (obj.name !== expectedName) {
    return { ok: false, error: `选错了产物文件：这里需要 ${expectedName}.json，当前文件是 ${typeof obj.name === 'string' ? obj.name.slice(0, 40) : '未知合约'}` };
  }
  const creation = typeof obj.creation === 'string' ? obj.creation.trim().toLowerCase() : '';
  const runtime = typeof obj.runtime === 'string' ? obj.runtime.trim().toLowerCase() : '';
  if (!HEX_RE.test(creation) || !HEX_RE.test(runtime)) return { ok: false, error: '编译产物的 creation / runtime 不是合法的十六进制字节码' };
  if (!Array.isArray(obj.immutables) || obj.immutables.length !== 0) {
    return { ok: false, error: '编译产物含 immutable 变量，部署后运行码会与代码指纹不一致，平台不支持' };
  }
  const runtimeBytes = (runtime.length - 2) / 2;
  if (runtimeBytes > EIP170_RUNTIME_MAX_BYTES) return { ok: false, error: `运行码 ${runtimeBytes} B 超出 EIP-170 上限 24,576 B` };
  const runtimeCodeHash = keccak256(runtime).toLowerCase();
  const declaredHash = typeof obj.runtimeCodeHash === 'string' ? obj.runtimeCodeHash.trim().toLowerCase() : '';
  if (declaredHash !== runtimeCodeHash) return { ok: false, error: '编译产物的 runtimeCodeHash 与 runtime 实际哈希不一致，文件可能被改动' };
  if (runtimeCodeHash === EMPTY_CODE_HASH) return { ok: false, error: '编译产物运行码为空' };
  if (!creation.slice(2).includes(runtime.slice(2))) {
    return { ok: false, error: '编译产物的 creation 不包含完整 runtime，部署后的代码指纹无法预先确认' };
  }
  if (!Array.isArray(obj.abi)) return { ok: false, error: '编译产物缺少 abi' };
  let iface: Interface;
  try { iface = new Interface(obj.abi as never[]); } catch { return { ok: false, error: '编译产物的 abi 无法解析' }; }
  const ctorTypes = iface.deploy.inputs.map(paramTypeString).join(',');
  if (ctorTypes !== VAULT_DEPLOY_CONSTRUCTOR_TYPES[kind]) {
    return { ok: false, error: `编译产物的构造函数参数与平台支持的 ${expectedName} 版本不一致，请确认私有仓已更新到平台对应版本` };
  }
  if (iface.deploy.payable) return { ok: false, error: '编译产物的构造函数不应为 payable' };
  return {
    ok: true,
    artifact: { kind, name: expectedName, abi: obj.abi as readonly unknown[], creation, runtimeCodeHash, runtimeBytes },
  };
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

function reqAddr(raw: string, label: string): Checked<string> {
  const addr = normalizedApyxAddress(raw);
  if (!addr || addr === ZERO_ADDR) return { ok: false, error: `${label} 须为有效的非零以太坊地址` };
  return { ok: true, value: addr };
}

function checkRoles(ownerRaw: string, operatorRaw: string): Checked<{ owner: string; operator: string }> {
  const owner = reqAddr(ownerRaw, '冷钱包 Owner');
  if (!owner.ok) return owner;
  const operator = reqAddr(operatorRaw, 'Operator 热钱包地址');
  if (!operator.ok) return operator;
  if (owner.value === operator.value) return { ok: false, error: 'Owner 与 Operator 不能是同一个地址（冷热分权）' };
  return { ok: true, value: { owner: owner.value, operator: operator.value } };
}

function noRoleCollision(roles: { owner: string; operator: string }, list: readonly (readonly [string, string])[]): string | null {
  for (const [label, addr] of list) {
    if (addr === roles.owner || addr === roles.operator) return `${label} 不能与 Owner 或 Operator 相同`;
  }
  return null;
}

export interface CowDeployInput {
  owner: string;
  operator: string;
  domainName: string;
  domainVersion: string;
  enableKyber: boolean;
  enableApyUsd: boolean;
  guard: SerializedVaultGuardConfig;
}

export interface CowDeployPlan {
  kind: 'cow';
  data: string;
  owner: string;
  operator: string;
  domainName: string;
  domainVersion: string;
  secondaryBaseToken: string | null;
  limitOrderProtocol: string | null;
  protocolFeeRecipient: string | null;
}

/** 校验并编码 CowSignerVault v3 构造参数（协议与币对地址取平台常量，规则对齐私有仓 deploy-tool.ts）。 */
export function buildCowDeployPlan(artifact: VaultArtifact, input: CowDeployInput): Checked<CowDeployPlan> {
  if (artifact.kind !== 'cow') return { ok: false, error: '编译产物与金库类型不符' };
  const roles = checkRoles(input.owner, input.operator);
  if (!roles.ok) return roles;
  const domainName = input.domainName.trim();
  const domainVersion = input.domainVersion.trim();
  if (!isValidVaultDomainNameInput(domainName)) return { ok: false, error: 'EIP-712 domainName 须为 1–64 位可见字符' };
  if (!isValidVaultDomainVersionInput(domainVersion)) return { ok: false, error: 'EIP-712 domainVersion 须为 1–32 位可见字符' };
  const settlement = COW_CONTRACTS.settlement.toLowerCase();
  const relayer = COW_CONTRACTS.vaultRelayer.toLowerCase();
  const quote = APYX_CONTRACTS.usdc.toLowerCase();
  const base = APYX_CONTRACTS.apxUsd.toLowerCase();
  const secondary = input.enableApyUsd ? APYX_CONTRACTS.apyUsd.toLowerCase() : ZERO_ADDR;
  const lop = input.enableKyber ? KYBER_DSLO_CONTRACTS.protocol.toLowerCase() : ZERO_ADDR;
  const lopDomain = input.enableKyber ? KYBER_DSLO_DOMAIN_SEPARATOR_HEX.toLowerCase() : ZERO_BYTES32;
  const feeRecipient = input.enableKyber ? KYBER_DSLO_CONTRACTS.feeRecipient.toLowerCase() : ZERO_ADDR;
  const collision = noRoleCollision(roles.value, [
    ['CoW Settlement', settlement], ['CoW Relayer', relayer], ['USDC', quote], ['apxUSD', base],
    ...(input.enableApyUsd ? [['apyUSD', secondary] as const] : []),
    ...(input.enableKyber ? [['Kyber DSLO', lop] as const, ['Kyber 手续费接收地址', feeRecipient] as const] : []),
  ]);
  if (collision) return { ok: false, error: collision };

  const g = input.guard;
  const big = (v: string | number | undefined) => BigInt(v ?? 0);
  const maxBuy = big(g.maxBuyPrice);
  const minSell = big(g.minSellPrice);
  const duration = Number(g.maxOrderDuration);
  if (maxBuy <= 0n || minSell <= 0n) return { ok: false, error: '静态最高买价与最低卖价须大于 0' };
  if (!Number.isInteger(duration) || duration < 60 || duration > 600) return { ok: false, error: '订单最长有效期须为 60–600 秒' };
  if (g.allowSellOrders && minSell <= maxBuy) return { ok: false, error: '开启卖单时静态最低卖价须严格高于最高买价' };
  let secBuy = big(g.secondaryMaxBuyPrice);
  let secSell = big(g.secondaryMinSellPrice);
  let secAllowSell = Boolean(g.allowSecondarySellOrders);
  if (input.enableApyUsd) {
    if (secBuy <= 0n || secSell <= 0n) return { ok: false, error: '启用 apyUSD 副标的时，apyUSD 最高买价与最低卖价均须大于 0' };
    if (secAllowSell && secSell <= secBuy) return { ok: false, error: '开启 apyUSD 卖单时最低卖价须严格高于最高买价' };
  } else {
    secBuy = 0n; secSell = 0n; secAllowSell = false;
  }
  let feeUnits = Number(g.maxProtocolFeeUnits ?? 0);
  if (input.enableKyber) {
    if (!Number.isInteger(feeUnits) || feeUnits < 100 || feeUnits > 500) {
      return { ok: false, error: 'Kyber 最高协议费率须为 100–500 units（平台核验要求不低于实测 0.10% 费率）' };
    }
  } else {
    feeUnits = 0;
  }

  let data: string;
  try {
    const iface = new Interface(artifact.abi as never[]);
    const encoded = iface.encodeDeploy([
      roles.value.owner, roles.value.operator, settlement, relayer, COW_MAINNET_DOMAIN_SEPARATOR_HEX.toLowerCase(),
      lop, lopDomain, feeRecipient, quote, base, secondary,
      keccak256(toUtf8Bytes(domainName)), keccak256(toUtf8Bytes(domainVersion)),
      [maxBuy, minSell, duration, Boolean(g.allowSellOrders), secBuy, secSell, secAllowSell, feeUnits],
    ]);
    data = `${artifact.creation}${encoded.slice(2)}`;
  } catch (error) {
    return { ok: false, error: `构造参数编码失败：${error instanceof Error ? error.message.slice(0, 160) : String(error)}` };
  }
  return {
    ok: true,
    value: {
      kind: 'cow',
      data,
      owner: roles.value.owner,
      operator: roles.value.operator,
      domainName,
      domainVersion,
      secondaryBaseToken: input.enableApyUsd ? secondary : null,
      limitOrderProtocol: input.enableKyber ? lop : null,
      protocolFeeRecipient: input.enableKyber ? feeRecipient : null,
    },
  };
}

export const LOOP_DEPLOY_ROUTERS = [
  { id: 'paraswap', label: 'ParaSwap V6.2', address: FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase(), defaultOn: true },
  { id: 'pendle', label: 'Pendle V4', address: FLASH_LOOP_CONTRACTS.pendleV4.toLowerCase(), defaultOn: true },
  { id: 'curve', label: 'CurveRouterNg', address: FLASH_LOOP_CONTRACTS.curveRouterNg.toLowerCase(), defaultOn: false },
] as const;
export type LoopDeployRouterId = typeof LOOP_DEPLOY_ROUTERS[number]['id'];

export interface LoopDeployInput {
  owner: string;
  operator: string;
  market: FlashLoopMarketKey;
  routers: readonly LoopDeployRouterId[];
  guard: SerializedFlashLoopGuardConfig;
}

export interface LoopDeployPlan {
  kind: 'loop';
  data: string;
  owner: string;
  operator: string;
  morpho: string;
  marketId: string;
  marketParams: { loanToken: string; collateralToken: string; oracle: string; irm: string; lltv: string };
}

/** 校验并编码 MorphoLoopVault 构造参数（市场与路由取平台白名单，规则对齐私有仓 deploy-tool.ts）。 */
export function buildLoopDeployPlan(artifact: VaultArtifact, input: LoopDeployInput): Checked<LoopDeployPlan> {
  if (artifact.kind !== 'loop') return { ok: false, error: '编译产物与金库类型不符' };
  const roles = checkRoles(input.owner, input.operator);
  if (!roles.ok) return roles;
  const spec = FLASH_LOOP_MARKETS[input.market];
  if (!spec) return { ok: false, error: '请选择平台支持的 Morpho 市场' };
  const morpho = APYX_CONTRACTS.morphoBlue.toLowerCase();
  const loanToken = spec.loanToken.toLowerCase();
  const collateralToken = spec.collateralToken.toLowerCase();
  if (!spec.oracle) return { ok: false, error: '该 Morpho 市场缺少预言机地址，无法部署' };
  const oracle = spec.oracle.toLowerCase();
  const irm = spec.irm.toLowerCase();
  const lltv = spec.lltv18;
  const marketId = keccak256(AbiCoder.defaultAbiCoder().encode(
    ['address', 'address', 'address', 'address', 'uint256'], [loanToken, collateralToken, oracle, irm, lltv],
  )).toLowerCase();
  if (marketId !== spec.marketId.toLowerCase()) return { ok: false, error: '平台市场参数与 marketId 不一致，已拒绝部署' };
  const routerSet = new Set(input.routers);
  const routers = LOOP_DEPLOY_ROUTERS.filter(r => routerSet.has(r.id)).map(r => r.address);
  if (routers.length === 0) return { ok: false, error: '至少勾选一个初始换币路由' };
  const collision = noRoleCollision(roles.value, [
    ['Morpho Blue', morpho], ['借出代币', loanToken], ['抵押代币', collateralToken],
    ...routers.map(r => ['换币路由', r] as const),
  ]);
  if (collision) return { ok: false, error: collision };

  const g = input.guard;
  const maxLtvBps = Number(g.maxLtvBps);
  const emergencyLtvBps = Number(g.emergencyLtvBps ?? 0);
  if (!Number.isInteger(maxLtvBps) || maxLtvBps < 1000 || BigInt(maxLtvBps) * 10n ** 14n >= lltv) {
    return { ok: false, error: 'LTV 硬顶须为 1000 bps 以上且严格低于市场 LLTV' };
  }
  if (!Number.isInteger(emergencyLtvBps) || emergencyLtvBps < 0) {
    return { ok: false, error: '紧急 LTV 须为非负整数 bps' };
  }
  const parseUint = (raw: string | number | undefined): bigint | null => {
    if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 0 ? BigInt(raw) : null;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return /^\d+$/.test(trimmed) ? BigInt(trimmed) : null;
  };
  const MAX_PRICE_BOUND = 10n ** 18n;
  const maxBuy = parseUint(g.maxBuyPrice);
  const minSell = parseUint(g.minSellPrice);
  const emgSell = parseUint(g.emergencyMinSellPrice ?? g.minSellPrice);
  if (maxBuy === null || maxBuy <= 0n || maxBuy > MAX_PRICE_BOUND) {
    return { ok: false, error: '静态最高买价须在 1..1e18 范围内（1e8 标度）' };
  }
  if (minSell === null || minSell <= 0n || minSell > MAX_PRICE_BOUND) {
    return { ok: false, error: '静态最低卖价须在 1..1e18 范围内（1e8 标度）' };
  }
  if (emgSell === null || emgSell <= 0n || emgSell > minSell) {
    return { ok: false, error: '紧急最低卖价须大于 0 且不高于静态最低卖价' };
  }
  if (emgSell < minSell && emergencyLtvBps < maxLtvBps + 200) {
    return { ok: false, error: '紧急最低卖价低于静态最低卖价时，紧急 LTV 须不低于 LTV 硬顶 + 200 bps' };
  }
  if (emgSell === minSell && emergencyLtvBps !== 0 && emergencyLtvBps < maxLtvBps) {
    return { ok: false, error: '紧急 LTV 非零时不得低于 LTV 硬顶' };
  }
  if (emergencyLtvBps !== 0 && BigInt(emergencyLtvBps) * 10n ** 14n >= lltv) return { ok: false, error: '紧急 LTV 须严格低于市场 LLTV' };
  if (g.allowOperatorDeLoop && minSell <= maxBuy) return { ok: false, error: '开启热钱包平仓时，静态最低卖价须严格高于最高买价' };

  let data: string;
  try {
    const iface = new Interface(artifact.abi as never[]);
    const encoded = iface.encodeDeploy([
      roles.value.owner, roles.value.operator, morpho,
      [loanToken, collateralToken, oracle, irm, lltv],
      routers,
      [
        maxBuy, minSell, emgSell, maxLtvBps, emergencyLtvBps,
        BigInt(g.maxTotalDebt), BigInt(g.maxDebtIncreasePerTx ?? 0), BigInt(g.maxEquityPerTx), BigInt(g.maxEquityTopUpPerTx),
        BigInt(g.maxBribeWei ?? 0), Boolean(g.allowOperatorDeLoop),
      ],
    ]);
    data = `${artifact.creation}${encoded.slice(2)}`;
  } catch (error) {
    return { ok: false, error: `构造参数编码失败：${error instanceof Error ? error.message.slice(0, 160) : String(error)}` };
  }
  return {
    ok: true,
    value: {
      kind: 'loop',
      data,
      owner: roles.value.owner,
      operator: roles.value.operator,
      morpho,
      marketId,
      marketParams: { loanToken, collateralToken, oracle, irm, lltv: lltv.toString() },
    },
  };
}

export type VaultDeployPlan = CowDeployPlan | LoopDeployPlan;

/** 与私有仓 buildCowProfile / buildMorphoProfile 同构的 profile（零私钥），可被页面导入解析。 */
export function buildDeployedProfile(plan: VaultDeployPlan | PendingVaultDeploy['plan'], vaultAddress: string, expectedCodeHash: string): Record<string, unknown> {
  const vault = normalizedApyxAddress(vaultAddress) ?? vaultAddress.toLowerCase();
  if (plan.kind === 'cow') {
    return {
      schemaVersion: 1,
      contractType: 'CowSignerVault',
      vaultVersion: 3,
      chainId: 1,
      vaultAddress: vault,
      expectedCodeHash,
      domainName: plan.domainName,
      domainVersion: plan.domainVersion,
      owner: plan.owner,
      operator: plan.operator,
      quoteToken: APYX_CONTRACTS.usdc.toLowerCase(),
      baseToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      ...(plan.secondaryBaseToken ? { secondaryBaseToken: plan.secondaryBaseToken } : {}),
      ...(plan.limitOrderProtocol ? { limitOrderProtocol: plan.limitOrderProtocol } : {}),
      ...(plan.protocolFeeRecipient ? { protocolFeeRecipient: plan.protocolFeeRecipient } : {}),
    };
  }
  return {
    schemaVersion: 1,
    contractType: 'MorphoLoopVault',
    chainId: 1,
    vaultAddress: vault,
    expectedCodeHash,
    owner: plan.owner,
    operator: plan.operator,
    morpho: plan.morpho,
    marketId: plan.marketId,
    marketParams: { ...plan.marketParams },
  };
}

export function predictDeployAddress(from: string, nonce: number): string {
  return getCreateAddress({ from, nonce }).toLowerCase();
}

export interface DeployedProfileFile {
  kind: VaultDeployKind;
  vaultAddress: string;
  filename: string;
  content: string;
  profile: Record<string, unknown>;
}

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

export interface AutoBindViewState {
  status: 'idle' | 'binding' | 'failed' | 'missing-key';
  message: string | null;
  canRetry?: boolean;
  profileFile?: DeployedProfileFile | null;
}

/** 仅存在当前标签页内存（提升至 ApyxPage 持有）的部署临时态；不含任何服务端数据、绝不写浏览器存储。 */
export interface DeploySessionMemory {
  operatorPrivateKey: string;
  customKeyMode: boolean;
  rpcUrl: string;
  wsRpcUrl: string;
  lastDeployed: { result: DeployedVaultResult; profileFile: DeployedProfileFile } | null;
  autoBind: AutoBindViewState;
}

export const EMPTY_DEPLOY_SESSION: DeploySessionMemory = {
  operatorPrivateKey: '',
  customKeyMode: false,
  rpcUrl: '',
  wsRpcUrl: '',
  lastDeployed: null,
  autoBind: { status: 'idle', message: null },
};

/** 生成可下载的 profile.json 文件名与文本内容（零私钥）。 */
export function formatDeployedProfileFile(
  plan: VaultDeployPlan | PendingVaultDeploy['plan'],
  vaultAddress: string,
  expectedCodeHash: string,
): DeployedProfileFile {
  const vault = normalizedApyxAddress(vaultAddress) ?? vaultAddress.toLowerCase();
  const profile = buildDeployedProfile(plan, vault, expectedCodeHash);
  return {
    kind: plan.kind,
    vaultAddress: vault,
    filename: `profile-${plan.kind}-${vault.slice(2, 10)}.json`,
    content: `${JSON.stringify(profile, null, 2)}\n`,
    profile,
  };
}

/** 从私钥仅在内存推导小写以太坊地址；格式无效返回 null。 */
export function operatorAddressFromPrivateKey(rawKey: string): string | null {
  const clean = rawKey.trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(clean)) return null;
  try {
    return computeAddress(clean.startsWith('0x') ? clean : `0x${clean}`).toLowerCase();
  } catch {
    return null;
  }
}

const PROTOCOL_RESERVED_ADDRESSES: readonly string[] = [
  ZERO_ADDR,
  APYX_CONTRACTS.usdc,
  APYX_CONTRACTS.apxUsd,
  APYX_CONTRACTS.apyUsd,
  APYX_CONTRACTS.morphoBlue,
  COW_CONTRACTS.settlement,
  COW_CONTRACTS.vaultRelayer,
  KYBER_DSLO_CONTRACTS.protocol,
  KYBER_DSLO_CONTRACTS.feeRecipient,
  ...LOOP_DEPLOY_ROUTERS.map(r => r.address),
].map(addr => addr.toLowerCase());

/** 在浏览器内存生成新的专用 Operator 热私钥，自动避开排除列表（冷钱包、已知其他模块 Operator 等）与平台协议常量地址。 */
export function generateUniqueOperatorKey(
  excludeAddresses: readonly (string | null | undefined)[] = [],
  fillRandom?: (bytes: Uint8Array) => Uint8Array,
): { privateKey: string; address: string } {
  const excluded = new Set<string>(PROTOCOL_RESERVED_ADDRESSES);
  for (const raw of excludeAddresses) {
    const addr = normalizedApyxAddress(raw);
    if (addr) excluded.add(addr);
  }
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const privateKey = generateRandomEthPrivateKey(fillRandom);
    const address = computeAddress(privateKey).toLowerCase();
    if (!excluded.has(address)) return { privateKey, address };
  }
  throw new Error('未能生成不冲突的专用 Operator 热钱包，请重试');
}

export const AUTO_BIND_RETRY_DELAYS_MS = [2_500, 4_000, 6_000] as const;

const TRANSIENT_BIND_ERROR_CODES = new Set([
  'vault_code_missing',
  'rpc_unavailable',
  'rpc_incomplete',
]);

/** 仅把后端确定尚未落盘的 RPC 滞后/节点暂不可用归类为可自动重试错误；裸 502/401/400/角色冲突/超时绝不盲目重试（L039/L092）。 */
export function isTransientBindRpcError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown };
  const code = typeof err.code === 'string' ? err.code : '';
  return TRANSIENT_BIND_ERROR_CODES.has(code);
}

/** 部署上链后自动绑定的有界退避重试：仅针对服务端 RPC 尚未追上最新区块等瞬态错误，组件卸载或中止时立即停止。 */
export async function runWithTransientBindRetry<T>(
  attempt: (attemptIndex: number) => Promise<T>,
  opts: {
    delaysMs?: readonly number[];
    onRetry?: (nextAttempt: number, totalAttempts: number, delayMs: number, error: unknown) => void;
    shouldAbort?: () => boolean;
    signal?: AbortSignal;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const delays = opts.delaysMs ?? AUTO_BIND_RETRY_DELAYS_MS;
  const totalAttempts = delays.length + 1;
  const aborted = () => Boolean(opts.signal?.aborted || opts.shouldAbort?.());
  const sleep = opts.sleep ?? (ms => new Promise<void>(resolve => {
    if (opts.signal?.aborted) { resolve(); return; }
    const onAbort = () => { globalThis.clearTimeout(timer); resolve(); };
    const timer = globalThis.setTimeout(() => {
      opts.signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  }));
  for (let i = 0; ; i += 1) {
    try {
      return await attempt(i);
    } catch (error) {
      if (i >= delays.length || aborted() || !isTransientBindRpcError(error)) throw error;
      const delayMs = delays[i]!;
      opts.onRetry?.(i + 2, totalAttempts, delayMs, error);
      await sleep(delayMs);
      if (aborted()) throw error;
    }
  }
}

/** 链上运行码与产物指纹核对：空代码视为未部署，非空但不符视为异常。 */
export function checkDeployedCode(code: string, expectedCodeHash: string): 'match' | 'empty' | 'mismatch' {
  const clean = code.trim().toLowerCase();
  if (clean === '0x' || clean === '') return 'empty';
  return keccak256(clean).toLowerCase() === expectedCodeHash.toLowerCase() ? 'match' : 'mismatch';
}

// ---- 在途部署记录（localStorage，零私钥；只由用户手动清除，不按时间静默删除） ----

export interface PendingVaultDeploy {
  kind: VaultDeployKind;
  /** null 表示已落意图记录、钱包尚未返回哈希（结果未知，不得重发）。 */
  txHash: string | null;
  from: string;
  nonce: number;
  predictedAddress: string;
  expectedCodeHash: string;
  startedAt: number;
  plan: Omit<CowDeployPlan, 'data'> | Omit<LoopDeployPlan, 'data'>;
}

const pendingDeployKey = (kind: VaultDeployKind) => `tp:apyx:vault-deploy:v1:${kind}`;

interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }
function localStore(): StorageLike | null {
  try {
    const s = (globalThis as unknown as { localStorage?: StorageLike }).localStorage;
    return s && typeof s.getItem === 'function' ? s : null;
  } catch { return null; }
}

export function stripPlanData(plan: VaultDeployPlan): PendingVaultDeploy['plan'] {
  const { data: _data, ...rest } = plan;
  return rest;
}

export function savePendingVaultDeploy(record: PendingVaultDeploy): void {
  try { localStore()?.setItem(pendingDeployKey(record.kind), JSON.stringify(record)); } catch { /* ignore */ }
}

export function clearPendingVaultDeploy(kind: VaultDeployKind): void {
  try { localStore()?.removeItem(pendingDeployKey(kind)); } catch { /* ignore */ }
}

export function readPendingVaultDeploy(kind: VaultDeployKind): PendingVaultDeploy | null {
  try {
    const store = localStore();
    const raw = store?.getItem(pendingDeployKey(kind));
    if (!raw) return null;
    const r = JSON.parse(raw) as Partial<PendingVaultDeploy>;
    const plan = r.plan as Record<string, unknown> | undefined;
    const valid = r.kind === kind
      && (r.txHash === null || (typeof r.txHash === 'string' && /^0x[0-9a-f]{64}$/.test(r.txHash)))
      && normalizedApyxAddress(r.from) !== null
      && typeof r.nonce === 'number' && Number.isSafeInteger(r.nonce) && r.nonce >= 0
      && typeof r.expectedCodeHash === 'string' && /^0x[0-9a-f]{64}$/.test(r.expectedCodeHash)
      && typeof r.startedAt === 'number' && Number.isFinite(r.startedAt)
      && plan && typeof plan === 'object' && plan.kind === kind
      && normalizedApyxAddress(plan.owner) !== null && normalizedApyxAddress(plan.operator) !== null;
    if (!valid) {
      store?.removeItem(pendingDeployKey(kind));
      return null;
    }
    const from = normalizedApyxAddress(r.from) as string;
    const predictedAddress = predictDeployAddress(from, r.nonce as number);
    return { ...(r as PendingVaultDeploy), from, predictedAddress };
  } catch {
    return null;
  }
}

// ---- 在途部署核对（纯判定，I/O 由调用方注入，便于测试） ----

export interface VaultDeployProbeIo {
  /** 回执；读取失败或尚未出块返回 null。 */
  receipt(txHash: string): Promise<{ status: 'confirmed' | 'reverted'; contractAddress: string | null } | null>;
  /** 已广播交易的发送方与 nonce；读不到返回 null。 */
  txSenderNonce(txHash: string): Promise<{ from: string; nonce: number } | null>;
  /** 合约运行码；读取失败返回 null（与「确认无代码」的 '0x' 区分）。 */
  code(address: string): Promise<string | null>;
  /** 发送方已上链 nonce；读取失败返回 null。 */
  latestNonce(address: string): Promise<number | null>;
}

export type VaultDeployProbe =
  | { kind: 'deployed'; record: PendingVaultDeploy }
  | { kind: 'code-mismatch'; record: PendingVaultDeploy }
  | { kind: 'reverted' }
  | { kind: 'address-mismatch'; contractAddress: string | null }
  /** verified：nonce 取自链上已广播交易（可判「部署没有发生」）；否则只是发送前的预估，需人工核对。 */
  | { kind: 'nonce-consumed'; record: PendingVaultDeploy; verified: boolean }
  /** receiptConfirmed：回执已成功、地址相符，只是节点暂时读不到代码。 */
  | { kind: 'waiting'; record: PendingVaultDeploy; receiptConfirmed?: boolean };

/**
 * 单次核对在途部署（L039/L092/L093）：
 * - 回执 reverted → 终态失败；confirmed 且合约地址与预测不符 → 以链上交易 nonce 重算，仍不符才判地址不一致。
 * - 无回执（未出块、被加速替换或只有意图记录）→ 按 (from, nonce) 预测地址查代码。
 * - 预测地址无代码且 latest nonce 已越过记录 nonce → 'nonce-consumed'（调用方隔一轮复读仍如此才算终态）。
 * - 任一读取失败都只返回 'waiting'，不把「读不到」当成「没有」。
 * 返回的 record 可能已按链上 nonce 修正，调用方应回写。
 */
export async function probeVaultDeploy(record: PendingVaultDeploy, io: VaultDeployProbeIo): Promise<VaultDeployProbe> {
  let rec = record;
  let receiptConfirmed = false;
  let nonceVerified = false;
  if (rec.txHash) {
    const receipt = await io.receipt(rec.txHash).catch(() => null);
    if (receipt?.status === 'reverted') return { kind: 'reverted' };
    if (receipt?.status === 'confirmed') {
      receiptConfirmed = true;
      const contractAddress = receipt.contractAddress ? receipt.contractAddress.toLowerCase() : null;
      if (!contractAddress) return { kind: 'address-mismatch', contractAddress: null };
      if (contractAddress !== rec.predictedAddress) {
        const tx = await io.txSenderNonce(rec.txHash).catch(() => null);
        if (!tx) return { kind: 'waiting', record: rec };
        if (tx.from.toLowerCase() !== rec.from || predictDeployAddress(rec.from, tx.nonce) !== contractAddress) {
          return { kind: 'address-mismatch', contractAddress };
        }
        rec = { ...rec, nonce: tx.nonce, predictedAddress: contractAddress };
      }
    } else {
      // 无回执（未出块或被替换）：先用链上交易的 nonce 修正预测地址，读不到就保持「未核实」
      const tx = await io.txSenderNonce(rec.txHash).catch(() => null);
      if (tx && tx.from.toLowerCase() === rec.from) {
        nonceVerified = true;
        if (tx.nonce !== rec.nonce) rec = { ...rec, nonce: tx.nonce, predictedAddress: predictDeployAddress(rec.from, tx.nonce) };
      }
    }
  }
  const code = await io.code(rec.predictedAddress).catch(() => null);
  if (code === null) return { kind: 'waiting', record: rec };
  const verdict = checkDeployedCode(code, rec.expectedCodeHash);
  if (verdict === 'match') return { kind: 'deployed', record: rec };
  if (verdict === 'mismatch') return { kind: 'code-mismatch', record: rec };
  // 回执已证明部署成功：代码为空只可能是节点滞后，绝不判「没有发生」（L093）
  if (receiptConfirmed) return { kind: 'waiting', record: rec, receiptConfirmed: true };
  const latest = await io.latestNonce(rec.from).catch(() => null);
  if (latest !== null && latest > rec.nonce) return { kind: 'nonce-consumed', record: rec, verified: nonceVerified };
  return { kind: 'waiting', record: rec };
}

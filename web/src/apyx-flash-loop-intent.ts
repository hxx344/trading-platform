// 通用无特征 MorphoLoopVault 前端本地意图编码、载荷逐字节核验与钱包节点独立复核（零业务字节码、零合约名特征）。
import { Interface } from 'ethers/abi';
import { keccak256 } from 'ethers/crypto';
import { computeAddress } from 'ethers/transaction';
import { formatUnits, parseUnits } from 'ethers/utils';
import { APYX_CONTRACTS, APYX_DECIMALS, vaultHeadIsCurrent } from '../../src/apyx/contracts.ts';
import type { FlashLoopOwnerCalldataReply, SerializedFlashLoopGuardConfig } from '../../src/apyx/flash-loop-wallet.ts';
import { normalizedApyxAddress, sameApyxAddress } from './apyx-address.ts';
import {
  FLASH_LOOP_CONTRACTS,
  isZeroEthAddress,
  MORPHO_APY_USDC_LLTV_18,
  type FlashLoopVaultIntent,
} from './apyx-flash-loop-form.ts';
import {
  isFlashLoopRecoveryIntent,
  sameFlAddress,
  type FlashLoopVaultBinding,
} from './apyx-flash-loop-binding.ts';
import { normalizeChainIdHex, type Eip1193Provider } from './eth-browser-wallet.ts';

const MORPHO_LOOP_VAULT_ABI = [
  'function setGuardConfig((uint256 maxBuyPrice, uint256 minSellPrice, uint16 maxLtvBps, uint256 maxTotalDebt, uint256 maxEquityPerTx, uint256 maxEquityTopUpPerTx, bool allowOperatorDeLoop) newConfig)',
  'function setRouter(address router, bool allowed)',
  'function setMarket((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) newMarket, (uint256 maxBuyPrice, uint256 minSellPrice, uint16 maxLtvBps, uint256 maxTotalDebt, uint256 maxEquityPerTx, uint256 maxEquityTopUpPerTx, bool allowOperatorDeLoop) newGuard)',
  'function setOperator(address newOperator)',
  'function pause()',
  'function unpause()',
  'function emergencyPause()',
  'function ownerDeLoop(uint256 repayShares, uint256 withdrawCollateral, uint256 minLoanOut, address router, bytes routerData, uint256 deadlineBlock)',
  'function ownerRepay(uint256 assets, uint256 shares)',
  'function ownerWithdrawCollateral(uint256 assets, address to)',
  'function withdrawToken(address token, address to, uint256 amount)',
  'function rescueERC20(address token, address to)',
  'function withdrawETH(address to, uint256 amount)',
  'function transferOwnership(address newOwner)',
  'function acceptOwnership()',
  'function cancelOwnershipTransfer()',
  'function isRouterAllowed(address router) view returns (bool)',
  'function getState() view returns (address owner, address pendingOwner, address operator, bool paused, address morpho, bytes32 marketId, address loanToken, address collateralToken, uint8 loanDecimals, uint8 collateralDecimals, uint256 lltv, uint256 maxBuyPrice, uint256 minSellPrice, uint16 maxLtvBps, uint256 maxTotalDebt, uint256 maxEquityPerTx, uint256 maxEquityTopUpPerTx, bool allowOperatorDeLoop)',
] as const;

const loopVaultIface = new Interface(MORPHO_LOOP_VAULT_ABI);
const erc20Iface = new Interface(['function transfer(address,uint256)']);

export function flOperatorAddressFromKey(key: string): string {
  try { return computeAddress(key).toLowerCase(); }
  catch { throw new Error('Operator 代理热私钥不在有效范围内'); }
}

export function flGuardIntentSummary(g: SerializedFlashLoopGuardConfig): string {
  return [
    `最高买价 $${formatUnits(g.maxBuyPrice, 8)}`,
    `最低卖价 $${formatUnits(g.minSellPrice, 8)}`,
    `LTV ≤ ${(g.maxLtvBps / 100).toFixed(2)}%`,
    `总债 ≤ $${formatUnits(g.maxTotalDebt, APYX_DECIMALS.usdc)}`,
    `${g.allowOperatorDeLoop ? '允许' : '禁止'}热钱包平仓`,
  ].join('，');
}

function toGuardTuple(g: SerializedFlashLoopGuardConfig) {
  return {
    maxBuyPrice: BigInt(g.maxBuyPrice),
    minSellPrice: BigInt(g.minSellPrice),
    maxLtvBps: g.maxLtvBps,
    maxTotalDebt: BigInt(g.maxTotalDebt),
    maxEquityPerTx: BigInt(g.maxEquityPerTx),
    maxEquityTopUpPerTx: BigInt(g.maxEquityTopUpPerTx),
    allowOperatorDeLoop: g.allowOperatorDeLoop,
  };
}

/** 仅编码浏览器本地已确认的 MorphoLoopVault Owner 操作参数，不信任服务端返回的 calldata 字节。 */
export function encodeFlashLoopVaultIntent(intent: FlashLoopVaultIntent): FlashLoopOwnerCalldataReply {
  const action = intent.action;
  const address = (input: string) => {
    const checked = normalizedApyxAddress(input);
    if (!checked) throw new Error('以太坊地址格式或 EIP-55 校验和不正确');
    return checked;
  };
  let to: string = address(intent.vaultAddress);
  let description: string;
  let params: unknown[] = [];
  let abi = loopVaultIface;
  let method: string = action;
  const warnings: string[] = [];

  switch (intent.action) {
    case 'depositUsdc':
      abi = erc20Iface;
      method = 'transfer';
      to = APYX_CONTRACTS.usdc.toLowerCase();
      params = [address(intent.vaultAddress), parseUnits(intent.amount, APYX_DECIMALS.usdc)];
      description = `从签名钱包向循环贷金库 ${intent.vaultAddress} 转入 ${intent.amount} USDC`;
      break;
    case 'setGuardConfig':
      params = [toGuardTuple(intent.guardConfig)];
      description = `更新循环贷金库静态护栏：${flGuardIntentSummary(intent.guardConfig)}`;
      break;
    case 'setRouter': {
      const router = address(intent.router);
      params = [router, intent.allowed];
      const label = sameApyxAddress(router, FLASH_LOOP_CONTRACTS.paraswapV62)
        ? 'ParaSwap V6.2'
        : sameApyxAddress(router, FLASH_LOOP_CONTRACTS.pendleV4)
          ? 'Pendle V4'
          : router;
      if (intent.allowed && sameApyxAddress(router, FLASH_LOOP_CONTRACTS.pendleV4)) {
        warnings.push('Pendle Router V4 为可升级代理合约，可随时由 Owner 调用 setRouter(pendle, false) 立即熔断');
      }
      description = `${intent.allowed ? '启用' : '禁用'}路由器白名单：${label}（${router}）`;
      break;
    }
    case 'setMarket': {
      const mp = {
        loanToken: address(intent.marketParams.loanToken),
        collateralToken: address(intent.marketParams.collateralToken),
        oracle: address(intent.marketParams.oracle),
        irm: address(intent.marketParams.irm),
        lltv: BigInt(intent.marketParams.lltv),
      };
      params = [mp, toGuardTuple(intent.guardConfig)];
      warnings.push('setMarket 仅在金库 Morpho 仓位完全归零时允许执行');
      description = `切换金库 Morpho 市场并同步更新静态护栏（${flGuardIntentSummary(intent.guardConfig)}）`;
      break;
    }
    case 'setOperator':
      params = [address(intent.newOperator)];
      description = isZeroEthAddress(intent.newOperator)
        ? '撤销循环贷金库 Operator 权限（置零）'
        : `将循环贷金库 Operator 设置为 ${intent.newOperator}`;
      break;
    case 'ownerDeLoop': {
      const router = address(intent.router);
      const repayShares = BigInt(intent.repayShares);
      const withdrawCollateral = BigInt(intent.withdrawCollateral);
      const minLoanOut = BigInt(intent.minLoanOut);
      const deadlineBlock = BigInt(intent.deadlineBlock);
      const routerData = intent.routerData.trim().toLowerCase();
      if (!/^0x[0-9a-f]{8,}$/.test(routerData) || routerData.length % 2 !== 0) {
        throw new Error('ownerDeLoop 路由器 calldata 格式无效（至少 4 字节）');
      }
      params = [repayShares, withdrawCollateral, minLoanOut, router, routerData, deadlineBlock];
      warnings.push('ownerDeLoop 将绕过 paused 与最低卖价护栏，仅守 minLoanOut 与路由器白名单，请核对滑点与截止块高');
      description = `冷钱包应急单块平仓（撤押 ${formatUnits(withdrawCollateral, APYX_DECIMALS.apyUsd)} apyUSD，最低收回 ${formatUnits(minLoanOut, APYX_DECIMALS.usdc)} USDC）`;
      break;
    }
    case 'ownerRepay': {
      const assets = BigInt(intent.assets);
      const shares = BigInt(intent.shares);
      params = [assets, shares];
      description = assets > 0n
        ? `用金库余额向 Morpho 直接还债 ${formatUnits(assets, APYX_DECIMALS.usdc)} USDC`
        : `用金库余额向 Morpho 直接偿还 ${shares.toString()} borrowShares`;
      break;
    }
    case 'ownerWithdrawCollateral': {
      const receiver = address(intent.to);
      const assets = intent.amount !== undefined
        ? parseUnits(intent.amount, APYX_DECIMALS.apyUsd)
        : BigInt(intent.amountRaw!);
      params = [assets, receiver];
      description = `从 Morpho 提取 ${formatUnits(assets, APYX_DECIMALS.apyUsd)} apyUSD 抵押品至 ${receiver}`;
      break;
    }
    case 'withdrawToken':
    case 'rescueERC20': {
      const token = address(intent.tokenAddress);
      const receiver = address(intent.to);
      const symbol = sameApyxAddress(token, APYX_CONTRACTS.usdc)
        ? 'USDC'
        : sameApyxAddress(token, APYX_CONTRACTS.apyUsd)
          ? 'apyUSD'
          : sameApyxAddress(token, APYX_CONTRACTS.apxUsd)
            ? 'apxUSD'
            : null;
      const decimals = symbol === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apyUsd;
      params = [token, receiver];
      let qty = '全部';
      if (intent.action === 'withdrawToken') {
        if (intent.amountRaw === undefined && !symbol) {
          throw new Error('自定义代币请提供最小整数单位数量（amountRaw）');
        }
        const raw = intent.amountRaw !== undefined
          ? BigInt(intent.amountRaw)
          : parseUnits(intent.amount!, decimals);
        params.push(raw);
        qty = symbol ? formatUnits(raw, decimals) : `${raw.toString()} 最小单位`;
      }
      description = `从循环贷金库提取 ${qty} ${symbol ?? token} 至 ${receiver}`;
      break;
    }
    case 'withdrawETH': {
      const receiver = address(intent.to);
      const wei = intent.amountWei !== undefined ? BigInt(intent.amountWei) : parseUnits(intent.amountEth!, 18);
      params = [receiver, wei];
      description = `从循环贷金库提取 ${formatUnits(wei, 18)} ETH 至 ${receiver}`;
      break;
    }
    case 'transferOwnership':
      params = [address(intent.newOwner)];
      description = `发起循环贷金库所有权移交至 ${intent.newOwner}`;
      break;
    case 'pause': description = '暂停循环贷金库 Operator 开平仓'; break;
    case 'unpause': description = '恢复循环贷金库运行'; break;
    case 'emergencyPause': description = '紧急锁定循环贷金库'; break;
    case 'acceptOwnership': description = '接受待移交的循环贷金库所有权'; break;
    case 'cancelOwnershipTransfer': description = '取消尚未完成的循环贷金库所有权移交'; break;
  }

  const fn = abi.getFunction(method)!;
  return {
    action,
    to,
    value: '0',
    data: abi.encodeFunctionData(fn, params) as `0x${string}`,
    method: fn.format(),
    description,
    warnings,
  };
}

/** 服务端网关可拒绝操作；任何可执行字段与本地编码不一致时一律中止，预览、签名、导出始终采用本地编码结果。 */
export function verifyFlashLoopVaultIntent(
  local: FlashLoopOwnerCalldataReply,
  remote: unknown,
): FlashLoopOwnerCalldataReply {
  const reply = remote as Partial<FlashLoopOwnerCalldataReply> | null;
  if (
    !reply
    || reply.action !== local.action
    || reply.value !== local.value
    || !sameApyxAddress(reply.to, local.to)
    || typeof reply.data !== 'string'
    || reply.data.toLowerCase() !== local.data.toLowerCase()
  ) {
    throw new Error('循环贷交易载荷与本地确认的目标、金额或完整调用数据不一致，已中止');
  }
  return local;
}

export interface VerifiedFlashLoopWalletState {
  onchainOwner: string;
  onchainPendingOwner: string;
  onchainOperator: string;
  onchainPaused: boolean;
  onchainLltv: bigint;
}

/** 通过冷钱包节点独立核对 MorphoLoopVault 代码指纹、Morpho 市场参数与当前角色（带 from: pin.owner 满足隐私门禁）。 */
export async function verifyFlashLoopWalletVault(
  provider: Eip1193Provider,
  pin: FlashLoopVaultBinding | null,
  intent: FlashLoopVaultIntent,
  pendingOwner: string | null,
): Promise<VerifiedFlashLoopWalletState> {
  if (!pin || !sameFlAddress(pin.vaultAddress, intent.vaultAddress)) {
    throw new Error('循环贷金库地址与本机记录不一致');
  }
  const rpc = (method: string, params: unknown[]) => provider.request({ method, params });
  const target = pin.vaultAddress.toLowerCase();
  const ownerFrom = pin.owner.toLowerCase();
  const stateData = loopVaultIface.encodeFunctionData('getState');
  const positive = !isFlashLoopRecoveryIntent(intent);
  let checkRouter: string | null = null;
  if (intent.action === 'ownerDeLoop') {
    checkRouter = normalizedApyxAddress(intent.router);
    if (!checkRouter) throw new Error('ownerDeLoop 目标路由器地址格式或校验和无效');
  }

  const [chain, latest] = await Promise.all([
    rpc('eth_chainId', []),
    positive ? rpc('eth_getBlockByNumber', ['latest', false]) : null,
  ]);
  if (normalizeChainIdHex(chain) !== '0x1') throw new Error('钱包节点须为以太坊主网');
  const head = latest as { number?: string; timestamp?: string } | null;
  const parseQty = (hex: unknown) => typeof hex === 'string' && /^0x[0-9a-f]+$/i.test(hex) ? Number(hex) : NaN;
  const height = parseQty(head?.number);
  const timestamp = parseQty(head?.timestamp) * 1000;
  const checkHead = () => {
    if (positive && !vaultHeadIsCurrent(height, timestamp, Date.now(), 0)) {
      throw new Error('钱包节点最新区块过旧或超前，无法确认当前主网循环贷金库状态');
    }
  };
  checkHead();

  const block = positive ? head!.number! : 'latest';
  const [code, rawState, rawRouterAllowed] = await Promise.all([
    rpc('eth_getCode', [target, block]),
    rpc('eth_call', [{ from: ownerFrom, to: target, data: stateData }, block]),
    checkRouter
      ? rpc('eth_call', [{ from: ownerFrom, to: target, data: loopVaultIface.encodeFunctionData('isRouterAllowed', [checkRouter]) }, block])
      : null,
  ]);
  checkHead();

  if (typeof code !== 'string' || code.length <= 2 || keccak256(code).toLowerCase() !== pin.expectedCodeHash.toLowerCase()) {
    throw new Error('钱包节点读取的循环贷金库代码指纹与本机核对的 expectedCodeHash 不一致');
  }
  if (typeof rawState !== 'string' || rawState.length <= 2) {
    throw new Error('钱包节点未能以冷钱包 Owner 身份读取循环贷金库状态 getState()');
  }

  const state = loopVaultIface.decodeFunctionResult('getState', rawState);
  const onchainOwner = String(state.owner).toLowerCase();
  const onchainPendingOwner = String(state.pendingOwner).toLowerCase();
  const onchainOperator = String(state.operator).toLowerCase();
  const onchainPaused = Boolean(state.paused);
  const onchainLltv = BigInt(state.lltv);

  if (!sameFlAddress(onchainOwner, pin.owner) || sameFlAddress(onchainOwner, target) || sameFlAddress(onchainOwner, onchainOperator)) {
    throw new Error('钱包节点读取的冷钱包 Owner 与本机身份不一致');
  }
  if (
    !sameFlAddress(state.morpho, APYX_CONTRACTS.morphoBlue)
    || String(state.marketId).toLowerCase() !== pin.marketId.toLowerCase()
    || String(state.marketId).toLowerCase() !== FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase()
    || !sameFlAddress(state.loanToken, APYX_CONTRACTS.usdc)
    || !sameFlAddress(state.collateralToken, APYX_CONTRACTS.apyUsd)
    || Number(state.loanDecimals) !== APYX_DECIMALS.usdc
    || Number(state.collateralDecimals) !== APYX_DECIMALS.apyUsd
    || onchainLltv !== MORPHO_APY_USDC_LLTV_18
  ) {
    throw new Error('钱包节点读取的循环贷金库 Morpho 市场参数（morpho / marketId / 币对 / lltv）与本机核对不一致');
  }
  if (intent.action === 'acceptOwnership') {
    if (
      isZeroEthAddress(onchainPendingOwner)
      || (pendingOwner && !sameFlAddress(onchainPendingOwner, pendingOwner))
      || sameFlAddress(onchainPendingOwner, onchainOperator)
      || sameFlAddress(onchainPendingOwner, target)
    ) {
      throw new Error('钱包节点未能核实待接收的新 Owner');
    }
  }
  if (positive && (!sameFlAddress(onchainOperator, pin.operator) || !isZeroEthAddress(onchainPendingOwner))) {
    throw new Error('钱包节点未能核实当前 Operator 或所有权移交状态');
  }
  if (positive && onchainPaused && intent.action === 'depositUsdc') {
    throw new Error('钱包节点显示循环贷金库已锁定');
  }
  if (checkRouter) {
    if (typeof rawRouterAllowed !== 'string' || rawRouterAllowed.length <= 2) {
      throw new Error('钱包节点未能核实目标路由器的链上白名单状态');
    }
    const allowed = Boolean(loopVaultIface.decodeFunctionResult('isRouterAllowed', rawRouterAllowed)[0]);
    if (!allowed) {
      throw new Error('钱包节点显示目标路由器尚未加入金库白名单，请先调用 setRouter 启用后再执行 ownerDeLoop');
    }
  }

  return { onchainOwner, onchainPendingOwner, onchainOperator, onchainPaused, onchainLltv };
}

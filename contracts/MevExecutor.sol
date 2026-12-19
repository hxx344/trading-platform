// SPDX-License-Identifier: UNLICENSED
// 以太坊主网 MEV 套利执行合约 V2（docs/mev.md）。
// 一笔交易内完成 2–4 跳同链原子套利：
// - 支持首跳原生闪兑（Uni v2/v3/v4）或外部零费率闪电贷（Morpho Blue / Balancer v2 Vault）；
// - 支持 Uni v2/Sushi v2/Pancake v2、Uni v3/Sushi v3/Pancake v3、Uni v4（强制无 Hook，支持原生 ETH 自动 WETH 包装/解包）、
//   Curve StableSwap-NG / Crypto-NG / owner 白名单经典池、Balancer v2；
// - 支持 PBS block.coinbase 条件贿赂：仅当起始代币为 WETH 且利润覆盖 bribe + minProfit 时解包 WETH 支付给 block.coinbase，
//   剩余利润全额转给不可变 owner；不盈利整笔回滚，合约不留本金，热钱包 operator 无任何提币入口。
pragma solidity 0.8.30;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface IWETH {
    function deposit() external payable;
    function withdraw(uint256 wad) external;
}

interface IPoolTokens {
    function token0() external view returns (address);
    function token1() external view returns (address);
}

interface IV2Pair {
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IV2Factory {
    function getPair(address tokenA, address tokenB) external view returns (address);
}

interface IV3Pool {
    function fee() external view returns (uint24);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data) external returns (int256 amount0, int256 amount1);
}

interface IV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

struct V4PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct V4SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

interface IV4PoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(V4PoolKey memory key, V4SwapParams memory params, bytes calldata hookData) external returns (int256 delta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

interface ICurvePool {
    function coins(uint256 i) external view returns (address);
}

interface ICurveStableFactory {
    function get_n_coins(address pool) external view returns (uint256);
}

interface IBalancerVault {
    struct SingleSwap {
        bytes32 poolId;
        uint8 kind;
        address assetIn;
        address assetOut;
        uint256 amount;
        bytes userData;
    }
    struct FundManagement {
        address sender;
        bool fromInternalBalance;
        address payable recipient;
        bool toInternalBalance;
    }
    function getPool(bytes32 poolId) external view returns (address pool, uint8 specialization);
    function swap(SingleSwap memory singleSwap, FundManagement memory funds, uint256 limit, uint256 deadline) external payable returns (uint256);
    function flashLoan(address recipient, address[] memory tokens, uint256[] memory amounts, bytes memory userData) external;
}

interface IMorpho {
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
}

contract MevExecutor {
    struct Hop {
        address pool;
        address factory;
        address tokenIn;
        address tokenOut;
        /// 协议扩展字段：
        /// - V2/V3：0；
        /// - V4：bits[0..23]=fee(uint24), bits[24..47]=tickSpacing(int24低24位), bit48=isNativeEth(0/1)；hooks 恒强制 address(0)；
        /// - Curve：bits[0..7]=i(uint8), bits[8..15]=j(uint8)；
        /// - Balancer v2：poolId(bytes32)。
        bytes32 extra;
    }

    struct ExecParams {
        /// 0 = 首跳原生闪兑（V2/V3/V4），1 = Morpho Blue 零费闪贷，2 = Balancer v2 Vault 零费闪贷。
        uint8 flashSource;
        uint256 amountIn;
        /// 扣掉 coinbase 贿赂后归 owner 的最低净利。
        uint256 minProfit;
        /// 给 block.coinbase 的 ETH 贿赂下限（wei）；仅起始代币为 WETH 时可非零。
        uint256 bribeWei;
        /// 给 block.coinbase 的利润分成比例（万分比，0–9900）；实际贿赂取 max(bribeWei, profit * bribeBps / 10000)。
        uint16 bribeBps;
        uint256 deadlineBlock;
    }

    uint8 public constant KIND_NONE = 0;
    uint8 public constant KIND_V2 = 1;
    uint8 public constant KIND_V3 = 2;
    uint8 public constant KIND_V4 = 3;
    uint8 public constant KIND_CURVE_STABLE = 4;
    uint8 public constant KIND_CURVE_CRYPTO = 5;
    uint8 public constant KIND_BALANCER_V2 = 6;

    uint8 public constant FLASH_HOP0 = 0;
    uint8 public constant FLASH_MORPHO = 1;
    uint8 public constant FLASH_BALANCER = 2;

    uint256 private constant FEE_DENOMINATOR = 10_000;
    uint16 private constant MAX_BRIBE_BPS = 9_900;
    uint160 private constant MIN_SQRT_RATIO_PLUS_ONE = 4295128740;
    uint160 private constant MAX_SQRT_RATIO_MINUS_ONE = 1461446703485210103287273052203988822378723970341;

    address public immutable owner;
    address public immutable weth;
    address public immutable morpho;
    address public immutable balancerVault;
    address public immutable poolManager;

    address public operator;
    mapping(address => uint8) public factoryKind;
    /// V2 类工厂的池子固定费率（万分比）；其他池型记 0。
    mapping(address => uint16) public factoryFee;
    /// owner 白名单登记的经典 Curve 池（工厂无法直接校验的旧池，如 3pool）：存 KIND_CURVE_STABLE 或 KIND_CURVE_CRYPTO。
    mapping(address => uint8) public approvedPool;

    address private _expected;
    bool private _running;
    bool private _v4Unlocked;

    event Executed(address indexed startToken, uint256 amountIn, uint256 profit, uint256 bribeWei);
    event OperatorChanged(address indexed operator);
    event FactoryChanged(address indexed factory, uint8 kind, uint16 fee);
    event ApprovedPoolChanged(address indexed pool, uint8 kind);

    error NotOwner();
    error NotOperator();
    error Expired();
    error BadPath();
    error BadPool();
    error BadCallback();
    error TransferFailed();
    error NoProfit(uint256 balanceAfter, uint256 balanceBefore);

    constructor(
        address owner_,
        address operator_,
        address weth_,
        address morpho_,
        address balancerVault_,
        address poolManager_,
        address[] memory factories,
        uint8[] memory kinds,
        uint16[] memory fees,
        address[] memory approvedPools,
        uint8[] memory approvedKinds
    ) {
        if (
            owner_ == address(0) || weth_ == address(0)
                || factories.length != kinds.length || factories.length != fees.length
                || approvedPools.length != approvedKinds.length
        ) revert BadPath();
        owner = owner_;
        weth = weth_;
        morpho = morpho_;
        balancerVault = balancerVault_;
        poolManager = poolManager_;
        operator = operator_;
        emit OperatorChanged(operator_);
        for (uint256 i = 0; i < factories.length; i++) _setFactory(factories[i], kinds[i], fees[i]);
        for (uint256 i = 0; i < approvedPools.length; i++) _setApprovedPool(approvedPools[i], approvedKinds[i]);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// 仅接受 WETH 解包或 Uniswap v4 PoolManager 支付的原生 ETH。
    receive() external payable {
        if (msg.sender != weth && msg.sender != poolManager) revert BadCallback();
    }

    function setOperator(address operator_) external onlyOwner {
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    function setFactory(address factory, uint8 kind, uint16 fee) external onlyOwner {
        _setFactory(factory, kind, fee);
    }

    function setApprovedPool(address pool, uint8 kind) external onlyOwner {
        _setApprovedPool(pool, kind);
    }

    function rescue(address token) external onlyOwner {
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal > 0) _send(token, owner, bal);
    }

    function rescueETH() external onlyOwner {
        uint256 bal = address(this).balance;
        if (bal > 0) {
            (bool ok,) = owner.call{value: bal}("");
            if (!ok) revert TransferFailed();
        }
    }

    /// 沿 hops 执行 2–4 跳原子套利，返回 (归 owner 的净利, 付给 block.coinbase 的 ETH 贿赂)。
    function execute(Hop[] calldata hops, ExecParams calldata p) external returns (uint256 netProfit, uint256 bribePaid) {
        if (msg.sender != operator) revert NotOperator();
        if (block.number > p.deadlineBlock) revert Expired();
        if (_running) revert BadCallback();
        uint256 count = hops.length;
        if (count < 2 || count > 4 || p.amountIn == 0 || p.amountIn > uint256(type(int256).max)) revert BadPath();
        if (p.flashSource > FLASH_BALANCER || p.bribeBps > MAX_BRIBE_BPS) revert BadPath();

        address start = hops[0].tokenIn;
        if (hops[count - 1].tokenOut != start) revert BadPath();
        if ((p.bribeWei > 0 || p.bribeBps > 0) && start != weth) revert BadPath();

        Hop[] memory allHops = new Hop[](count);
        for (uint256 i = 0; i < count; i++) {
            if (i > 0 && hops[i].tokenIn != hops[i - 1].tokenOut) revert BadPath();
            uint8 hopKind = _check(hops[i]);
            // Balancer v2 Vault 带有全局防重入锁，不可在 Balancer 闪电贷回调内再调 Vault.swap。
            if (p.flashSource == FLASH_BALANCER && hopKind == KIND_BALANCER_V2) revert BadPath();
            allHops[i] = hops[i];
        }

        _running = true;
        uint256 balanceBefore = IERC20(start).balanceOf(address(this));

        if (p.flashSource == FLASH_HOP0) {
            Hop[] memory rest = new Hop[](count - 1);
            for (uint256 i = 1; i < count; i++) rest[i - 1] = allHops[i];
            uint8 kind0 = _kindOf(allHops[0]);
            if (kind0 == KIND_V4) {
                _expected = poolManager;
                IV4PoolManager(poolManager).unlock(abi.encode(uint8(1), allHops[0], rest, p.amountIn));
                if (_expected != address(0)) revert BadCallback();
            } else if (kind0 == KIND_V2 || kind0 == KIND_V3) {
                _swap(allHops[0], p.amountIn, true, abi.encode(rest, start, p.amountIn));
            } else {
                revert BadPath();
            }
        } else if (p.flashSource == FLASH_MORPHO) {
            if (morpho == address(0)) revert BadPath();
            _expected = morpho;
            IMorpho(morpho).flashLoan(start, p.amountIn, abi.encode(allHops, start, p.amountIn));
            if (_expected != address(0)) revert BadCallback();
            _safeApprove(start, morpho, 0);
        } else {
            if (balancerVault == address(0)) revert BadPath();
            address[] memory tokens = new address[](1);
            uint256[] memory amounts = new uint256[](1);
            tokens[0] = start;
            amounts[0] = p.amountIn;
            _expected = balancerVault;
            IBalancerVault(balancerVault).flashLoan(address(this), tokens, amounts, abi.encode(allHops, start, p.amountIn));
            if (_expected != address(0)) revert BadCallback();
        }

        _running = false;
        uint256 balanceAfter = IERC20(start).balanceOf(address(this));
        if (balanceAfter < balanceBefore) revert NoProfit(balanceAfter, balanceBefore);

        uint256 grossProfit = balanceAfter - balanceBefore;
        uint256 pctBribe = (grossProfit * p.bribeBps) / FEE_DENOMINATOR;
        bribePaid = pctBribe > p.bribeWei ? pctBribe : p.bribeWei;
        if (grossProfit < bribePaid || grossProfit - bribePaid < p.minProfit) {
            revert NoProfit(balanceAfter, balanceBefore);
        }
        netProfit = grossProfit - bribePaid;

        if (bribePaid > 0) {
            IWETH(weth).withdraw(bribePaid);
            (bool paid,) = block.coinbase.call{value: bribePaid}("");
            if (!paid) revert TransferFailed();
        }
        uint256 remain = IERC20(start).balanceOf(address(this));
        if (remain > 0) _send(start, owner, remain);
        emit Executed(start, p.amountIn, netProfit, bribePaid);
    }

    // -------------------------------------------------------------------------
    // 各类池子与闪电贷回调（均严格校验 msg.sender == _expected）
    // -------------------------------------------------------------------------

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _v3Callback(amount0Delta, amount1Delta, data);
    }

    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _v3Callback(amount0Delta, amount1Delta, data);
    }

    function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external {
        _v2Callback(sender, amount0, amount1, data);
    }

    function pancakeCall(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external {
        _v2Callback(sender, amount0, amount1, data);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != _expected || msg.sender != poolManager || !_running) revert BadCallback();
        _expected = address(0);
        _v4Unlocked = true;
        uint8 mode = abi.decode(data, (uint8));
        bytes memory ret;
        if (mode == 1) {
            (, Hop memory firstHop, Hop[] memory rest, uint256 amountIn) = abi.decode(data, (uint8, Hop, Hop[], uint256));
            (address cIn, address cOut, uint256 owed, uint256 outAmount) = _v4ExecSwap(firstHop, amountIn);
            _v4Take(cOut, outAmount);
            _run(rest, outAmount);
            _v4Settle(cIn, owed);
            ret = "";
        } else if (mode == 2) {
            (, Hop memory hop, uint256 amountIn) = abi.decode(data, (uint8, Hop, uint256));
            (address cIn, address cOut, uint256 owed, uint256 outAmount) = _v4ExecSwap(hop, amountIn);
            _v4Settle(cIn, owed);
            _v4Take(cOut, outAmount);
            ret = abi.encode(outAmount);
        } else {
            revert BadCallback();
        }
        _v4Unlocked = false;
        return ret;
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        if (msg.sender != _expected || msg.sender != morpho || !_running) revert BadCallback();
        _expected = address(0);
        (Hop[] memory allHops, address token, uint256 amountIn) = abi.decode(data, (Hop[], address, uint256));
        if (assets != amountIn) revert BadCallback();
        _run(allHops, assets);
        _safeApprove(token, morpho, assets);
    }

    function receiveFlashLoan(address[] calldata tokens, uint256[] calldata amounts, uint256[] calldata feeAmounts, bytes calldata data) external {
        if (msg.sender != _expected || msg.sender != balancerVault || !_running) revert BadCallback();
        _expected = address(0);
        (Hop[] memory allHops, address token, uint256 amountIn) = abi.decode(data, (Hop[], address, uint256));
        if (tokens.length != 1 || tokens[0] != token || amounts[0] != amountIn) revert BadCallback();
        _run(allHops, amounts[0]);
        _send(token, balancerVault, amounts[0] + feeAmounts[0]);
    }

    // -------------------------------------------------------------------------
    // 内部兑换逻辑
    // -------------------------------------------------------------------------

    function _v3Callback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) private {
        if (msg.sender != _expected || !_running) revert BadCallback();
        _expected = address(0);
        if (amount0Delta <= 0 && amount1Delta <= 0) revert BadCallback();
        (Hop[] memory rest, address tokenIn,) = abi.decode(data, (Hop[], address, uint256));
        (uint256 owed, uint256 received) = amount0Delta > 0
            ? (uint256(amount0Delta), uint256(-amount1Delta))
            : (uint256(amount1Delta), uint256(-amount0Delta));
        address pool = msg.sender;
        if (rest.length > 0) _run(rest, received);
        _send(tokenIn, pool, owed);
    }

    function _v2Callback(address sender, uint256 amount0, uint256 amount1, bytes calldata data) private {
        if (msg.sender != _expected || sender != address(this) || !_running) revert BadCallback();
        _expected = address(0);
        (Hop[] memory rest, address tokenIn, uint256 amountIn) = abi.decode(data, (Hop[], address, uint256));
        address pool = msg.sender;
        _run(rest, amount0 > 0 ? amount0 : amount1);
        _send(tokenIn, pool, amountIn);
    }

    function _run(Hop[] memory hops, uint256 amount) private {
        Hop[] memory empty = new Hop[](0);
        for (uint256 i = 0; i < hops.length; i++) {
            bytes memory payOnly = abi.encode(empty, hops[i].tokenIn, uint256(0));
            amount = _swap(hops[i], amount, false, payOnly);
        }
    }

    function _swap(Hop memory hop, uint256 amountIn, bool flash, bytes memory data) private returns (uint256 amountOut) {
        uint8 kind = _kindOf(hop);
        if (kind == KIND_V3) {
            if (amountIn > uint256(type(int256).max)) revert BadPool();
            bool zeroForOne = hop.tokenIn < hop.tokenOut;
            _expected = hop.pool;
            (int256 amount0, int256 amount1) = IV3Pool(hop.pool).swap(
                address(this), zeroForOne, int256(amountIn),
                zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE, data
            );
            if (_expected != address(0)) revert BadCallback();
            int256 out = zeroForOne ? amount1 : amount0;
            if (out >= 0) revert BadPool();
            amountOut = uint256(-out);
        } else if (kind == KIND_V2) {
            amountOut = _v2AmountOut(hop, amountIn);
            if (amountOut == 0) revert BadPool();
            (uint256 out0, uint256 out1) = hop.tokenIn < hop.tokenOut ? (uint256(0), amountOut) : (amountOut, uint256(0));
            if (flash) {
                _expected = hop.pool;
                IV2Pair(hop.pool).swap(out0, out1, address(this), data);
                if (_expected != address(0)) revert BadCallback();
            } else {
                _send(hop.tokenIn, hop.pool, amountIn);
                IV2Pair(hop.pool).swap(out0, out1, address(this), "");
            }
        } else if (kind == KIND_V4) {
            if (_v4Unlocked) {
                (address cIn, address cOut, uint256 owed, uint256 outAmount) = _v4ExecSwap(hop, amountIn);
                _v4Settle(cIn, owed);
                _v4Take(cOut, outAmount);
                amountOut = outAmount;
            } else {
                _expected = poolManager;
                bytes memory ret = IV4PoolManager(poolManager).unlock(abi.encode(uint8(2), hop, amountIn));
                if (_expected != address(0)) revert BadCallback();
                amountOut = abi.decode(ret, (uint256));
            }
        } else if (kind == KIND_CURVE_STABLE || kind == KIND_CURVE_CRYPTO) {
            uint8 idxIn = uint8(uint256(hop.extra));
            uint8 idxOut = uint8(uint256(hop.extra) >> 8);
            uint256 balBefore = IERC20(hop.tokenOut).balanceOf(address(this));
            _safeApprove(hop.tokenIn, hop.pool, amountIn);
            bytes memory callBytes = kind == KIND_CURVE_STABLE
                ? abi.encodeWithSignature("exchange(int128,int128,uint256,uint256)", int128(uint128(idxIn)), int128(uint128(idxOut)), amountIn, uint256(1))
                : abi.encodeWithSignature("exchange(uint256,uint256,uint256,uint256)", uint256(idxIn), uint256(idxOut), amountIn, uint256(1));
            (bool ok,) = hop.pool.call(callBytes);
            if (!ok) revert BadPool();
            _safeApprove(hop.tokenIn, hop.pool, 0);
            uint256 balAfter = IERC20(hop.tokenOut).balanceOf(address(this));
            if (balAfter <= balBefore) revert BadPool();
            amountOut = balAfter - balBefore;
        } else if (kind == KIND_BALANCER_V2) {
            _safeApprove(hop.tokenIn, balancerVault, amountIn);
            IBalancerVault.SingleSwap memory single = IBalancerVault.SingleSwap({
                poolId: hop.extra,
                kind: 0, // GIVEN_IN
                assetIn: hop.tokenIn,
                assetOut: hop.tokenOut,
                amount: amountIn,
                userData: ""
            });
            IBalancerVault.FundManagement memory funds = IBalancerVault.FundManagement({
                sender: address(this),
                fromInternalBalance: false,
                recipient: payable(address(this)),
                toInternalBalance: false
            });
            amountOut = IBalancerVault(balancerVault).swap(single, funds, 1, block.timestamp);
            _safeApprove(hop.tokenIn, balancerVault, 0);
            if (amountOut == 0) revert BadPool();
        } else {
            revert BadPool();
        }
    }

    function _v4ExecSwap(Hop memory hop, uint256 amountIn) private returns (address cIn, address cOut, uint256 owed, uint256 outAmount) {
        if (amountIn > uint256(type(int256).max)) revert BadPool();
        uint256 packed = uint256(hop.extra);
        uint24 fee = uint24(packed);
        int24 tickSpacing = int24(uint24(packed >> 24));
        bool isNativeEth = ((packed >> 48) & 1) == 1;
        cIn = (isNativeEth && hop.tokenIn == weth) ? address(0) : hop.tokenIn;
        cOut = (isNativeEth && hop.tokenOut == weth) ? address(0) : hop.tokenOut;
        (address c0, address c1) = cIn < cOut ? (cIn, cOut) : (cOut, cIn);
        bool zeroForOne = cIn == c0;
        V4PoolKey memory key = V4PoolKey({
            currency0: c0,
            currency1: c1,
            fee: fee,
            tickSpacing: tickSpacing,
            hooks: address(0)
        });
        V4SwapParams memory sp = V4SwapParams({
            zeroForOne: zeroForOne,
            // Uniswap v4 exact-input 约定为负数
            amountSpecified: -int256(amountIn),
            sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE
        });
        int256 delta = IV4PoolManager(poolManager).swap(key, sp, "");
        int128 d0;
        int128 d1;
        assembly ("memory-safe") {
            d0 := sar(128, delta)
            d1 := signextend(15, delta)
        }
        (int128 inDelta, int128 outDelta) = zeroForOne ? (d0, d1) : (d1, d0);
        if (inDelta >= 0 || outDelta <= 0) revert BadPool();
        owed = uint256(int256(-inDelta));
        outAmount = uint256(int256(outDelta));
    }

    function _v4Take(address currency, uint256 amount) private {
        IV4PoolManager(poolManager).take(currency, address(this), amount);
        if (currency == address(0)) IWETH(weth).deposit{value: amount}();
    }

    function _v4Settle(address currency, uint256 amount) private {
        if (currency == address(0)) {
            IWETH(weth).withdraw(amount);
            IV4PoolManager(poolManager).settle{value: amount}();
        } else {
            IV4PoolManager(poolManager).sync(currency);
            _send(currency, poolManager, amount);
            IV4PoolManager(poolManager).settle();
        }
    }

    function _v2AmountOut(Hop memory hop, uint256 amountIn) private view returns (uint256) {
        (uint112 reserve0, uint112 reserve1,) = IV2Pair(hop.pool).getReserves();
        (uint256 reserveIn, uint256 reserveOut) = hop.tokenIn < hop.tokenOut
            ? (uint256(reserve0), uint256(reserve1))
            : (uint256(reserve1), uint256(reserve0));
        if (reserveIn == 0 || reserveOut == 0) return 0;
        uint256 withFee = amountIn * (FEE_DENOMINATOR - factoryFee[hop.factory]);
        return withFee * reserveOut / (reserveIn * FEE_DENOMINATOR + withFee);
    }

    function _kindOf(Hop memory hop) private view returns (uint8) {
        if (hop.factory == address(0)) return approvedPool[hop.pool];
        if (poolManager != address(0) && hop.factory == poolManager) return KIND_V4;
        if (balancerVault != address(0) && hop.factory == balancerVault) return KIND_BALANCER_V2;
        return factoryKind[hop.factory];
    }

    /// 严格核验池子归属登记工厂 / Singleton / owner 白名单，并校验代币对匹配。
    function _check(Hop calldata hop) private view returns (uint8 kind) {
        if (hop.tokenIn == address(0) || hop.tokenOut == address(0) || hop.tokenIn == hop.tokenOut) revert BadPool();
        kind = _kindOf(hop);
        if (kind == KIND_V2 || kind == KIND_V3) {
            address token0 = IPoolTokens(hop.pool).token0();
            address token1 = IPoolTokens(hop.pool).token1();
            if (!((hop.tokenIn == token0 && hop.tokenOut == token1) || (hop.tokenIn == token1 && hop.tokenOut == token0))) revert BadPool();
            if (kind == KIND_V2) {
                if (IV2Factory(hop.factory).getPair(token0, token1) != hop.pool) revert BadPool();
            } else {
                if (IV3Factory(hop.factory).getPool(token0, token1, IV3Pool(hop.pool).fee()) != hop.pool) revert BadPool();
            }
        } else if (kind == KIND_V4) {
            if (poolManager == address(0) || hop.pool != poolManager || hop.factory != poolManager) revert BadPool();
            uint256 packed = uint256(hop.extra);
            bool isNativeEth = ((packed >> 48) & 1) == 1;
            if ((packed >> 49) != 0) revert BadPool();
            if (isNativeEth && hop.tokenIn != weth && hop.tokenOut != weth) revert BadPool();
            int24 spacing = int24(uint24(packed >> 24));
            if (spacing <= 0) revert BadPool();
        } else if (kind == KIND_CURVE_STABLE || kind == KIND_CURVE_CRYPTO) {
            uint256 packed = uint256(hop.extra);
            uint8 idxIn = uint8(packed);
            uint8 idxOut = uint8(packed >> 8);
            if (idxIn == idxOut || (packed >> 16) != 0) revert BadPool();
            if (hop.factory != address(0)) {
                if (kind == KIND_CURVE_STABLE) {
                    if (ICurveStableFactory(hop.factory).get_n_coins(hop.pool) < 2) revert BadPool();
                } else {
                    (bool ok, bytes memory raw) = hop.factory.staticcall(abi.encodeWithSignature("get_coins(address)", hop.pool));
                    if (!ok || raw.length < 64) revert BadPool();
                    // 静态 address[2]/address[3] 首字为 coin0；动态 address[] 首字为 offset(0x20) 次字为 length>=2。
                    uint256 w0;
                    uint256 w1;
                    assembly ("memory-safe") {
                        w0 := mload(add(raw, 32))
                        w1 := mload(add(raw, 64))
                    }
                    if (w0 == 0 || (w0 == 32 && w1 < 2)) revert BadPool();
                }
            } else if (approvedPool[hop.pool] != kind) {
                revert BadPool();
            }
            if (ICurvePool(hop.pool).coins(uint256(idxIn)) != hop.tokenIn || ICurvePool(hop.pool).coins(uint256(idxOut)) != hop.tokenOut) {
                revert BadPool();
            }
        } else if (kind == KIND_BALANCER_V2) {
            if (balancerVault == address(0) || hop.factory != balancerVault || hop.extra == bytes32(0)) revert BadPool();
            (address registered,) = IBalancerVault(balancerVault).getPool(hop.extra);
            if (registered == address(0) || registered != hop.pool) revert BadPool();
        } else {
            revert BadPool();
        }
    }

    function _setFactory(address factory, uint8 kind, uint16 fee) private {
        if (factory == address(0) || factory == poolManager || factory == balancerVault || factory == morpho || kind > KIND_CURVE_CRYPTO || kind == KIND_V4) revert BadPath();
        if (kind == KIND_V2 ? (fee == 0 || fee >= 1_000) : fee != 0) revert BadPath();
        factoryKind[factory] = kind;
        factoryFee[factory] = fee;
        emit FactoryChanged(factory, kind, fee);
    }

    function _setApprovedPool(address pool, uint8 kind) private {
        if (pool == address(0)) revert BadPath();
        if (kind != KIND_NONE && kind != KIND_CURVE_STABLE && kind != KIND_CURVE_CRYPTO) revert BadPath();
        approvedPool[pool] = kind;
        emit ApprovedPoolChanged(pool, kind);
    }

    /// 兼容 USDT（无返回值 & 非零额度覆写前须先归零）的 ERC-20 安全授权。
    function _safeApprove(address token, address spender, uint256 amount) private {
        if (amount > 0 && IERC20(token).allowance(address(this), spender) != 0) {
            (bool okZero, bytes memory resZero) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, uint256(0)));
            if (!okZero || (resZero.length != 0 && !abi.decode(resZero, (bool))) || (resZero.length == 0 && token.code.length == 0)) revert TransferFailed();
        }
        (bool ok, bytes memory result) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!ok || (result.length != 0 && !abi.decode(result, (bool))) || (result.length == 0 && token.code.length == 0)) revert TransferFailed();
    }

    /// 兼容无返回值代币（如 USDT）的安全转账。
    function _send(address token, address to, uint256 amount) private {
        (bool ok, bytes memory result) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (result.length != 0 && !abi.decode(result, (bool))) || (result.length == 0 && token.code.length == 0)) revert TransferFailed();
    }
}

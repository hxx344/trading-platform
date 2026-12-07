// SPDX-License-Identifier: UNLICENSED
// 仅用于 test/mev-contract.test.ts 的以太坊主网多协议替身合约：
// - MockToken（支持 USDT 无返回值与非零覆写禁止）
// - MockWETH（真实 ETH deposit / withdraw）
// - MockV2Pair / MockV3Pool / MockFactory
// - MockV4PoolManager（完整 unlock/unlockCallback/swap/take/sync/settle、BalanceDelta 位打包与原生 ETH 支持）
// - MockCurvePool / MockCurveFactory（Stable int128 含旧版无返回值模式、Crypto uint256 模式）
// - MockBalancerVault（含全局 nonReentrant 防重入锁、getPool、swap 与 0 费 flashLoan）
// - MockMorpho（0 费 flashLoan + transferFrom 收回）
// - EvilPool（对所有回调发起未授权恶意调用）
pragma solidity 0.8.30;

interface IV3Callback { function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external; }
interface IPancakeV3Callback { function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external; }
interface IV2Callee { function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external; }
interface IPancakeCallee { function pancakeCall(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external; }
interface IV4UnlockCallback { function unlockCallback(bytes calldata data) external returns (bytes memory); }
interface IMorphoCallback { function onMorphoFlashLoan(uint256 assets, bytes calldata data) external; }
interface IBalancerCallback { function receiveFlashLoan(address[] calldata tokens, uint256[] calldata amounts, uint256[] calldata feeAmounts, bytes calldata data) external; }

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    /// 为真时 transfer/approve 不返回值（USDT 风格）。
    bool public immutable silent;
    /// 为真时非零额度覆写非零额度直接回滚（主网 USDT 严格校验）。
    bool public immutable strictApprove;

    constructor(bool silent_, bool strictApprove_) {
        silent = silent_;
        strictApprove = strictApprove_;
    }

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }

    function approve(address spender, uint256 amount) external {
        if (strictApprove && amount != 0 && allowance[msg.sender][spender] != 0) revert("USDT_NONZERO");
        allowance[msg.sender][spender] = amount;
        if (!silent) {
            assembly { mstore(0, 1) return(0, 32) }
        }
    }

    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (!silent) {
            assembly { mstore(0, 1) return(0, 32) }
        }
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(balanceOf[from] >= amount, "balance");
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        if (!silent) {
            assembly { mstore(0, 1) return(0, 32) }
        }
    }
}

contract MockWETH {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    receive() external payable { balanceOf[msg.sender] += msg.value; }
    function deposit() external payable { balanceOf[msg.sender] += msg.value; }
    function mint(address to, uint256 amount) external payable { balanceOf[to] += amount; }

    function withdraw(uint256 wad) external {
        require(balanceOf[msg.sender] >= wad, "weth_balance");
        balanceOf[msg.sender] -= wad;
        (bool ok,) = msg.sender.call{value: wad}("");
        require(ok, "eth_send");
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "weth_balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "weth_balance");
        require(allowance[from][msg.sender] >= amount, "weth_allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

interface IBal {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external;
    function transferFrom(address, address, uint256) external;
}

contract MockV2Pair {
    address public immutable token0;
    address public immutable token1;
    uint256 public immutable feeBps;
    bool public immutable pancake;
    uint112 private reserve0;
    uint112 private reserve1;
    bool private locked;

    constructor(address a, address b, uint256 feeBps_, bool pancake_) {
        (token0, token1) = a < b ? (a, b) : (b, a);
        feeBps = feeBps_;
        pancake = pancake_;
    }

    function sync() external {
        reserve0 = uint112(IBal(token0).balanceOf(address(this)));
        reserve1 = uint112(IBal(token1).balanceOf(address(this)));
    }

    function getReserves() external view returns (uint112, uint112, uint32) { return (reserve0, reserve1, 0); }

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external {
        require(!locked, "LOK");
        locked = true;
        require(amount0Out > 0 || amount1Out > 0, "IOA");
        require(amount0Out < reserve0 && amount1Out < reserve1, "IL");
        if (amount0Out > 0) _tx(token0, to, amount0Out);
        if (amount1Out > 0) _tx(token1, to, amount1Out);
        if (data.length > 0) {
            if (pancake) IPancakeCallee(to).pancakeCall(msg.sender, amount0Out, amount1Out, data);
            else IV2Callee(to).uniswapV2Call(msg.sender, amount0Out, amount1Out, data);
        }
        uint256 b0 = IBal(token0).balanceOf(address(this));
        uint256 b1 = IBal(token1).balanceOf(address(this));
        uint256 in0 = b0 > reserve0 - amount0Out ? b0 - (reserve0 - amount0Out) : 0;
        uint256 in1 = b1 > reserve1 - amount1Out ? b1 - (reserve1 - amount1Out) : 0;
        require(in0 > 0 || in1 > 0, "IIA");
        require((b0 * 10_000 - in0 * feeBps) * (b1 * 10_000 - in1 * feeBps) >= uint256(reserve0) * reserve1 * 100_000_000, "K");
        reserve0 = uint112(b0);
        reserve1 = uint112(b1);
        locked = false;
    }

    function _tx(address token, address to, uint256 amt) private {
        (bool ok,) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amt));
        require(ok, "tx");
    }
}

contract MockV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;
    uint256 public reserve0;
    uint256 public reserve1;
    bool private locked;
    bool public pancake;

    constructor(address a, address b, uint24 fee_) {
        (token0, token1) = a < b ? (a, b) : (b, a);
        fee = fee_;
    }

    function sync() external {
        reserve0 = IBal(token0).balanceOf(address(this));
        reserve1 = IBal(token1).balanceOf(address(this));
    }

    function setPancake(bool value) external { pancake = value; }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data) external returns (int256 amount0, int256 amount1) {
        require(!locked, "LOK");
        require(amountSpecified > 0, "exact in");
        locked = true;
        uint256 amountOut = _quoteOut(zeroForOne, uint256(amountSpecified));
        _tx(zeroForOne ? token1 : token0, recipient, amountOut);
        (amount0, amount1) = zeroForOne ? (amountSpecified, -int256(amountOut)) : (-int256(amountOut), amountSpecified);
        address tIn = zeroForOne ? token0 : token1;
        uint256 beforeBal = IBal(tIn).balanceOf(address(this));
        if (pancake) IPancakeV3Callback(msg.sender).pancakeV3SwapCallback(amount0, amount1, data);
        else IV3Callback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
        require(IBal(tIn).balanceOf(address(this)) >= beforeBal + uint256(amountSpecified), "IIA");
        reserve0 = IBal(token0).balanceOf(address(this));
        reserve1 = IBal(token1).balanceOf(address(this));
        locked = false;
    }

    function _quoteOut(bool zeroForOne, uint256 amountIn) private view returns (uint256) {
        (uint256 rIn, uint256 rOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        uint256 net = amountIn * (1_000_000 - fee) / 1_000_000;
        return rOut * net / (rIn + net);
    }

    function _tx(address token, address to, uint256 amt) private {
        (bool ok,) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amt));
        require(ok, "tx");
    }
}

contract MockFactory {
    mapping(bytes32 => address) private byFee;
    mapping(bytes32 => address) private pairs;

    function registerFee(address pool) external {
        MockV3Pool target = MockV3Pool(pool);
        byFee[keccak256(abi.encode(target.token0(), target.token1(), target.fee()))] = pool;
    }

    function registerPair(address pool) external {
        MockV2Pair target = MockV2Pair(pool);
        pairs[keccak256(abi.encode(target.token0(), target.token1()))] = pool;
    }

    function getPair(address a, address b) external view returns (address) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        return pairs[keccak256(abi.encode(t0, t1))];
    }

    function getPool(address a, address b, uint24 fee) external view returns (address) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        return byFee[keccak256(abi.encode(t0, t1, fee))];
    }
}

struct MockV4PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct MockV4SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

contract MockV4PoolManager {
    struct PoolState { uint256 r0; uint256 r1; bool exists; }
    mapping(bytes32 => PoolState) public pools;
    bool private unlocked;
    mapping(address => int256) private deltas;
    address[] private touched;
    mapping(address => bool) private isTouched;
    address private syncedCurrency;
    uint256 private syncedBalance;

    receive() external payable {}

    function initPool(MockV4PoolKey calldata key, uint256 r0, uint256 r1) external {
        bytes32 id = keccak256(abi.encode(key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks));
        pools[id] = PoolState({ r0: r0, r1: r1, exists: true });
    }

    function unlock(bytes calldata data) external returns (bytes memory) {
        require(!unlocked, "ALREADY_UNLOCKED");
        unlocked = true;
        bytes memory ret = IV4UnlockCallback(msg.sender).unlockCallback(data);
        for (uint256 i = 0; i < touched.length; i++) {
            address c = touched[i];
            require(deltas[c] == 0, "NONZERO_DELTA");
            isTouched[c] = false;
        }
        delete touched;
        unlocked = false;
        return ret;
    }

    function swap(MockV4PoolKey calldata key, MockV4SwapParams calldata params, bytes calldata) external returns (int256 delta) {
        require(unlocked, "LOCKED");
        require(key.hooks == address(0), "HOOKS_UNSUPPORTED");
        require(params.amountSpecified < 0, "EXACT_IN_ONLY");
        bytes32 id = keccak256(abi.encode(key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks));
        PoolState storage st = pools[id];
        require(st.exists, "NO_POOL");
        uint256 amountIn = uint256(-params.amountSpecified);
        (uint256 rIn, uint256 rOut) = params.zeroForOne ? (st.r0, st.r1) : (st.r1, st.r0);
        uint256 net = amountIn * (1_000_000 - key.fee) / 1_000_000;
        uint256 amountOut = rOut * net / (rIn + net);
        if (params.zeroForOne) {
            st.r0 += amountIn;
            st.r1 -= amountOut;
            _account(key.currency0, -int256(amountIn));
            _account(key.currency1, int256(amountOut));
            delta = _pack(-int128(int256(amountIn)), int128(int256(amountOut)));
        } else {
            st.r1 += amountIn;
            st.r0 -= amountOut;
            _account(key.currency1, -int256(amountIn));
            _account(key.currency0, int256(amountOut));
            delta = _pack(int128(int256(amountOut)), -int128(int256(amountIn)));
        }
    }

    function take(address currency, address to, uint256 amount) external {
        require(unlocked, "LOCKED");
        _account(currency, -int256(amount));
        if (currency == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            require(ok, "eth_take");
        } else {
            (bool ok,) = currency.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
            require(ok, "erc20_take");
        }
    }

    function sync(address currency) external {
        require(unlocked, "LOCKED");
        syncedCurrency = currency;
        syncedBalance = IBal(currency).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        require(unlocked, "LOCKED");
        if (msg.value > 0) {
            paid = msg.value;
            _account(address(0), int256(paid));
        } else {
            uint256 bal = IBal(syncedCurrency).balanceOf(address(this));
            require(bal >= syncedBalance, "underpay");
            paid = bal - syncedBalance;
            _account(syncedCurrency, int256(paid));
            syncedCurrency = address(0);
            syncedBalance = 0;
        }
    }

    function _account(address c, int256 d) private {
        if (!isTouched[c]) { isTouched[c] = true; touched.push(c); }
        deltas[c] += d;
    }

    function _pack(int128 a0, int128 a1) private pure returns (int256 result) {
        assembly {
            result := or(shl(128, a0), and(a1, 0xffffffffffffffffffffffffffffffff))
        }
    }
}

contract MockCurvePool {
    address[] public coinList;
    uint256[] public reserves;
    uint256 public immutable feeBps;
    bool public immutable cryptoMode;
    bool public immutable voidReturn;

    constructor(address[] memory coins_, uint256 feeBps_, bool cryptoMode_, bool voidReturn_) {
        coinList = coins_;
        reserves = new uint256[](coins_.length);
        feeBps = feeBps_;
        cryptoMode = cryptoMode_;
        voidReturn = voidReturn_;
    }

    function coins(uint256 i) external view returns (address) { return coinList[i]; }

    function sync() external {
        for (uint256 i = 0; i < coinList.length; i++) {
            reserves[i] = IBal(coinList[i]).balanceOf(address(this));
        }
    }

    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external {
        require(!cryptoMode, "use_crypto");
        uint256 dy = _doExchange(uint256(uint128(i)), uint256(uint128(j)), dx, minDy);
        if (!voidReturn) {
            assembly { mstore(0, dy) return(0, 32) }
        }
    }

    function exchange(uint256 i, uint256 j, uint256 dx, uint256 minDy) external returns (uint256) {
        require(cryptoMode, "use_stable");
        return _doExchange(i, j, dx, minDy);
    }

    function _doExchange(uint256 i, uint256 j, uint256 dx, uint256 minDy) private returns (uint256 dy) {
        address tIn = coinList[i];
        address tOut = coinList[j];
        (bool okIn,) = tIn.call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), dx));
        require(okIn, "pull");
        uint256 net = dx * (10_000 - feeBps) / 10_000;
        dy = reserves[j] * net / (reserves[i] + net);
        require(dy >= minDy, "slip");
        reserves[i] += dx;
        reserves[j] -= dy;
        (bool okOut,) = tOut.call(abi.encodeWithSelector(0xa9059cbb, msg.sender, dy));
        require(okOut, "push");
    }
}

contract MockCurveFactory {
    mapping(address => address[]) private poolCoins;
    bool public immutable staticTwoCoins;

    constructor(bool staticTwoCoins_) { staticTwoCoins = staticTwoCoins_; }

    function register(address pool, address[] calldata coins_) external {
        poolCoins[pool] = coins_;
    }

    function get_n_coins(address pool) external view returns (uint256) {
        return poolCoins[pool].length;
    }

    function get_coins(address pool) external view {
        address[] storage c = poolCoins[pool];
        if (staticTwoCoins) {
            address c0 = c.length > 0 ? c[0] : address(0);
            address c1 = c.length > 1 ? c[1] : address(0);
            bytes memory encoded = abi.encode(c0, c1);
            assembly { return(add(encoded, 32), mload(encoded)) }
        } else {
            bytes memory encoded = abi.encode(c);
            assembly { return(add(encoded, 32), mload(encoded)) }
        }
    }
}

contract MockBalancerVault {
    struct SingleSwap { bytes32 poolId; uint8 kind; address assetIn; address assetOut; uint256 amount; bytes userData; }
    struct FundManagement { address sender; bool fromInternalBalance; address payable recipient; bool toInternalBalance; }
    struct PoolData { address pool; address t0; address t1; uint256 r0; uint256 r1; uint256 feeBps; }
    mapping(bytes32 => PoolData) public pools;
    bool private locked;

    function registerPool(bytes32 poolId, address pool, address t0, address t1, uint256 r0, uint256 r1, uint256 feeBps) external {
        pools[poolId] = PoolData({ pool: pool, t0: t0, t1: t1, r0: r0, r1: r1, feeBps: feeBps });
    }

    function getPool(bytes32 poolId) external view returns (address, uint8) {
        return (pools[poolId].pool, 0);
    }

    function swap(SingleSwap calldata single, FundManagement calldata funds, uint256 limit, uint256) external returns (uint256 amountOut) {
        require(!locked, "BAL_REENTRANT");
        locked = true;
        PoolData storage p = pools[single.poolId];
        require(p.pool != address(0), "BAL_NO_POOL");
        bool forward = single.assetIn == p.t0 && single.assetOut == p.t1;
        require(forward || (single.assetIn == p.t1 && single.assetOut == p.t0), "BAL_TOKENS");
        (bool okIn,) = single.assetIn.call(abi.encodeWithSelector(0x23b872dd, funds.sender, address(this), single.amount));
        require(okIn, "pull");
        (uint256 rIn, uint256 rOut) = forward ? (p.r0, p.r1) : (p.r1, p.r0);
        uint256 net = single.amount * (10_000 - p.feeBps) / 10_000;
        amountOut = rOut * net / (rIn + net);
        require(amountOut >= limit, "BAL_LIMIT");
        if (forward) { p.r0 += single.amount; p.r1 -= amountOut; } else { p.r1 += single.amount; p.r0 -= amountOut; }
        (bool okOut,) = single.assetOut.call(abi.encodeWithSelector(0xa9059cbb, funds.recipient, amountOut));
        require(okOut, "push");
        locked = false;
    }

    function flashLoan(address recipient, address[] calldata tokens, uint256[] calldata amounts, bytes calldata userData) external {
        require(!locked, "BAL_REENTRANT");
        locked = true;
        uint256 beforeBal = IBal(tokens[0]).balanceOf(address(this));
        (bool okOut,) = tokens[0].call(abi.encodeWithSelector(0xa9059cbb, recipient, amounts[0]));
        require(okOut, "flash_send");
        uint256[] memory fees = new uint256[](tokens.length);
        IBalancerCallback(recipient).receiveFlashLoan(tokens, amounts, fees, userData);
        require(IBal(tokens[0]).balanceOf(address(this)) >= beforeBal, "flash_repay");
        locked = false;
    }
}

contract MockMorpho {
    function flashLoan(address token, uint256 assets, bytes calldata data) external {
        uint256 beforeBal = IBal(token).balanceOf(address(this));
        (bool okOut,) = token.call(abi.encodeWithSelector(0xa9059cbb, msg.sender, assets));
        require(okOut, "morpho_send");
        IMorphoCallback(msg.sender).onMorphoFlashLoan(assets, data);
        (bool okIn,) = token.call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), assets));
        require(okIn, "morpho_pull");
        require(IBal(token).balanceOf(address(this)) >= beforeBal, "morpho_repay");
    }
}

contract EvilPool {
    function callV3(address executor, bytes calldata data) external {
        IV3Callback(executor).uniswapV3SwapCallback(int256(1 ether), -int256(1), data);
    }
    function callPancakeV3(address executor, bytes calldata data) external {
        IPancakeV3Callback(executor).pancakeV3SwapCallback(int256(1 ether), -int256(1), data);
    }
    function callV2(address executor, bytes calldata data) external {
        IV2Callee(executor).uniswapV2Call(executor, 1, 0, data);
    }
    function callPancake(address executor, bytes calldata data) external {
        IPancakeCallee(executor).pancakeCall(executor, 1, 0, data);
    }
    function callV4Unlock(address executor, bytes calldata data) external {
        IV4UnlockCallback(executor).unlockCallback(data);
    }
    function callMorpho(address executor, bytes calldata data) external {
        IMorphoCallback(executor).onMorphoFlashLoan(1 ether, data);
    }
    function callBalancer(address executor, address token, bytes calldata data) external {
        address[] memory t = new address[](1);
        uint256[] memory a = new uint256[](1);
        uint256[] memory f = new uint256[](1);
        t[0] = token; a[0] = 1 ether; f[0] = 0;
        IBalancerCallback(executor).receiveFlashLoan(t, a, f, data);
    }
}

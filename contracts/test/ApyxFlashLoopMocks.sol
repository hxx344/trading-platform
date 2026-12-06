// SPDX-License-Identifier: UNLICENSED
// 专用于 test/apyx-flash-loop-contract.test.ts 的以太坊主网 EVM 模拟协议替身（不进入生产包）：
// - MockFlashERC20：支持 silent/USDT 非零先归零/粘性残余授权/重入钩子。
// - MockUnlockReceipt & MockFakeNft：完整还原灵魂绑定 ERC-721 _safeMint -> onERC721Received 与 claim(tokenId, receiver)。
// - MockApyUsd：完整还原 ERC-4626 convertToAssets / previewDeposit / deposit 与 redeemForReceipt。
// - MockFlashChainlinkCrOracle & MockMorphoOracle：可配置轮次/陈旧/故障与 Morpho 1e24 预言机价。
// - MockMorphoBlue：完整还原 accrueInterest / flashLoan(onMorphoFlashLoan) / supplyCollateral / borrow /
//   repay(onMorphoRepay) / withdrawCollateral / 100% 利用率场景与真实虚拟份额舍入。
// - MockCurvePool：模拟 Curve apxUSD/USDC 与 apyUSD/apxUSD 双池 get_dy / exchange。
// - MockAggregatorRouter：部署在 ParaSwap V6.2 / Pendle V4 主网地址，支持正常兑换与各类零信任攻防 PoC。
pragma solidity 0.8.30;

interface IMockERC20 {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function mint(address to, uint256 amount) external;
}

interface IMockERC721Receiver {
    function onERC721Received(
        address operator,
        address from,
        uint256 tokenId,
        bytes calldata data
    ) external returns (bytes4);
}

interface IMockMorphoCallbacks {
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external;
    function onMorphoRepay(uint256 assets, bytes calldata data) external;
}

interface IMockOraclePrice {
    function price() external view returns (uint256);
}

struct MockMarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

contract MockFlashERC20 {
    uint8 public decimals;
    bool public silent;
    bool public requireZeroReset;
    bool public stickyAllowance;
    address public reenterTarget;
    bytes public reenterData;
    bool public reenterAttempted;
    bool public reenterSucceeded;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function configure(uint8 decimals_, bool silent_, bool requireZeroReset_) external {
        decimals = decimals_;
        silent = silent_;
        requireZeroReset = requireZeroReset_;
    }

    function setStickyAllowance(bool flag) external {
        stickyAllowance = flag;
    }

    function setReenterHook(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
        reenterAttempted = false;
        reenterSucceeded = false;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function burn(address from, uint256 amount) external {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (requireZeroReset && amount != 0 && allowance[msg.sender][spender] != 0) {
            revert("must reset allowance to zero");
        }
        _maybeReenter();
        if (!(stickyAllowance && amount == 0)) {
            allowance[msg.sender][spender] = amount;
        }
        if (silent) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        _maybeReenter();
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (silent) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        require(balanceOf[from] >= amount, "balance");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        if (silent) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }

    function _maybeReenter() private {
        if (reenterTarget != address(0)) {
            address target = reenterTarget;
            bytes memory payload = reenterData;
            reenterTarget = address(0);
            reenterAttempted = true;
            (bool ok, ) = target.call(payload);
            reenterSucceeded = ok;
        }
    }
}

contract MockUnlockReceipt {
    address public apxUsd;
    address public apyUsd;
    uint256 public minDuration;
    uint256 public claimFeeBps;
    uint256 public nextTokenId;

    struct Receipt {
        address owner;
        uint256 assets;
        uint256 createdAt;
        uint256 claimableAt;
        bool claimed;
    }

    mapping(uint256 => Receipt) public receipts;

    function init(address apxUsd_, address apyUsd_, uint256 minDuration_, uint256 claimFeeBps_) external {
        apxUsd = apxUsd_;
        apyUsd = apyUsd_;
        minDuration = minDuration_;
        claimFeeBps = claimFeeBps_;
    }

    function setClaimFeeBps(uint256 bps) external {
        claimFeeBps = bps;
    }

    function ownerOf(uint256 tokenId) external view returns (address) {
        Receipt storage r = receipts[tokenId];
        require(r.owner != address(0) && !r.claimed, "no token");
        return r.owner;
    }

    function mintFor(address to, uint256 assets) external returns (uint256 tokenId) {
        tokenId = ++nextTokenId;
        receipts[tokenId] = Receipt({
            owner: to,
            assets: assets,
            createdAt: block.timestamp,
            claimableAt: block.timestamp + minDuration,
            claimed: false
        });
        if (to.code.length > 0) {
            bytes4 retval = IMockERC721Receiver(to).onERC721Received(msg.sender, address(0), tokenId, "");
            require(retval == 0x150b7a02, "ERC721InvalidReceiver");
        }
    }

    function claim(uint256 tokenId, address receiver) external returns (uint256 amount) {
        Receipt storage r = receipts[tokenId];
        require(r.owner == msg.sender && !r.claimed, "not owner");
        require(receiver != address(0), "zero receiver");
        require(block.timestamp >= r.claimableAt, "locked");
        r.claimed = true;
        uint256 fee = (r.assets * claimFeeBps) / 10_000;
        amount = r.assets - fee;
        require(IMockERC20(apxUsd).transfer(receiver, amount), "transfer failed");
    }
}

contract MockFakeNft {
    function safeMintTo(address to, uint256 tokenId) external {
        bytes4 retval = IMockERC721Receiver(to).onERC721Received(msg.sender, address(0), tokenId, "");
        require(retval == 0x150b7a02, "rejected");
    }
}

contract MockApyUsd {
    uint8 public constant decimals = 18;
    address public apxUsd;
    address public unlockReceipt;
    uint256 public vaultRate18;
    uint256 public unlockingFeeBps;
    bool public requireZeroReset;
    bool public stickyAllowance;
    uint256 public depositCount;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function init(
        address apxUsd_,
        address unlockReceipt_,
        uint256 vaultRate18_,
        uint256 unlockingFeeBps_
    ) external {
        apxUsd = apxUsd_;
        unlockReceipt = unlockReceipt_;
        vaultRate18 = vaultRate18_;
        unlockingFeeBps = unlockingFeeBps_;
    }

    function setVaultRate(uint256 newRate18) external {
        vaultRate18 = newRate18;
    }

    function setFlags(bool requireZeroReset_, bool stickyAllowance_) external {
        requireZeroReset = requireZeroReset_;
        stickyAllowance = stickyAllowance_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * vaultRate18) / 1e18;
    }

    function previewDeposit(uint256 assets) public view returns (uint256) {
        require(vaultRate18 > 0, "zero rate");
        return (assets * 1e18) / vaultRate18;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (requireZeroReset && amount != 0 && allowance[msg.sender][spender] != 0) {
            revert("must reset allowance to zero");
        }
        if (!(stickyAllowance && amount == 0)) {
            allowance[msg.sender][spender] = amount;
        }
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        require(balanceOf[from] >= amount, "balance");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        require(assets > 0, "zero assets");
        require(IMockERC20(apxUsd).transferFrom(msg.sender, address(this), assets), "apx transferFrom");
        shares = previewDeposit(assets);
        balanceOf[receiver] += shares;
        depositCount += 1;
    }

    function redeemForReceipt(
        uint256 shares,
        address receiver,
        address owner_
    ) external returns (uint256 assets, uint256 tokenId) {
        require(receiver == owner_ && msg.sender == owner_, "InvalidCaller");
        require(shares > 0 && balanceOf[owner_] >= shares, "shares");
        balanceOf[owner_] -= shares;
        uint256 grossAssets = convertToAssets(shares);
        uint256 fee = (grossAssets * unlockingFeeBps) / 10_000;
        assets = grossAssets - fee;
        uint256 bal = IMockERC20(apxUsd).balanceOf(address(this));
        if (bal < assets) {
            IMockERC20(apxUsd).mint(address(this), assets - bal);
        }
        require(IMockERC20(apxUsd).transfer(unlockReceipt, assets), "transfer to receipt");
        tokenId = MockUnlockReceipt(unlockReceipt).mintFor(receiver, assets);
    }
}

contract MockFlashChainlinkCrOracle {
    uint8 public constant decimals = 8;
    uint80 private _roundId;
    int256 private _answer;
    uint256 private _startedAt;
    uint256 private _updatedAt;
    uint80 private _answeredInRound;
    bool public shouldRevert;
    bool public truncatedReturn;

    function setRoundData(
        uint80 roundId_,
        int256 answer_,
        uint256 startedAt_,
        uint256 updatedAt_,
        uint80 answeredInRound_
    ) external {
        _roundId = roundId_;
        _answer = answer_;
        _startedAt = startedAt_;
        _updatedAt = updatedAt_;
        _answeredInRound = answeredInRound_;
    }

    function setFaultMode(bool revert_, bool truncated_) external {
        shouldRevert = revert_;
        truncatedReturn = truncated_;
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        if (shouldRevert) revert("oracle down");
        if (truncatedReturn) {
            assembly {
                mstore(0, 1)
                return(0, 32)
            }
        }
        return (_roundId, _answer, _startedAt, _updatedAt, _answeredInRound);
    }
}

contract MockMorphoOracle {
    uint256 private _price;
    bool public shouldRevert;

    function setPrice(uint256 price_) external {
        _price = price_;
    }

    function setShouldRevert(bool flag) external {
        shouldRevert = flag;
    }

    function price() external view returns (uint256) {
        if (shouldRevert) revert("morpho oracle down");
        return _price;
    }
}

contract MockMorphoBlue {
    uint256 private constant VIRTUAL_SHARES = 1e6;
    uint256 private constant VIRTUAL_ASSETS = 1;
    uint256 private constant ORACLE_PRICE_SCALE = 1e36;

    struct MarketState {
        uint128 totalSupplyAssets;
        uint128 totalSupplyShares;
        uint128 totalBorrowAssets;
        uint128 totalBorrowShares;
        uint128 lastUpdate;
        uint128 fee;
    }

    struct PositionState {
        uint256 supplyShares;
        uint128 borrowShares;
        uint128 collateral;
    }

    mapping(bytes32 => MarketState) private _markets;
    mapping(bytes32 => mapping(address => PositionState)) private _positions;
    uint256 public interestBpsPerDay;
    bool public skipCallback;

    function setSkipCallback(bool flag) external {
        skipCallback = flag;
    }

    function setInterestBpsPerDay(uint256 bps) external {
        interestBpsPerDay = bps;
    }

    function initMarket(
        MockMarketParams calldata mp,
        uint128 totalSupplyAssets_,
        uint128 totalBorrowAssets_,
        uint128 totalBorrowShares_
    ) external {
        bytes32 id = keccak256(abi.encode(mp));
        _markets[id] = MarketState({
            totalSupplyAssets: totalSupplyAssets_,
            totalSupplyShares: uint128(uint256(totalSupplyAssets_) * VIRTUAL_SHARES),
            totalBorrowAssets: totalBorrowAssets_,
            totalBorrowShares: totalBorrowShares_,
            lastUpdate: uint128(block.timestamp),
            fee: 0
        });
    }

    function setMarketTotals(
        bytes32 id,
        uint128 totalSupplyAssets_,
        uint128 totalBorrowAssets_,
        uint128 totalBorrowShares_
    ) external {
        MarketState storage m = _markets[id];
        m.totalSupplyAssets = totalSupplyAssets_;
        m.totalBorrowAssets = totalBorrowAssets_;
        m.totalBorrowShares = totalBorrowShares_;
        m.lastUpdate = uint128(block.timestamp);
    }

    function setPosition(bytes32 id, address user, uint128 collateral_, uint128 borrowShares_) external {
        PositionState storage p = _positions[id][user];
        p.collateral = collateral_;
        p.borrowShares = borrowShares_;
    }

    function position(
        bytes32 id,
        address user
    ) external view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral) {
        PositionState storage p = _positions[id][user];
        return (p.supplyShares, p.borrowShares, p.collateral);
    }

    function market(
        bytes32 id
    )
        external
        view
        returns (
            uint128 totalSupplyAssets,
            uint128 totalSupplyShares,
            uint128 totalBorrowAssets,
            uint128 totalBorrowShares,
            uint128 lastUpdate,
            uint128 fee
        )
    {
        MarketState storage m = _markets[id];
        return (
            m.totalSupplyAssets,
            m.totalSupplyShares,
            m.totalBorrowAssets,
            m.totalBorrowShares,
            m.lastUpdate,
            m.fee
        );
    }

    function accrueInterest(MockMarketParams memory mp) public {
        bytes32 id = keccak256(abi.encode(mp));
        MarketState storage m = _markets[id];
        if (m.lastUpdate == 0) {
            m.lastUpdate = uint128(block.timestamp);
            return;
        }
        uint256 elapsed = block.timestamp > m.lastUpdate ? block.timestamp - m.lastUpdate : 0;
        if (elapsed > 0 && interestBpsPerDay > 0 && m.totalBorrowAssets > 0) {
            uint256 interest = (uint256(m.totalBorrowAssets) * interestBpsPerDay * elapsed) / (10_000 * 86_400);
            m.totalBorrowAssets += uint128(interest);
            m.totalSupplyAssets += uint128(interest);
        }
        m.lastUpdate = uint128(block.timestamp);
    }

    function flashLoan(address token, uint256 assets, bytes calldata data) external {
        require(assets > 0, "zero flash");
        require(IMockERC20(token).balanceOf(address(this)) >= assets, "insufficient flash liquidity");
        require(IMockERC20(token).transfer(msg.sender, assets), "flash transfer out");
        if (!skipCallback) {
            IMockMorphoCallbacks(msg.sender).onMorphoFlashLoan(assets, data);
        }
        require(IMockERC20(token).transferFrom(msg.sender, address(this), assets), "flash repay");
    }

    function supplyCollateral(
        MockMarketParams memory mp,
        uint256 assets,
        address onBehalf,
        bytes calldata
    ) external {
        require(assets > 0, "zero collateral");
        bytes32 id = keccak256(abi.encode(mp));
        _positions[id][onBehalf].collateral += uint128(assets);
        require(IMockERC20(mp.collateralToken).transferFrom(msg.sender, address(this), assets), "col transferFrom");
    }

    function borrow(
        MockMarketParams memory mp,
        uint256 assets,
        uint256 shares,
        address onBehalf,
        address receiver
    ) external returns (uint256 assetsBorrowed, uint256 sharesBorrowed) {
        require(msg.sender == onBehalf, "unauthorized");
        require((assets == 0) != (shares == 0), "inconsistent input");
        accrueInterest(mp);
        bytes32 id = keccak256(abi.encode(mp));
        MarketState storage m = _markets[id];

        if (assets > 0) {
            assetsBorrowed = assets;
            sharesBorrowed = _mulDivUp(
                assets,
                uint256(m.totalBorrowShares) + VIRTUAL_SHARES,
                uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS
            );
        } else {
            sharesBorrowed = shares;
            assetsBorrowed = _mulDivDown(
                shares,
                uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS,
                uint256(m.totalBorrowShares) + VIRTUAL_SHARES
            );
        }

        require(uint256(m.totalBorrowAssets) + assetsBorrowed <= uint256(m.totalSupplyAssets), "insufficient liquidity");
        m.totalBorrowAssets += uint128(assetsBorrowed);
        m.totalBorrowShares += uint128(sharesBorrowed);
        _positions[id][onBehalf].borrowShares += uint128(sharesBorrowed);

        require(_isHealthy(mp, id, onBehalf), "insufficient collateral");
        require(IMockERC20(mp.loanToken).transfer(receiver, assetsBorrowed), "borrow transfer");
    }

    function repay(
        MockMarketParams memory mp,
        uint256 assets,
        uint256 shares,
        address onBehalf,
        bytes calldata data
    ) external returns (uint256 assetsRepaid, uint256 sharesRepaid) {
        require((assets == 0) != (shares == 0), "inconsistent input");
        accrueInterest(mp);
        bytes32 id = keccak256(abi.encode(mp));
        MarketState storage m = _markets[id];
        PositionState storage p = _positions[id][onBehalf];

        if (assets > 0) {
            assetsRepaid = assets;
            sharesRepaid = _mulDivDown(
                assets,
                uint256(m.totalBorrowShares) + VIRTUAL_SHARES,
                uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS
            );
        } else {
            sharesRepaid = shares;
            assetsRepaid = _mulDivUp(
                shares,
                uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS,
                uint256(m.totalBorrowShares) + VIRTUAL_SHARES
            );
        }

        require(p.borrowShares >= sharesRepaid, "exceeds borrow shares");
        p.borrowShares -= uint128(sharesRepaid);
        m.totalBorrowShares -= uint128(sharesRepaid);
        m.totalBorrowAssets = m.totalBorrowAssets > assetsRepaid
            ? m.totalBorrowAssets - uint128(assetsRepaid)
            : 0;

        if (data.length > 0 && !skipCallback) {
            IMockMorphoCallbacks(msg.sender).onMorphoRepay(assetsRepaid, data);
        }
        require(IMockERC20(mp.loanToken).transferFrom(msg.sender, address(this), assetsRepaid), "repay transferFrom");
    }

    function withdrawCollateral(
        MockMarketParams memory mp,
        uint256 assets,
        address onBehalf,
        address receiver
    ) external {
        require(msg.sender == onBehalf, "unauthorized");
        accrueInterest(mp);
        bytes32 id = keccak256(abi.encode(mp));
        PositionState storage p = _positions[id][onBehalf];
        require(p.collateral >= assets, "insufficient col");
        p.collateral -= uint128(assets);
        require(_isHealthy(mp, id, onBehalf), "unhealthy after withdraw");
        require(IMockERC20(mp.collateralToken).transfer(receiver, assets), "withdraw transfer");
    }

    function _isHealthy(MockMarketParams memory mp, bytes32 id, address user) private view returns (bool) {
        PositionState storage p = _positions[id][user];
        if (p.borrowShares == 0) return true;
        MarketState storage m = _markets[id];
        uint256 borrowed = _mulDivUp(
            uint256(p.borrowShares),
            uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS,
            uint256(m.totalBorrowShares) + VIRTUAL_SHARES
        );
        uint256 colPrice = IMockOraclePrice(mp.oracle).price();
        uint256 colValue = (uint256(p.collateral) * colPrice) / ORACLE_PRICE_SCALE;
        uint256 maxBorrow = (colValue * mp.lltv) / 1e18;
        return borrowed <= maxBorrow;
    }

    function _mulDivDown(uint256 x, uint256 y, uint256 d) private pure returns (uint256) {
        return (x * y) / d;
    }

    function _mulDivUp(uint256 x, uint256 y, uint256 d) private pure returns (uint256) {
        return (x * y + d - 1) / d;
    }
}

contract MockCurvePool {
    address public coin0;
    address public coin1;
    uint256 public num0To1;
    uint256 public den0To1;
    uint256 public num1To0;
    uint256 public den1To0;
    bool public revertGetDy;
    uint256 public exchangeCount;

    function configure(
        address coin0_,
        address coin1_,
        uint256 num0To1_,
        uint256 den0To1_,
        uint256 num1To0_,
        uint256 den1To0_
    ) external {
        coin0 = coin0_;
        coin1 = coin1_;
        num0To1 = num0To1_;
        den0To1 = den0To1_;
        num1To0 = num1To0_;
        den1To0 = den1To0_;
    }

    function setRevertGetDy(bool flag) external {
        revertGetDy = flag;
    }

    function coins(uint256 idx) external view returns (address) {
        require(idx < 2, "bad index");
        return idx == 0 ? coin0 : coin1;
    }

    function get_dy(int128 i, int128 j, uint256 dx) public view returns (uint256) {
        require(!revertGetDy, "get_dy reverted");
        if (i == 0 && j == 1) {
            return (dx * num0To1) / den0To1;
        }
        if (i == 1 && j == 0) {
            return (dx * num1To0) / den1To0;
        }
        revert("bad pair");
    }

    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external returns (uint256 dy) {
        dy = get_dy(i, j, dx);
        require(dy >= minDy, "slippage");
        address tokenIn = i == 0 ? coin0 : coin1;
        address tokenOut = j == 0 ? coin0 : coin1;
        require(IMockERC20(tokenIn).transferFrom(msg.sender, address(this), dx), "curve in");
        require(IMockERC20(tokenOut).transfer(msg.sender, dy), "curve out");
        exchangeCount += 1;
    }
}

contract MockAggregatorRouter {
    bool public lastReenterAttempted;
    bool public lastReenterSucceeded;
    bytes public lastReenterReturn;

    receive() external payable {}

    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        address recipient
    ) external {
        if (amountIn > 0) {
            require(IMockERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn), "router in");
        }
        if (amountOut > 0) {
            require(IMockERC20(tokenOut).transfer(recipient, amountOut), "router out");
        }
    }

    function swapWithExtraDrain(
        address tokenIn,
        address tokenOut,
        uint256 spendIn,
        uint256 amountOut,
        address extraToken,
        uint256 extraAmount,
        address thief
    ) external {
        if (spendIn > 0) {
            require(IMockERC20(tokenIn).transferFrom(msg.sender, address(this), spendIn), "router in");
        }
        if (extraAmount > 0) {
            require(IMockERC20(extraToken).transferFrom(msg.sender, thief, extraAmount), "extra drain");
        }
        if (amountOut > 0) {
            require(IMockERC20(tokenOut).transfer(msg.sender, amountOut), "router out");
        }
    }

    function swapAndReenter(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        address target,
        bytes calldata attackData,
        bool bubbleRevert
    ) external {
        if (amountIn > 0) {
            require(IMockERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn), "router in");
        }
        lastReenterAttempted = true;
        (bool ok, bytes memory ret) = target.call(attackData);
        lastReenterSucceeded = ok;
        lastReenterReturn = ret;
        if (!ok && bubbleRevert) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        if (amountOut > 0) {
            require(IMockERC20(tokenOut).transfer(msg.sender, amountOut), "router out");
        }
    }

    function swapAndSendEth(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 ethWei
    ) external {
        if (amountIn > 0) {
            require(IMockERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn), "router in");
        }
        if (amountOut > 0) {
            require(IMockERC20(tokenOut).transfer(msg.sender, amountOut), "router out");
        }
        (bool ok, ) = msg.sender.call{value: ethWei}("");
        require(ok, "eth refund failed");
    }

    function alwaysRevert() external pure {
        revert("router boom");
    }
}

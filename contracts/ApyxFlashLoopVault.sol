// SPDX-License-Identifier: UNLICENSED
// Apyx apyUSD 单块原子循环贷冷热分权金库合约（R3，零外部运行时依赖，无 immutable）。
// 设计要点：
// - 冷热彻底分权：owner（冷钱包 / Safe 多签，Ownable2Step 且禁用 renounceOwnership）独占提币/救援、
//   护栏参数与路由启停开关、operator 任免、unpause、ownerDeLoop 极端逃生、ownerRepay / ownerWithdrawCollateral、
//   以及 apyUSD 两层解锁（ownerStartUnlock / ownerClaimUnlock）；operator（热钱包）零提币、零转账、零任意授权、
//   零改参、零 unpause 权限，仅能在链上严格零信任护栏内调用 executeFlashLoop / executeDeLoop 及 emergencyPause。
// - 零信任防逃逸：仅允许硬编码白名单路由器（Curve 双池 + apyUSD ERC-4626 内置自动比价兜底、ParaSwap V6.2、Pendle V4），
//   绝无 setRouter / delegatecall / value>0 外部调用；外部聚合器调用前后精确授权并断言归零；单次回调锁 _expectedCallback
//   与 _expectingUnlockReceipt 在回调首行校验并立刻清零；开仓强制全量资产守恒 + 512 位防溢出交叉相乘价格护栏 +
//   边际/全仓双重 LTV 护栏与总债硬顶；平仓采用 Morpho 原生 onMorphoRepay 零闪电贷回调（100% 利用率也可平仓）+
//   跨边价格隔离，严防借存量 LTV 盗刷与高买低卖对敲洗空。
pragma solidity 0.8.30;

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface IAPYUSD {
    function convertToAssets(uint256 shares) external view returns (uint256);
    function previewDeposit(uint256 assets) external view returns (uint256);
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function redeemForReceipt(
        uint256 shares,
        address receiver,
        address owner
    ) external returns (uint256 assets, uint256 tokenId);
}

interface IUnlockReceipt {
    function claim(uint256 tokenId, address receiver) external returns (uint256 amount);
}

interface IMorphoOracle {
    function price() external view returns (uint256);
}

interface ICurveStableSwap {
    function get_dy(int128 i, int128 j, uint256 dx) external view returns (uint256);
    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external returns (uint256);
}

struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

interface IMorpho {
    function accrueInterest(MarketParams memory marketParams) external;
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
    function supplyCollateral(
        MarketParams memory marketParams,
        uint256 assets,
        address onBehalf,
        bytes calldata data
    ) external;
    function borrow(
        MarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalf,
        address receiver
    ) external returns (uint256 assetsBorrowed, uint256 sharesBorrowed);
    function repay(
        MarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalf,
        bytes calldata data
    ) external returns (uint256 assetsRepaid, uint256 sharesRepaid);
    function withdrawCollateral(
        MarketParams memory marketParams,
        uint256 assets,
        address onBehalf,
        address receiver
    ) external;
    function position(
        bytes32 id,
        address user
    ) external view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral);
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
        );
}

contract ApyxFlashLoopVault {
    struct GuardConfig {
        uint256 minOracleCr;
        uint256 maxOracleCr;
        uint256 maxOracleStaleSec;
        uint256 ownerMaxBuyPrice;
        uint16 minBuyDiscountBps;
        uint16 ownerMaxLtvBps;
        uint256 ownerMaxTotalDebtUsdc;
        uint256 maxEquityPerTxUsdc;
        bool allowOperatorDeLoop;
        uint256 ownerMinSellPrice;
        uint16 minSellCrRatioBps;
        uint256 maxEquityTopUpPerTxUsdc;
        bool allowParaswapRouter;
        bool allowPendleRouter;
        uint256 maxVaultRate;
    }

    struct VaultStateView {
        address owner;
        address pendingOwner;
        address operator;
        bool paused;
        uint256 minOracleCr;
        uint256 maxOracleCr;
        uint256 maxOracleStaleSec;
        uint256 ownerMaxBuyPrice;
        uint16 minBuyDiscountBps;
        uint16 ownerMaxLtvBps;
        uint256 ownerMaxTotalDebtUsdc;
        uint256 maxEquityPerTxUsdc;
        bool allowOperatorDeLoop;
        uint256 ownerMinSellPrice;
        uint16 minSellCrRatioBps;
        uint256 maxEquityTopUpPerTxUsdc;
        bool allowParaswapRouter;
        bool allowPendleRouter;
        uint256 maxVaultRate;
    }

    struct PositionStateView {
        uint256 collateralApy;
        uint256 borrowShares;
        uint256 debtUsdc;
        uint256 oraclePrice;
        uint256 vaultRate;
        uint256 cr;
        bool crValid;
        uint256 ltvBps;
        uint256 healthFactor1e4;
        uint256 usdcBalance;
        uint256 apyBalance;
        uint256 apxBalance;
        uint256 morphoAvailableUsdc;
    }

    struct BalanceSnapshot {
        uint256 usdc;
        uint256 apy;
        uint256 apx;
        uint256 collateral;
        uint256 debt;
    }

    struct DeLoopParams {
        uint256 repayShares;
        uint256 withdrawCollateralApy;
        uint256 minUsdcOut;
        uint8 routerMode;
        bool isOwnerEscape;
        uint256 effectiveMinSellApy;
        uint256 morphoPrice;
    }

    struct FlashLoopPostParams {
        uint256 equityUsdc;
        uint256 flashAmountUsdc;
        uint256 minApyOut;
        uint8 routerMode;
        uint256 effectiveMaxBuyApy;
        uint256 morphoPrice;
    }

    // ---- 以太坊主网硬编码协议常量（全部 constant，零 immutable） ----
    uint256 public constant MAINNET_CHAIN_ID = 1;
    address public constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address public constant APX_USD = 0x98A878b1Cd98131B271883B390f68D2c90674665;
    address public constant APY_USD = 0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A;
    address public constant UNLOCK_RECEIPT = 0x9bf51F33955EC70f87C4b5C49441815589043237;
    address public constant CR_ORACLE = 0x2037a5Eb67aa9B2FBF50042B724D8c4dB80F23b4;
    address public constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    address public constant MORPHO_ORACLE = 0xff1487BDa8049a536F912e41E27B82a8A3845862;
    address public constant MORPHO_IRM = 0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC;
    uint256 public constant MORPHO_LLTV = 860_000_000_000_000_000;
    bytes32 public constant MORPHO_MARKET_ID =
        0x9c28c8fa039a8df548a7f27adf062d751b0f2e9b9131931810535543adb23291;
    address public constant CURVE_APX_USDC = 0x6F63deEDc9870D6c16FC644C6654748352cdc87c;
    address public constant CURVE_APY_APX = 0xe41be7B340f7c2EDA4DA1e99b42Ee1b228b526b7;
    address public constant PARASWAP_V62 = 0x6A000F20005980200259B80c5102003040001068;
    address public constant PENDLE_V4 = 0x888888888889758F76e7103c6CbF23ABbF58F946;

    // ---- 路由器枚举 ----
    uint8 public constant ROUTER_DIRECT_AUTO = 0;
    uint8 public constant ROUTER_PARASWAP = 1;
    uint8 public constant ROUTER_PENDLE = 2;

    // ---- 回调状态机 ----
    uint8 private constant CB_NONE = 0;
    uint8 private constant CB_MORPHO_FLASH = 1;
    uint8 private constant CB_MORPHO_REPAY = 2;

    // ---- ERC-721 / ERC-165 魔法值 ----
    bytes4 public constant ERC721_RECEIVED = 0x150b7a02;
    bytes4 private constant ERC165_INTERFACE_ID = 0x01ffc9a7;

    // ---- 精度与安全硬边界（供内部护栏与 512 位数学使用） ----
    uint256 private constant PRICE_SCALE = 1e8;
    uint256 private constant CROSS_MUL_SCALE = 1e20; // 1e12 (18d-6d) * 1e8 (价格尺度)
    uint256 private constant WAD = 1e18;
    uint256 private constant MORPHO_ORACLE_PRICE_SCALE = 1e36;
    uint256 private constant MORPHO_VIRTUAL_ASSETS = 1;
    uint256 private constant MORPHO_VIRTUAL_SHARES = 1e6;
    uint256 private constant BPS_DENOMINATOR = 10_000;
    uint256 private constant DEBT_ROUNDING_TOLERANCE = 2;

    uint256 private constant MIN_ORACLE_PRICE_BOUND = 10_000_000; // 0.10e8
    uint256 private constant MAX_ORACLE_PRICE_BOUND = 105_000_000; // 1.05e8
    uint256 private constant MAX_SELL_PRICE_BOUND = 120_000_000; // 1.20e8
    uint256 private constant MIN_STALENESS_SEC = 3_600; // 1 hour
    uint256 private constant MAX_STALENESS_SEC = 14 days; // 1,209,600s
    uint16 private constant MAX_BUY_DISCOUNT_BPS = 9_500;
    uint16 private constant MIN_OWNER_LTV_BPS = 1_000;
    uint16 private constant MAX_OWNER_LTV_BPS = 8_200; // 严格低于 86% LLTV
    uint16 private constant MAX_SELL_CR_RATIO_BPS = 10_500;
    uint256 private constant MAX_USDC_CONFIG_CAP = 10_000_000 * 1e6;
    uint256 private constant MIN_VAULT_RATE_BOUND = 1e18;
    uint256 private constant MAX_VAULT_RATE_BOUND = 5e18;

    // ---- 存储状态 ----
    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;
    uint256 private _reentrancyStatus;
    uint8 private _expectedCallback;
    bool private _expectingUnlockReceipt;

    address public owner;
    address public pendingOwner;
    address public operator;
    bool public paused;

    GuardConfig private _guard;

    // ---- 事件 ----
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OperatorChanged(address indexed previousOperator, address indexed newOperator);
    event Paused(address indexed account);
    event Unpaused(address indexed account);
    event GuardConfigUpdated(GuardConfig config);
    event RouterPermissionsUpdated(bool allowParaswap, bool allowPendle);
    event FlashLoopExecuted(
        address indexed caller,
        uint8 indexed routerMode,
        uint256 ownEquitySpent,
        uint256 flashAmountUsdc,
        uint256 collateralAdded,
        uint256 debtAdded,
        uint256 effectiveMaxBuyApy
    );
    event DeLoopExecuted(
        address indexed caller,
        bool indexed isOwner,
        uint8 routerMode,
        uint256 repayShares,
        uint256 repayAssets,
        uint256 collateralWithdrawn,
        uint256 usdcFromSwap
    );
    event OwnerRepaid(uint256 assetsRepaid, uint256 sharesRepaid);
    event OwnerCollateralWithdrawn(address indexed to, uint256 assets);
    event UnlockStarted(uint256 apyShares, uint256 assets, uint256 indexed tokenId);
    event UnlockClaimed(uint256 indexed tokenId, address indexed receiver, uint256 amount);
    event TokenWithdrawn(address indexed token, address indexed to, uint256 amount);
    event EthWithdrawn(address indexed to, uint256 amount);

    // ---- 错误 ----
    error NotOwner();
    error NotPendingOwner();
    error NotOperator();
    error NotAuthorized();
    error InvalidAddress();
    error OwnershipRenounceDisabled();
    error ReentrancyGuardReentrantCall();
    error EthNotAccepted();
    error EthTransferFailed();
    error TokenCallFailed();
    error ResidualAllowance();
    error ZeroAmount();
    error InsufficientBalance();
    error InvalidGuardConfig();
    error WrongChain();
    error VaultPaused();
    error DeadlineExpired();
    error OperatorDeLoopDisabled();
    error InvalidRouterMode();
    error RouterDisabled();
    error RouterCallFailed();
    error InvalidCallback();
    error UnexpectedErc721();
    error OracleInvalid();
    error OracleStale();
    error OracleOutOfBounds();
    error VaultRateOutOfBounds();
    error MorphoOracleInvalid();
    error MorphoStateInvalid();
    error SlippageExceeded();
    error PriceOutOfBounds();
    error EquityLimitExceeded();
    error DebtLimitExceeded();
    error MarginalLtvExceeded();
    error TotalLtvExceeded();
    error BalanceInvariantViolated();
    error PositionInvariantViolated();
    error InvalidRepayParams();
    error MathOverflow();

    modifier onlyOwner() {
        _checkOwner();
        _;
    }

    modifier onlyOperator() {
        _checkOperator();
        _;
    }

    modifier onlyOwnerOrOperator() {
        _checkOwnerOrOperator();
        _;
    }

    modifier nonReentrant() {
        _nonReentrantBefore();
        _;
        _nonReentrantAfter();
    }

    function _checkOwner() private view {
        if (msg.sender != owner) revert NotOwner();
    }

    function _checkOperator() private view {
        address op = operator;
        if (op == address(0) || msg.sender != op) revert NotOperator();
    }

    function _checkOwnerOrOperator() private view {
        if (msg.sender != owner && (operator == address(0) || msg.sender != operator)) {
            revert NotAuthorized();
        }
    }

    function _nonReentrantBefore() private {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuardReentrantCall();
        _reentrancyStatus = _ENTERED;
    }

    function _nonReentrantAfter() private {
        _reentrancyStatus = _NOT_ENTERED;
    }

    constructor(address owner_, address operator_, GuardConfig memory config_) {
        if (owner_ == address(0) || owner_ == address(this)) revert InvalidAddress();
        if (operator_ == owner_ || operator_ == address(this)) revert InvalidAddress();
        // 部署即校验主网 Morpho apyUSD/USDC 市场参数与 MarketId 严格一致
        assert(keccak256(abi.encode(marketParams())) == MORPHO_MARKET_ID);

        _reentrancyStatus = _NOT_ENTERED;
        owner = owner_;
        operator = operator_;

        emit OwnershipTransferred(address(0), owner_);
        emit OperatorChanged(address(0), operator_);

        _setGuardConfig(config_);
    }

    /// 拒收非预期 ETH 转账（含聚合器意外退回 ETH）；强制转入的 ETH 可由 owner 经 withdrawETH 救援。
    receive() external payable {
        revert EthNotAccepted();
    }

    fallback() external payable {
        revert EthNotAccepted();
    }

    // ---- Ownable2Step（永久禁用 renounceOwnership） ----

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0) || newOwner == address(this) || newOwner == operator) {
            revert InvalidAddress();
        }
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function cancelOwnershipTransfer() external onlyOwner {
        address prev = pendingOwner;
        if (prev != address(0)) {
            pendingOwner = address(0);
            emit OwnershipTransferStarted(owner, address(0));
        }
    }

    function acceptOwnership() external {
        address pending = pendingOwner;
        if (msg.sender != pending || pending == address(0)) revert NotPendingOwner();
        if (pending == operator) revert InvalidAddress();
        address prev = owner;
        owner = pending;
        pendingOwner = address(0);
        emit OwnershipTransferred(prev, pending);
    }

    function renounceOwnership() external view onlyOwner {
        revert OwnershipRenounceDisabled();
    }

    // ---- 冷热权限与护栏配置（仅 owner，严禁动态添加路由器） ----

    function setOperator(address newOperator) external onlyOwner {
        if (
            newOperator == owner ||
            (newOperator != address(0) && newOperator == pendingOwner) ||
            newOperator == address(this)
        ) revert InvalidAddress();
        address prev = operator;
        operator = newOperator;
        emit OperatorChanged(prev, newOperator);
    }

    function setGuardConfig(GuardConfig calldata config_) external onlyOwner {
        _setGuardConfig(config_);
    }

    function setRouterEnabled(bool allowParaswap, bool allowPendle) external onlyOwner {
        _guard.allowParaswapRouter = allowParaswap;
        _guard.allowPendleRouter = allowPendle;
        emit RouterPermissionsUpdated(allowParaswap, allowPendle);
    }

    function pause() external onlyOwner {
        if (!paused) {
            paused = true;
            emit Paused(msg.sender);
        }
    }

    function unpause() external onlyOwner {
        if (paused) {
            paused = false;
            emit Unpaused(msg.sender);
        }
    }

    /// 紧急熔断：owner 或 operator 均可触发；operator 无权 unpause。
    function emergencyPause() external onlyOwnerOrOperator {
        if (!paused) {
            paused = true;
            emit Paused(msg.sender);
        }
    }

    // ---- Operator 单块原子循环贷开仓（仅 onlyOperator） ----

    function executeFlashLoop(
        uint256 equityUsdc,
        uint256 flashAmountUsdc,
        uint256 minApyOut,
        uint8 routerMode,
        bytes calldata routerData,
        uint256 deadlineBlock
    ) external onlyOperator nonReentrant returns (uint256 collateralAdded, uint256 debtAdded) {
        if (block.chainid != MAINNET_CHAIN_ID) revert WrongChain();
        if (paused) revert VaultPaused();
        if (block.number > deadlineBlock) revert DeadlineExpired();
        if (equityUsdc > _guard.maxEquityPerTxUsdc) revert EquityLimitExceeded();
        if (equityUsdc + flashAmountUsdc == 0 || minApyOut == 0) revert ZeroAmount();
        _validateRouterMode(routerMode, routerData);

        FlashLoopPostParams memory p;
        p.equityUsdc = equityUsdc;
        p.flashAmountUsdc = flashAmountUsdc;
        p.minApyOut = minApyOut;
        p.routerMode = routerMode;
        (p.effectiveMaxBuyApy, p.morphoPrice) = _readBuyGuardParams();

        (collateralAdded, debtAdded) = _runFlashLoop(p, routerData);
    }

    // ---- Operator 单块零闪电贷平仓（Morpho 原生 onMorphoRepay 回调） ----

    function executeDeLoop(
        uint256 repayShares,
        uint256 withdrawCollateralApy,
        uint256 minUsdcOut,
        uint8 routerMode,
        bytes calldata routerData,
        uint256 deadlineBlock
    ) external onlyOperator nonReentrant returns (uint256 repayAssets, uint256 usdcFromSwap) {
        if (block.chainid != MAINNET_CHAIN_ID) revert WrongChain();
        if (paused) revert VaultPaused();
        if (!_guard.allowOperatorDeLoop) revert OperatorDeLoopDisabled();
        if (block.number > deadlineBlock) revert DeadlineExpired();
        if (withdrawCollateralApy == 0 || minUsdcOut == 0) revert ZeroAmount();
        _validateRouterMode(routerMode, routerData);

        DeLoopParams memory p;
        p.repayShares = repayShares;
        p.withdrawCollateralApy = withdrawCollateralApy;
        p.minUsdcOut = minUsdcOut;
        p.routerMode = routerMode;
        (p.effectiveMinSellApy, p.morphoPrice) = _readSellGuardParams();

        (repayAssets, usdcFromSwap) = _runDeLoop(p, routerData);

        emit DeLoopExecuted(
            msg.sender,
            false,
            routerMode,
            repayShares,
            repayAssets,
            withdrawCollateralApy,
            usdcFromSwap
        );
    }

    // ---- Owner 极端应急逃生平仓（绕过 paused / CR / 卖价下限 / 补差上限，仅守 minUsdcOut 与白名单路由） ----

    function ownerDeLoop(
        uint256 repayShares,
        uint256 withdrawCollateralApy,
        uint256 minUsdcOut,
        uint8 routerMode,
        bytes calldata routerData,
        uint256 deadlineBlock
    ) external onlyOwner nonReentrant returns (uint256 repayAssets, uint256 usdcFromSwap) {
        if (block.number > deadlineBlock) revert DeadlineExpired();
        if (withdrawCollateralApy == 0) revert ZeroAmount();
        _validateRouterMode(routerMode, routerData);

        DeLoopParams memory p;
        p.repayShares = repayShares;
        p.withdrawCollateralApy = withdrawCollateralApy;
        p.minUsdcOut = minUsdcOut;
        p.routerMode = routerMode;
        p.isOwnerEscape = true;

        (repayAssets, usdcFromSwap) = _runDeLoop(p, routerData);

        emit DeLoopExecuted(
            msg.sender,
            true,
            routerMode,
            repayShares,
            repayAssets,
            withdrawCollateralApy,
            usdcFromSwap
        );
    }

    // ---- Morpho 回调（仅接受 MORPHO 单例且单次状态锁匹配，首行立刻清零锁） ----

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        if (msg.sender != MORPHO || _expectedCallback != CB_MORPHO_FLASH) revert InvalidCallback();
        _expectedCallback = CB_NONE;

        (uint256 totalInputUsdc, uint256 minApyOut, uint8 routerMode, bytes memory routerData) =
            abi.decode(data, (uint256, uint256, uint8, bytes));
        if (assets == 0 || assets > totalInputUsdc) revert InvalidCallback();

        uint256 apyReceived = _swapUsdcToApyMem(totalInputUsdc, routerMode, routerData);
        if (apyReceived < minApyOut) revert SlippageExceeded();

        _supplyCollateral(apyReceived);
        IMorpho(MORPHO).borrow(marketParams(), assets, 0, address(this), address(this));
        _approveExact(USDC, MORPHO, assets);
    }

    function onMorphoRepay(uint256 assets, bytes calldata data) external {
        if (msg.sender != MORPHO || _expectedCallback != CB_MORPHO_REPAY) revert InvalidCallback();
        _expectedCallback = CB_NONE;

        (uint256 withdrawCollateralApy, uint8 routerMode, bytes memory routerData) =
            abi.decode(data, (uint256, uint8, bytes));
        if (withdrawCollateralApy == 0) revert InvalidCallback();

        _withdrawCollateral(withdrawCollateralApy, address(this));
        _swapApyToUsdcMem(withdrawCollateralApy, routerMode, routerData);
        _approveExact(USDC, MORPHO, assets);
    }

    // ---- Owner Morpho 直控与 apyUSD 两层解锁闭环 ----

    function ownerRepay(
        uint256 assets,
        uint256 shares
    ) external onlyOwner nonReentrant returns (uint256 assetsRepaid, uint256 sharesRepaid) {
        if ((assets == 0) == (shares == 0)) revert InvalidRepayParams();
        MarketParams memory mp = marketParams();
        IMorpho(MORPHO).accrueInterest(mp);

        uint256 approveAmt;
        if (assets > 0) {
            approveAmt = assets;
        } else {
            (, , uint128 totalBorrowAssets, uint128 totalBorrowShares, , ) =
                IMorpho(MORPHO).market(MORPHO_MARKET_ID);
            if (totalBorrowShares == 0) revert MorphoStateInvalid();
            approveAmt = _toBorrowAssetsUp(shares, totalBorrowAssets, totalBorrowShares);
            uint256 usdcBal = IERC20Minimal(USDC).balanceOf(address(this));
            if (approveAmt > usdcBal) approveAmt = usdcBal;
        }
        if (approveAmt == 0) revert ZeroAmount();

        _approveExact(USDC, MORPHO, approveAmt);
        (assetsRepaid, sharesRepaid) = IMorpho(MORPHO).repay(mp, assets, shares, address(this), "");
        _revokeAndAssertZero(USDC, MORPHO);

        emit OwnerRepaid(assetsRepaid, sharesRepaid);
    }

    function ownerWithdrawCollateral(uint256 assets, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        if (assets == 0) revert ZeroAmount();
        _withdrawCollateral(assets, to);
        emit OwnerCollateralWithdrawn(to, assets);
    }

    function ownerStartUnlock(
        uint256 apyShares
    ) external onlyOwner nonReentrant returns (uint256 assets, uint256 tokenId) {
        if (apyShares == 0) revert ZeroAmount();
        _expectingUnlockReceipt = true;
        (assets, tokenId) = IAPYUSD(APY_USD).redeemForReceipt(apyShares, address(this), address(this));
        _expectingUnlockReceipt = false;
        emit UnlockStarted(apyShares, assets, tokenId);
    }

    function ownerClaimUnlock(
        uint256 tokenId,
        address receiver
    ) external onlyOwner nonReentrant returns (uint256 amount) {
        if (receiver == address(0)) revert InvalidAddress();
        amount = IUnlockReceipt(UNLOCK_RECEIPT).claim(tokenId, receiver);
        emit UnlockClaimed(tokenId, receiver, amount);
    }

    /// 仅放行 ownerStartUnlock 期间来自 UNLOCK_RECEIPT 的单次 _safeMint 回调，拒绝任意外部 NFT 注入。
    function onERC721Received(
        address,
        address,
        uint256,
        bytes calldata
    ) external returns (bytes4) {
        if (msg.sender != UNLOCK_RECEIPT || !_expectingUnlockReceipt) {
            revert UnexpectedErc721();
        }
        _expectingUnlockReceipt = false;
        return ERC721_RECEIVED;
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == ERC721_RECEIVED || interfaceId == ERC165_INTERFACE_ID;
    }

    // ---- 资金提取与救援（仅 owner） ----

    function withdrawToken(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (token == address(0) || to == address(0)) revert InvalidAddress();
        if (amount == 0) revert ZeroAmount();
        _safeTransfer(token, to, amount);
        emit TokenWithdrawn(token, to, amount);
    }

    function rescueERC20(address token, address to) external onlyOwner nonReentrant {
        if (token == address(0) || to == address(0)) revert InvalidAddress();
        if (token.code.length == 0) revert TokenCallFailed();
        uint256 bal = IERC20Minimal(token).balanceOf(address(this));
        if (bal == 0) revert ZeroAmount();
        _safeTransfer(token, to, bal);
        emit TokenWithdrawn(token, to, bal);
    }

    function withdrawETH(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        if (amount == 0) revert ZeroAmount();
        if (amount > address(this).balance) revert InsufficientBalance();
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert EthTransferFailed();
        emit EthWithdrawn(to, amount);
    }

    // ---- 只读视图 ----

    function marketParams() public pure returns (MarketParams memory) {
        return
            MarketParams({
                loanToken: USDC,
                collateralToken: APY_USD,
                oracle: MORPHO_ORACLE,
                irm: MORPHO_IRM,
                lltv: MORPHO_LLTV
            });
    }

    function getGuardConfig() external view returns (GuardConfig memory) {
        return _guard;
    }

    function getVaultState() external view returns (VaultStateView memory) {
        GuardConfig memory g = _guard;
        return
            VaultStateView({
                owner: owner,
                pendingOwner: pendingOwner,
                operator: operator,
                paused: paused,
                minOracleCr: g.minOracleCr,
                maxOracleCr: g.maxOracleCr,
                maxOracleStaleSec: g.maxOracleStaleSec,
                ownerMaxBuyPrice: g.ownerMaxBuyPrice,
                minBuyDiscountBps: g.minBuyDiscountBps,
                ownerMaxLtvBps: g.ownerMaxLtvBps,
                ownerMaxTotalDebtUsdc: g.ownerMaxTotalDebtUsdc,
                maxEquityPerTxUsdc: g.maxEquityPerTxUsdc,
                allowOperatorDeLoop: g.allowOperatorDeLoop,
                ownerMinSellPrice: g.ownerMinSellPrice,
                minSellCrRatioBps: g.minSellCrRatioBps,
                maxEquityTopUpPerTxUsdc: g.maxEquityTopUpPerTxUsdc,
                allowParaswapRouter: g.allowParaswapRouter,
                allowPendleRouter: g.allowPendleRouter,
                maxVaultRate: g.maxVaultRate
            });
    }

    function getPositionState() external view returns (PositionStateView memory s) {
        if (MORPHO.code.length > 0) {
            (, uint128 bShares, uint128 col) = IMorpho(MORPHO).position(MORPHO_MARKET_ID, address(this));
            s.collateralApy = uint256(col);
            s.borrowShares = uint256(bShares);

            (
                uint128 totalSupplyAssets,
                ,
                uint128 totalBorrowAssets,
                uint128 totalBorrowShares,
                ,
            ) = IMorpho(MORPHO).market(MORPHO_MARKET_ID);

            if (s.borrowShares > 0 && totalBorrowShares > 0) {
                s.debtUsdc = _toBorrowAssetsUp(s.borrowShares, totalBorrowAssets, totalBorrowShares);
            }
            uint256 marketAvail = totalSupplyAssets > totalBorrowAssets
                ? uint256(totalSupplyAssets - totalBorrowAssets)
                : 0;
            uint256 morphoUsdcBal = _staticCallUint(USDC, abi.encodeWithSelector(0x70a08231, MORPHO));
            s.morphoAvailableUsdc = marketAvail < morphoUsdcBal ? marketAvail : morphoUsdcBal;
        }

        s.oraclePrice = _staticCallUint(MORPHO_ORACLE, abi.encodeWithSelector(0xa035b1fe));
        s.vaultRate = _staticCallUint(APY_USD, abi.encodeWithSelector(0x07a2d13a, WAD));
        (s.crValid, s.cr) = _tryReadAndValidateCr();

        bytes memory selfBalCall = abi.encodeWithSelector(0x70a08231, address(this));
        s.usdcBalance = _staticCallUint(USDC, selfBalCall);
        s.apyBalance = _staticCallUint(APY_USD, selfBalCall);
        s.apxBalance = _staticCallUint(APX_USD, selfBalCall);

        if (s.debtUsdc == 0) {
            s.ltvBps = 0;
            s.healthFactor1e4 = type(uint256).max;
        } else {
            uint256 colValUsdc = s.oraclePrice > 0
                ? _mulDivDown(s.collateralApy, s.oraclePrice, MORPHO_ORACLE_PRICE_SCALE)
                : 0;
            if (colValUsdc == 0) {
                s.ltvBps = type(uint256).max;
                s.healthFactor1e4 = 0;
            } else {
                s.ltvBps = _mulDivUp(s.debtUsdc, BPS_DENOMINATOR, colValUsdc);
                uint256 maxBorrowAtLltv = _mulDivDown(colValUsdc, MORPHO_LLTV, WAD);
                s.healthFactor1e4 = _mulDivDown(maxBorrowAtLltv, BPS_DENOMINATOR, s.debtUsdc);
            }
        }
    }

    // ---- 内部实现：护栏配置与验证 ----

    function _setGuardConfig(GuardConfig memory cfg) private {
        bool invalid =
            cfg.minOracleCr < MIN_ORACLE_PRICE_BOUND ||
            cfg.maxOracleCr > MAX_ORACLE_PRICE_BOUND ||
            cfg.minOracleCr > cfg.maxOracleCr ||
            cfg.maxOracleStaleSec < MIN_STALENESS_SEC ||
            cfg.maxOracleStaleSec > MAX_STALENESS_SEC ||
            cfg.ownerMaxBuyPrice < MIN_ORACLE_PRICE_BOUND ||
            cfg.ownerMaxBuyPrice > MAX_ORACLE_PRICE_BOUND ||
            cfg.minBuyDiscountBps > MAX_BUY_DISCOUNT_BPS ||
            cfg.ownerMaxLtvBps < MIN_OWNER_LTV_BPS ||
            cfg.ownerMaxLtvBps > MAX_OWNER_LTV_BPS ||
            cfg.ownerMaxTotalDebtUsdc > MAX_USDC_CONFIG_CAP ||
            cfg.maxEquityPerTxUsdc > MAX_USDC_CONFIG_CAP ||
            cfg.ownerMinSellPrice < MIN_ORACLE_PRICE_BOUND ||
            cfg.ownerMinSellPrice > MAX_SELL_PRICE_BOUND ||
            cfg.minSellCrRatioBps > MAX_SELL_CR_RATIO_BPS ||
            cfg.maxEquityTopUpPerTxUsdc > MAX_USDC_CONFIG_CAP ||
            cfg.maxVaultRate < MIN_VAULT_RATE_BOUND ||
            cfg.maxVaultRate > MAX_VAULT_RATE_BOUND;
        if (cfg.allowOperatorDeLoop) {
            // 开启热钱包平仓时强制跨边价格隔离：任意合法 CR 下 effectiveMaxBuyApy < effectiveMinSellApy
            if (
                cfg.ownerMinSellPrice <= cfg.ownerMaxBuyPrice ||
                (cfg.minSellCrRatioBps > 0 &&
                    uint256(cfg.minSellCrRatioBps) <= BPS_DENOMINATOR - uint256(cfg.minBuyDiscountBps))
            ) invalid = true;
        }
        if (invalid) revert InvalidGuardConfig();

        _guard = cfg;
        emit GuardConfigUpdated(cfg);
    }

    function _validateRouterMode(uint8 routerMode, bytes calldata routerData) private view {
        if (routerMode == ROUTER_DIRECT_AUTO) {
            if (routerData.length != 0) revert InvalidRouterMode();
        } else if (routerMode == ROUTER_PARASWAP) {
            if (!_guard.allowParaswapRouter) revert RouterDisabled();
            if (routerData.length < 4 || PARASWAP_V62.code.length == 0) revert InvalidRouterMode();
        } else if (routerMode == ROUTER_PENDLE) {
            if (!_guard.allowPendleRouter) revert RouterDisabled();
            if (routerData.length < 4 || PENDLE_V4.code.length == 0) revert InvalidRouterMode();
        } else {
            revert InvalidRouterMode();
        }
    }

    function _readBuyGuardParams()
        private
        view
        returns (uint256 effectiveMaxBuyApy, uint256 morphoPrice)
    {
        (uint256 cr, uint256 vaultRate, uint256 price_) = _readAndValidateOracles();
        effectiveMaxBuyApy = _computeEffectiveMaxBuyApy(cr, vaultRate);
        morphoPrice = price_;
    }

    function _readSellGuardParams()
        private
        view
        returns (uint256 effectiveMinSellApy, uint256 morphoPrice)
    {
        (uint256 cr, uint256 vaultRate, uint256 price_) = _readAndValidateOracles();
        effectiveMinSellApy = _computeEffectiveMinSellApy(cr, vaultRate);
        morphoPrice = price_;
    }

    function _readAndValidateOracles()
        private
        view
        returns (uint256 cr, uint256 vaultRate, uint256 morphoPrice)
    {
        (uint8 status, uint256 rawCr) = _readCrStatus();
        if (status == 1) revert OracleInvalid();
        if (status == 2) revert OracleStale();
        if (status == 3) revert OracleOutOfBounds();
        cr = rawCr;
        vaultRate = IAPYUSD(APY_USD).convertToAssets(WAD);
        if (vaultRate < MIN_VAULT_RATE_BOUND || vaultRate > _guard.maxVaultRate) {
            revert VaultRateOutOfBounds();
        }
        morphoPrice = IMorphoOracle(MORPHO_ORACLE).price();
        if (morphoPrice == 0) revert MorphoOracleInvalid();
    }

    function _tryReadAndValidateCr() private view returns (bool valid, uint256 cr) {
        (uint8 status, uint256 rawCr) = _readCrStatus();
        return (status == 0, rawCr);
    }

    /// @dev 0=有效, 1=轮次/数值/调用异常, 2=过期陈旧, 3=超出护栏区间。
    function _readCrStatus() private view returns (uint8 status, uint256 cr) {
        if (CR_ORACLE.code.length == 0) return (1, 0);
        (bool ok, bytes memory ret) = CR_ORACLE.staticcall(abi.encodeWithSelector(0xfeaf968c));
        if (!ok || ret.length < 160) return (1, 0);
        (uint80 roundId, int256 answer, , uint256 updatedAt, uint80 answeredInRound) =
            abi.decode(ret, (uint80, int256, uint256, uint256, uint80));
        if (
            roundId == 0 ||
            answeredInRound < roundId ||
            answer <= 0 ||
            updatedAt == 0 ||
            updatedAt > block.timestamp
        ) return (1, 0);
        cr = uint256(answer);
        if (block.timestamp - updatedAt > _guard.maxOracleStaleSec) return (2, cr);
        if (cr < _guard.minOracleCr || cr > _guard.maxOracleCr) return (3, cr);
        return (0, cr);
    }

    function _staticCallUint(address target, bytes memory payload) private view returns (uint256) {
        if (target.code.length == 0) return 0;
        (bool ok, bytes memory ret) = target.staticcall(payload);
        if (!ok || ret.length < 32) return 0;
        return abi.decode(ret, (uint256));
    }

    function _computeEffectiveMaxBuyApy(
        uint256 cr,
        uint256 vaultRate
    ) private view returns (uint256 effectiveMaxBuyApy) {
        // 向下取整对买单上限最严格
        uint256 oracleBuyCap = (cr * (BPS_DENOMINATOR - uint256(_guard.minBuyDiscountBps))) / BPS_DENOMINATOR;
        uint256 maxBuy = _guard.ownerMaxBuyPrice;
        uint256 effectiveMaxBuyApx = oracleBuyCap < maxBuy ? oracleBuyCap : maxBuy;
        effectiveMaxBuyApy = _mulDivDown(effectiveMaxBuyApx, vaultRate, WAD);
        if (effectiveMaxBuyApy == 0) revert PriceOutOfBounds();
    }

    function _computeEffectiveMinSellApy(
        uint256 cr,
        uint256 vaultRate
    ) private view returns (uint256 effectiveMinSellApy) {
        // 向上取整对卖单下限最严格
        uint16 ratioBps = _guard.minSellCrRatioBps;
        uint256 oracleSellFloor = ratioBps == 0
            ? 0
            : _mulDivUp(cr, uint256(ratioBps), BPS_DENOMINATOR);
        uint256 minSell = _guard.ownerMinSellPrice;
        uint256 effectiveMinSellApx = oracleSellFloor > minSell ? oracleSellFloor : minSell;
        effectiveMinSellApy = _mulDivUp(effectiveMinSellApx, vaultRate, WAD);
        if (effectiveMinSellApy == 0) revert PriceOutOfBounds();
    }

    function _readSnapshot() private view returns (BalanceSnapshot memory snap) {
        snap.usdc = IERC20Minimal(USDC).balanceOf(address(this));
        snap.apy = IERC20Minimal(APY_USD).balanceOf(address(this));
        snap.apx = IERC20Minimal(APX_USD).balanceOf(address(this));

        (, uint128 bShares, uint128 col) = IMorpho(MORPHO).position(MORPHO_MARKET_ID, address(this));
        snap.collateral = uint256(col);
        if (bShares > 0) {
            (, , uint128 totalBorrowAssets, uint128 totalBorrowShares, , ) =
                IMorpho(MORPHO).market(MORPHO_MARKET_ID);
            if (totalBorrowShares == 0) revert MorphoStateInvalid();
            snap.debt = _toBorrowAssetsUp(uint256(bShares), totalBorrowAssets, totalBorrowShares);
        }
    }

    function _toBorrowAssetsUp(
        uint256 shares,
        uint128 totalBorrowAssets,
        uint128 totalBorrowShares
    ) private pure returns (uint256) {
        return
            _mulDivUp(
                shares,
                uint256(totalBorrowAssets) + MORPHO_VIRTUAL_ASSETS,
                uint256(totalBorrowShares) + MORPHO_VIRTUAL_SHARES
            );
    }

    function _runFlashLoop(
        FlashLoopPostParams memory p,
        bytes calldata routerData
    ) private returns (uint256 collateralAdded, uint256 debtAdded) {
        uint256 totalInputUsdc = p.equityUsdc + p.flashAmountUsdc;
        MarketParams memory mp = marketParams();
        IMorpho(MORPHO).accrueInterest(mp);
        BalanceSnapshot memory beforeSnap = _readSnapshot();
        if (beforeSnap.usdc < p.equityUsdc) revert InsufficientBalance();

        if (p.flashAmountUsdc > 0) {
            bytes memory payload = abi.encode(totalInputUsdc, p.minApyOut, p.routerMode, routerData);
            _expectedCallback = CB_MORPHO_FLASH;
            IMorpho(MORPHO).flashLoan(USDC, p.flashAmountUsdc, payload);
            if (_expectedCallback != CB_NONE) revert InvalidCallback();
        } else {
            uint256 apyReceived = _swapUsdcToApyMem(totalInputUsdc, p.routerMode, routerData);
            if (apyReceived < p.minApyOut) revert SlippageExceeded();
            _supplyCollateral(apyReceived);
        }

        _revokeAndAssertZero(USDC, MORPHO);
        _revokeAndAssertZero(APY_USD, MORPHO);

        BalanceSnapshot memory afterSnap = _readSnapshot();
        (collateralAdded, debtAdded) = _verifyPostFlashLoop(beforeSnap, afterSnap, p);

        emit FlashLoopExecuted(
            msg.sender,
            p.routerMode,
            beforeSnap.usdc - afterSnap.usdc,
            p.flashAmountUsdc,
            collateralAdded,
            debtAdded,
            p.effectiveMaxBuyApy
        );
    }

    function _verifyPostFlashLoop(
        BalanceSnapshot memory beforeSnap,
        BalanceSnapshot memory afterSnap,
        FlashLoopPostParams memory p
    ) private view returns (uint256 collateralAdded, uint256 debtAdded) {
        if (afterSnap.apy < beforeSnap.apy || afterSnap.apx < beforeSnap.apx || afterSnap.usdc > beforeSnap.usdc) {
            revert BalanceInvariantViolated();
        }
        if (afterSnap.collateral <= beforeSnap.collateral || afterSnap.debt < beforeSnap.debt) {
            revert PositionInvariantViolated();
        }

        uint256 ownEquitySpent = beforeSnap.usdc - afterSnap.usdc;
        if (ownEquitySpent > p.equityUsdc || ownEquitySpent > _guard.maxEquityPerTxUsdc) {
            revert EquityLimitExceeded();
        }

        collateralAdded = afterSnap.collateral - beforeSnap.collateral;
        if (collateralAdded < p.minApyOut) revert SlippageExceeded();

        debtAdded = afterSnap.debt - beforeSnap.debt;
        if (p.flashAmountUsdc == 0 ? debtAdded != 0 : debtAdded > p.flashAmountUsdc + DEBT_ROUNDING_TOLERANCE) {
            revert DebtLimitExceeded();
        }

        uint256 totalUsdcCost = ownEquitySpent + debtAdded;
        if (!_mulLte(totalUsdcCost, CROSS_MUL_SCALE, collateralAdded, p.effectiveMaxBuyApy)) {
            revert PriceOutOfBounds();
        }

        // 边际 LTV 护栏：严防借用既有存量抵押品 LTV 空间盗刷 USDC
        uint256 maxLtvBps = uint256(_guard.ownerMaxLtvBps);
        if (debtAdded > _maxBorrow(collateralAdded, p.morphoPrice, maxLtvBps)) {
            revert MarginalLtvExceeded();
        }

        // 全仓 LTV 与全仓总债硬顶
        if (afterSnap.debt > _maxBorrow(afterSnap.collateral, p.morphoPrice, maxLtvBps)) {
            revert TotalLtvExceeded();
        }
        if (afterSnap.debt > _guard.ownerMaxTotalDebtUsdc) {
            revert DebtLimitExceeded();
        }
    }

    function _runDeLoop(
        DeLoopParams memory p,
        bytes calldata routerData
    ) private returns (uint256 repayAssets, uint256 usdcFromSwap) {
        MarketParams memory mp = marketParams();
        IMorpho(MORPHO).accrueInterest(mp);
        BalanceSnapshot memory beforeSnap = _readSnapshot();
        if (beforeSnap.collateral < p.withdrawCollateralApy) revert PositionInvariantViolated();

        if (p.repayShares > 0) {
            bytes memory payload = abi.encode(p.withdrawCollateralApy, p.routerMode, routerData);
            _expectedCallback = CB_MORPHO_REPAY;
            (repayAssets, ) = IMorpho(MORPHO).repay(mp, 0, p.repayShares, address(this), payload);
            if (_expectedCallback != CB_NONE) revert InvalidCallback();
        } else {
            _withdrawCollateral(p.withdrawCollateralApy, address(this));
            _swapApyToUsdcMem(p.withdrawCollateralApy, p.routerMode, routerData);
        }

        _revokeAndAssertZero(USDC, MORPHO);
        _revokeAndAssertZero(APY_USD, MORPHO);

        BalanceSnapshot memory afterSnap = _readSnapshot();
        if (afterSnap.apy < beforeSnap.apy || afterSnap.apx < beforeSnap.apx) {
            revert BalanceInvariantViolated();
        }
        if (
            beforeSnap.collateral < afterSnap.collateral ||
            beforeSnap.collateral - afterSnap.collateral != p.withdrawCollateralApy
        ) {
            revert PositionInvariantViolated();
        }
        if (afterSnap.usdc + repayAssets < beforeSnap.usdc) {
            revert BalanceInvariantViolated();
        }
        usdcFromSwap = afterSnap.usdc + repayAssets - beforeSnap.usdc;
        if (usdcFromSwap < p.minUsdcOut) revert SlippageExceeded();

        if (!p.isOwnerEscape) {
            if (afterSnap.usdc < beforeSnap.usdc) {
                uint256 topUp = beforeSnap.usdc - afterSnap.usdc;
                if (topUp > _guard.maxEquityTopUpPerTxUsdc) revert EquityLimitExceeded();
            }
            if (!_mulLte(p.withdrawCollateralApy, p.effectiveMinSellApy, usdcFromSwap, CROSS_MUL_SCALE)) {
                revert PriceOutOfBounds();
            }
            if (
                afterSnap.debt > 0 &&
                afterSnap.debt > _maxBorrow(afterSnap.collateral, p.morphoPrice, uint256(_guard.ownerMaxLtvBps))
            ) {
                revert TotalLtvExceeded();
            }
        }
    }

    // ---- 内部实现：白名单路由兑换（严禁 delegatecall / value>0 / 残留授权） ----

    function _swapUsdcToApyMem(
        uint256 amountUsdc,
        uint8 routerMode,
        bytes memory routerData
    ) private returns (uint256 apyReceived) {
        uint256 apyBefore = IERC20Minimal(APY_USD).balanceOf(address(this));
        if (routerMode == ROUTER_DIRECT_AUTO) {
            uint256 apxOut = _curveExchange(CURVE_APX_USDC, USDC, APX_USD, 1, 0, amountUsdc);

            uint256 depositOut = _staticCallUint(APY_USD, abi.encodeWithSelector(0xef8b30f7, apxOut));
            uint256 curveOut = _staticCallUint(
                CURVE_APY_APX,
                abi.encodeWithSelector(0x5e0d443f, int128(1), int128(0), apxOut)
            );

            if (curveOut > depositOut) {
                _curveExchange(CURVE_APY_APX, APX_USD, APY_USD, 1, 0, apxOut);
            } else {
                _approveExact(APX_USD, APY_USD, apxOut);
                IAPYUSD(APY_USD).deposit(apxOut, address(this));
                _revokeAndAssertZero(APX_USD, APY_USD);
            }
        } else {
            address router = _resolveExternalRouter(routerMode);
            _callExternalRouter(router, USDC, amountUsdc, routerData);
        }

        uint256 apyAfter = IERC20Minimal(APY_USD).balanceOf(address(this));
        if (apyAfter <= apyBefore) revert ZeroAmount();
        apyReceived = apyAfter - apyBefore;
    }

    function _swapApyToUsdcMem(
        uint256 amountApy,
        uint8 routerMode,
        bytes memory routerData
    ) private {
        if (routerMode == ROUTER_DIRECT_AUTO) {
            uint256 apxOut = _curveExchange(CURVE_APY_APX, APY_USD, APX_USD, 0, 1, amountApy);
            _curveExchange(CURVE_APX_USDC, APX_USD, USDC, 0, 1, apxOut);
        } else {
            address router = _resolveExternalRouter(routerMode);
            _callExternalRouter(router, APY_USD, amountApy, routerData);
        }
    }

    function _curveExchange(
        address pool,
        address tokenIn,
        address tokenOut,
        int128 i,
        int128 j,
        uint256 dx
    ) private returns (uint256 dy) {
        uint256 outBefore = IERC20Minimal(tokenOut).balanceOf(address(this));
        _approveExact(tokenIn, pool, dx);
        ICurveStableSwap(pool).exchange(i, j, dx, 1);
        _revokeAndAssertZero(tokenIn, pool);
        uint256 outAfter = IERC20Minimal(tokenOut).balanceOf(address(this));
        if (outAfter <= outBefore) revert ZeroAmount();
        dy = outAfter - outBefore;
    }

    function _supplyCollateral(uint256 amountApy) private {
        _approveExact(APY_USD, MORPHO, amountApy);
        IMorpho(MORPHO).supplyCollateral(marketParams(), amountApy, address(this), "");
        _revokeAndAssertZero(APY_USD, MORPHO);
    }

    function _withdrawCollateral(uint256 amountApy, address receiver) private {
        IMorpho(MORPHO).withdrawCollateral(marketParams(), amountApy, address(this), receiver);
    }

    function _resolveExternalRouter(uint8 routerMode) private view returns (address) {
        if (routerMode == ROUTER_PARASWAP) {
            if (!_guard.allowParaswapRouter) revert RouterDisabled();
            return PARASWAP_V62;
        }
        if (routerMode == ROUTER_PENDLE) {
            if (!_guard.allowPendleRouter) revert RouterDisabled();
            return PENDLE_V4;
        }
        revert InvalidRouterMode();
    }

    function _callExternalRouter(
        address router,
        address inputToken,
        uint256 maxInputAmount,
        bytes memory routerData
    ) private {
        if (router.code.length == 0 || routerData.length < 4) revert InvalidRouterMode();
        _approveExact(inputToken, router, maxInputAmount);
        (bool ok, ) = router.call{value: 0}(routerData);
        if (!ok) revert RouterCallFailed();
        _revokeAndAssertZero(inputToken, router);
    }

    // ---- 内部实现：精确授权、安全转账与 512 位无溢出数学 ----

    function _approveExact(address token, address spender, uint256 amount) private {
        _setAllowance(token, spender, amount, false);
    }

    function _revokeAndAssertZero(address token, address spender) private {
        _setAllowance(token, spender, 0, true);
    }

    function _setAllowance(address token, address spender, uint256 amount, bool isRevoke) private {
        if (token.code.length == 0) revert TokenCallFailed();
        if (IERC20Minimal(token).allowance(address(this), spender) != 0) {
            _callApprove(token, spender, 0);
        }
        if (amount > 0) {
            _callApprove(token, spender, amount);
        }
        if (IERC20Minimal(token).allowance(address(this), spender) != amount) {
            if (isRevoke) revert ResidualAllowance();
            revert TokenCallFailed();
        }
    }

    function _callApprove(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!ok || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) {
            revert TokenCallFailed();
        }
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        if (token.code.length == 0) revert TokenCallFailed();
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) {
            revert TokenCallFailed();
        }
    }

    function _maxBorrow(
        uint256 collateralApy,
        uint256 oraclePrice,
        uint256 ltvBps
    ) private pure returns (uint256) {
        if (collateralApy == 0 || oraclePrice == 0 || ltvBps == 0) return 0;
        uint256 collateralValueUsdc = _mulDivDown(collateralApy, oraclePrice, MORPHO_ORACLE_PRICE_SCALE);
        return _mulDivDown(collateralValueUsdc, ltvBps, BPS_DENOMINATOR);
    }

    /// @dev 512 位无溢出精确比较：返回 a * b <= c * d。
    function _mulLte(uint256 a, uint256 b, uint256 c, uint256 d) private pure returns (bool) {
        uint256 lhs0;
        uint256 lhs1;
        uint256 rhs0;
        uint256 rhs1;
        assembly {
            let mmL := mulmod(a, b, not(0))
            lhs0 := mul(a, b)
            lhs1 := sub(sub(mmL, lhs0), lt(mmL, lhs0))
            let mmR := mulmod(c, d, not(0))
            rhs0 := mul(c, d)
            rhs1 := sub(sub(mmR, rhs0), lt(mmR, rhs0))
        }
        return lhs1 < rhs1 || (lhs1 == rhs1 && lhs0 <= rhs0);
    }

    /// @dev 512 位防溢出 floor(x * y / denominator)。
    function _mulDivDown(uint256 x, uint256 y, uint256 denominator) private pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(x, y, not(0))
                prod0 := mul(x, y)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                if (denominator == 0) revert MathOverflow();
                assembly {
                    result := div(prod0, denominator)
                }
                return result;
            }
            if (denominator <= prod1) revert MathOverflow();
            uint256 remainder;
            assembly {
                remainder := mulmod(x, y, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (~denominator + 1);
            assembly {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inverse = (3 * denominator) ^ 2;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            result = prod0 * inverse;
            return result;
        }
    }

    /// @dev 512 位防溢出 ceil(x * y / denominator)。
    function _mulDivUp(uint256 x, uint256 y, uint256 denominator) private pure returns (uint256 result) {
        result = _mulDivDown(x, y, denominator);
        if (mulmod(x, y, denominator) > 0) {
            if (result == type(uint256).max) revert MathOverflow();
            unchecked {
                result += 1;
            }
        }
    }
}

// SPDX-License-Identifier: UNLICENSED
// Apyx CoW Swap ERC-1271 冷热分权金库合约（docs/apyx.md）。
// 设计要点：
// - 冷热彻底分权：owner（冷钱包 / Safe 多签，Ownable2Step 且禁用 renounceOwnership）独占提币/救援、
//   GPv2VaultRelayer 有界授权、护栏参数配置、operator 任免与 unpause；operator（服务器热钱包）链上零提币、
//   零转账、零授权、零改参权限，仅负责链下签发 CoW 订单以及 emergencyPause / bumpOrderEpoch / invalidateCowOrders。
// - ERC-1271 isValidSignature 严格 view / STATICCALL 兼容：绑定主网 GPv2Settlement EIP-712 域、金库自身
//   EIP-712 VaultOrderApproval(orderDigest, epoch) 域（防跨链/跨金库/跨代次重放与混淆）、Chainlink Capped CR
//   预言机（容忍美股休市周末长假至 maxOracleStaleSec）及零舍入绕过整数交叉相乘价差硬护栏。
pragma solidity 0.8.30;

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface IGPv2Settlement {
    function filledAmount(bytes calldata orderUid) external view returns (uint256);
    function invalidateOrder(bytes calldata orderUid) external;
}

contract ApyxCowVault {
    struct GPv2OrderData {
        address sellToken;
        address buyToken;
        address receiver;
        uint256 sellAmount;
        uint256 buyAmount;
        uint32 validTo;
        bytes32 appData;
        uint256 feeAmount;
        bytes32 kind;
        bool partiallyFillable;
        bytes32 sellTokenBalance;
        bytes32 buyTokenBalance;
    }

    struct GuardConfig {
        uint256 minOracleCr;
        uint256 maxOracleCr;
        uint256 maxOracleStaleSec;
        uint256 ownerMaxBuyPrice;
        uint16 minBuyDiscountBps;
        uint16 maxOrderDuration;
        bool allowSellOrders;
        uint256 ownerMinSellPrice;
        uint16 minSellCrRatioBps;
    }

    struct VaultStateView {
        address owner;
        address pendingOwner;
        address operator;
        bool paused;
        uint256 orderEpoch;
        uint256 minOracleCr;
        uint256 maxOracleCr;
        uint256 maxOracleStaleSec;
        uint256 ownerMaxBuyPrice;
        uint16 minBuyDiscountBps;
        uint16 maxOrderDuration;
        bool allowSellOrders;
        uint256 ownerMinSellPrice;
        uint16 minSellCrRatioBps;
    }

    // ---- 以太坊主网硬编码协议常量 ----
    uint256 public constant MAINNET_CHAIN_ID = 1;
    address public constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address public constant APX_USD = 0x98A878b1Cd98131B271883B390f68D2c90674665;
    address public constant SETTLEMENT = 0x9008D19f58AAbD9eD0D60971565AA8510560ab41;
    address public constant VAULT_RELAYER = 0xC92E8bdf79f0507f65a392b0ab4667716BFE0110;
    address public constant CR_ORACLE = 0x2037a5Eb67aa9B2FBF50042B724D8c4dB80F23b4;

    // ---- EIP-712 / ERC-1271 常量 ----
    bytes4 public constant ERC1271_MAGIC_VALUE = 0x1626ba7e;
    bytes4 public constant ERC1271_INVALID = 0xffffffff;
    bytes4 private constant ERC165_INTERFACE_ID = 0x01ffc9a7;

    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant COW_ORDER_TYPEHASH =
        keccak256(
            "Order(address sellToken,address buyToken,address receiver,uint256 sellAmount,uint256 buyAmount,uint32 validTo,bytes32 appData,uint256 feeAmount,string kind,bool partiallyFillable,string sellTokenBalance,string buyTokenBalance)"
        );
    bytes32 public constant COW_DOMAIN_SEPARATOR = 0xc078f884a2676e1345748b1feace7b0abee5d00ecadb6e574dcdd109a63e8943;
    bytes32 public constant KIND_SELL = keccak256("sell");
    bytes32 public constant BALANCE_ERC20 = keccak256("erc20");

    bytes32 public constant VAULT_NAME_HASH = keccak256("ApyxCowVault");
    bytes32 public constant VAULT_VERSION_HASH = keccak256("1");
    bytes32 public constant VAULT_ORDER_APPROVAL_TYPEHASH =
        keccak256("VaultOrderApproval(bytes32 orderDigest,uint256 epoch)");

    // secp256k1n / 2（EIP-2 低 s 约束，严防签名延展性）
    uint256 private constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // ---- 数值精度与安全硬上限 ----
    uint256 public constant PRICE_SCALE = 1e8;
    uint256 public constant CROSS_MUL_SCALE = 1e20; // 1e12 (apxUSD-USDC 精度差) * 1e8 (价格精度)
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant MAX_USDC_APPROVAL = 10_000_000 * 1e6;
    uint256 public constant MAX_APX_APPROVAL = 10_000_000 * 1e18;
    uint256 public constant MAX_INVALIDATE_BATCH = 50;
    uint256 public constant MIN_ORACLE_PRICE_BOUND = 10_000_000; // 0.10 (1e8)
    uint256 public constant MAX_ORACLE_PRICE_BOUND = 105_000_000; // 1.05 (1e8)
    uint256 public constant MAX_SELL_PRICE_BOUND = 120_000_000; // 1.20 (1e8)
    uint256 public constant MIN_STALENESS_SEC = 3_600; // 1 hour
    uint256 public constant MAX_STALENESS_SEC = 14 days; // 1,209,600s
    uint16 public constant MIN_ORDER_DURATION_SEC = 60;
    uint16 public constant MAX_ORDER_DURATION_SEC = 600;
    uint16 public constant MAX_BUY_DISCOUNT_BPS = 9_500;
    uint16 public constant MAX_SELL_CR_RATIO_BPS = 10_500;

    // ---- inspectOrder 诊断码 ----
    uint8 public constant REASON_OK = 0;
    uint8 public constant REASON_WRONG_CHAIN = 1;
    uint8 public constant REASON_PAUSED = 2;
    uint8 public constant REASON_INVALIDATED_ORDER = 3;
    uint8 public constant REASON_OPERATOR_UNSET = 4;
    uint8 public constant REASON_MALFORMED_SIGNATURE = 5;
    uint8 public constant REASON_EPOCH_MISMATCH = 6;
    uint8 public constant REASON_DIGEST_MISMATCH = 7;
    uint8 public constant REASON_BAD_SIGNATURE = 8;
    uint8 public constant REASON_WRONG_SIGNER = 9;
    uint8 public constant REASON_BAD_RECEIVER = 10;
    uint8 public constant REASON_BAD_TOKENS = 11;
    uint8 public constant REASON_BAD_FEE_OR_KIND = 12;
    uint8 public constant REASON_BAD_PARTIAL_OR_BALANCE = 13;
    uint8 public constant REASON_BAD_VALID_TO = 14;
    uint8 public constant REASON_AMOUNT_BOUNDS = 15;
    uint8 public constant REASON_SELL_DISABLED = 16;
    uint8 public constant REASON_ORACLE_INVALID = 17;
    uint8 public constant REASON_ORACLE_STALE = 18;
    uint8 public constant REASON_ORACLE_BOUNDS = 19;
    uint8 public constant REASON_PRICE_OUT_OF_BOUNDS = 20;

    // ---- 存储状态 ----
    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;
    uint256 private _reentrancyStatus;

    address public owner;
    address public pendingOwner;
    address public operator;
    bool public paused;
    uint256 public orderEpoch;

    // 价格与预言机护栏状态
    uint256 public minOracleCr;
    uint256 public maxOracleCr;
    uint256 public maxOracleStaleSec;
    uint256 public ownerMaxBuyPrice;
    uint16 public minBuyDiscountBps;
    uint16 public maxOrderDuration;
    bool public allowSellOrders;
    uint256 public ownerMinSellPrice;
    uint16 public minSellCrRatioBps;

    mapping(bytes32 => bool) public invalidatedDigests;

    // ---- 事件 ----
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OperatorChanged(address indexed previousOperator, address indexed newOperator);
    event Paused(address indexed account);
    event Unpaused(address indexed account);
    event OrderEpochBumped(uint256 indexed previousEpoch, uint256 indexed newEpoch, address indexed account);
    event CowOrderInvalidated(bytes orderUid, bytes32 indexed orderDigest, address indexed account);
    event CowOrderAlreadyFilled(bytes orderUid, bytes32 indexed orderDigest, uint256 filledAmount, address indexed account);
    event CowOrderAlreadyInvalidated(bytes orderUid, bytes32 indexed orderDigest, address indexed account);
    event GuardConfigUpdated(
        uint256 minOracleCr,
        uint256 maxOracleCr,
        uint256 maxOracleStaleSec,
        uint256 ownerMaxBuyPrice,
        uint16 minBuyDiscountBps,
        uint16 maxOrderDuration,
        bool allowSellOrders,
        uint256 ownerMinSellPrice,
        uint16 minSellCrRatioBps
    );
    event RelayerApprovalUpdated(address indexed token, uint256 amount);
    event TokenWithdrawn(address indexed token, address indexed to, uint256 amount);
    event EthWithdrawn(address indexed to, uint256 amount);

    // ---- 错误 ----
    error NotOwner();
    error NotPendingOwner();
    error NotAuthorized();
    error InvalidAddress();
    error OwnershipRenounceDisabled();
    error ReentrancyGuardReentrantCall();
    error EthNotAccepted();
    error EthTransferFailed();
    error UnsupportedToken();
    error ApprovalCapExceeded(uint256 requested, uint256 cap);
    error AllowanceChanged(uint256 expected, uint256 actual);
    error TokenCallFailed();
    error ZeroAmount();
    error InsufficientBalance();
    error InvalidGuardConfig();
    error InvalidOrderUid();
    error EmptyOrderList();
    error BatchTooLarge();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOwnerOrOperator() {
        if (msg.sender != owner && msg.sender != operator) revert NotAuthorized();
        _;
    }

    modifier nonReentrant() {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuardReentrantCall();
        _reentrancyStatus = _ENTERED;
        _;
        _reentrancyStatus = _NOT_ENTERED;
    }

    constructor(address owner_, address operator_, GuardConfig memory config_) {
        if (owner_ == address(0) || owner_ == address(this)) revert InvalidAddress();
        if (operator_ == owner_ || operator_ == address(this)) revert InvalidAddress();
        // 部署即核对主网 GPv2 Domain Separator 常量一致性
        assert(
            keccak256(
                abi.encode(
                    EIP712_DOMAIN_TYPEHASH,
                    keccak256("Gnosis Protocol"),
                    keccak256("v2"),
                    MAINNET_CHAIN_ID,
                    SETTLEMENT
                )
            ) == COW_DOMAIN_SEPARATOR
        );

        _reentrancyStatus = _NOT_ENTERED;
        owner = owner_;
        operator = operator_;
        orderEpoch = 1;

        emit OwnershipTransferred(address(0), owner_);
        emit OperatorChanged(address(0), operator_);

        _setGuardConfig(config_);
    }

    /// 拒收非预期 ETH 转账；意外强制转入（如 selfdestruct / coinbase）的 ETH 仍可由 owner 通过 withdrawETH 取回。
    receive() external payable {
        revert EthNotAccepted();
    }

    fallback() external payable {
        revert EthNotAccepted();
    }

    // ---- Ownable2Step（禁用 renounceOwnership） ----

    function transferOwnership(address newOwner) external onlyOwner {
        if (
            newOwner == address(0) ||
            newOwner == address(this) ||
            newOwner == operator
        ) revert InvalidAddress();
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

    // ---- 冷热权限管理（仅 owner） ----

    /// 设置或吊销（传 address(0)）热钱包 operator；严禁与 owner / pendingOwner / 金库自身地址重合。
    function setOperator(address newOperator) external onlyOwner {
        if (
            newOperator == owner ||
            (newOperator != address(0) && newOperator == pendingOwner) ||
            newOperator == address(this)
        ) revert InvalidAddress();
        address prev = operator;
        if (prev == newOperator) return;
        operator = newOperator;
        _bumpOrderEpoch();
        emit OperatorChanged(prev, newOperator);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        if (paused) {
            // 暂停期间按当时代次签出的订单也必须保持失效。
            _bumpOrderEpoch();
            paused = false;
            emit Unpaused(msg.sender);
        }
    }

    function setGuardConfig(GuardConfig calldata config_) external onlyOwner {
        _setGuardConfig(config_);
    }

    // ---- 紧急熔断与订单作废（owner / operator 共用，operator 无权 unpause） ----

    function emergencyPause() external onlyOwnerOrOperator {
        _pause();
    }

    function _pause() private {
        if (!paused) {
            paused = true;
            _bumpOrderEpoch();
            emit Paused(msg.sender);
        }
    }

    /// O(1) 递增订单代次，立即使旧 epoch 内全部已签名但未结算的 CoW 订单在 isValidSignature 失效。
    function bumpOrderEpoch() external onlyOwnerOrOperator returns (uint256 newEpoch) {
        return _bumpOrderEpoch();
    }

    function _bumpOrderEpoch() private returns (uint256 newEpoch) {
        uint256 prev = orderEpoch;
        newEpoch = prev + 1;
        orderEpoch = newEpoch;
        emit OrderEpochBumped(prev, newEpoch, msg.sender);
    }

    function invalidateCowOrder(bytes calldata orderUid) external onlyOwnerOrOperator nonReentrant {
        _invalidateCowOrder(orderUid);
    }

    function invalidateCowOrders(bytes[] calldata orderUids) external onlyOwnerOrOperator nonReentrant {
        uint256 len = orderUids.length;
        if (len == 0) revert EmptyOrderList();
        if (len > MAX_INVALIDATE_BATCH) revert BatchTooLarge();
        for (uint256 i = 0; i < len; i++) {
            _invalidateCowOrder(orderUids[i]);
        }
    }

    // ---- 资金与 GPv2VaultRelayer 授权管理（仅 owner，严禁热钱包触碰） ----

    /// 非零授权须匹配 owner 确认时的剩余额度；撤销忽略 expectedAllowance。
    function approveRelayer(address token, uint256 expectedAllowance, uint256 amount) external onlyOwner nonReentrant {
        _boundedApproveRelayer(token, expectedAllowance, amount);
    }

    function revokeRelayerApprovals() external onlyOwner nonReentrant {
        _boundedApproveRelayer(USDC, 0, 0);
        _boundedApproveRelayer(APX_USD, 0, 0);
    }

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

    // ---- ERC-1271 签名验证与只读诊断 ----

    /// @dev 严格 view / STATICCALL 兼容：合法返回 0x1626ba7e；语义/护栏/签名校验失败返回 0xffffffff。
    ///      注：若 signature >= 576 字节且内部 ABI 动态指针或定长字高比特被破坏，abi.decode 将直接 revert。
    function isValidSignature(bytes32 orderDigest, bytes calldata signature) external view returns (bytes4) {
        if (signature.length < 576) return ERC1271_INVALID;
        (GPv2OrderData memory order, uint256 epoch, bytes memory operatorSig) =
            abi.decode(signature, (GPv2OrderData, uint256, bytes));
        (bool valid, ) = _inspectOrder(orderDigest, order, epoch, operatorSig);
        return valid ? ERC1271_MAGIC_VALUE : ERC1271_INVALID;
    }

    /// 诊断辅助视图（供 eth_call 与测试查询精确失败原因码；只读不改状态）。
    function inspectOrder(
        bytes32 orderDigest,
        bytes calldata signature
    ) external view returns (bool valid, uint8 reasonCode) {
        if (signature.length < 576) return (false, REASON_MALFORMED_SIGNATURE);
        (GPv2OrderData memory order, uint256 epoch, bytes memory operatorSig) =
            abi.decode(signature, (GPv2OrderData, uint256, bytes));
        return _inspectOrder(orderDigest, order, epoch, operatorSig);
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == ERC1271_MAGIC_VALUE || interfaceId == ERC165_INTERFACE_ID;
    }

    function computeCowOrderDigest(GPv2OrderData memory order) public pure returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                COW_ORDER_TYPEHASH,
                order.sellToken,
                order.buyToken,
                order.receiver,
                order.sellAmount,
                order.buyAmount,
                order.validTo,
                order.appData,
                order.feeAmount,
                order.kind,
                order.partiallyFillable,
                order.sellTokenBalance,
                order.buyTokenBalance
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", COW_DOMAIN_SEPARATOR, structHash));
    }

    function vaultDomainSeparator() public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    EIP712_DOMAIN_TYPEHASH,
                    VAULT_NAME_HASH,
                    VAULT_VERSION_HASH,
                    block.chainid,
                    address(this)
                )
            );
    }

    function computeVaultAuthDigest(bytes32 orderDigest, uint256 epoch) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(VAULT_ORDER_APPROVAL_TYPEHASH, orderDigest, epoch));
        return keccak256(abi.encodePacked("\x19\x01", vaultDomainSeparator(), structHash));
    }

    function getGuardConfig() external view returns (GuardConfig memory) {
        return
            GuardConfig({
                minOracleCr: minOracleCr,
                maxOracleCr: maxOracleCr,
                maxOracleStaleSec: maxOracleStaleSec,
                ownerMaxBuyPrice: ownerMaxBuyPrice,
                minBuyDiscountBps: minBuyDiscountBps,
                maxOrderDuration: maxOrderDuration,
                allowSellOrders: allowSellOrders,
                ownerMinSellPrice: ownerMinSellPrice,
                minSellCrRatioBps: minSellCrRatioBps
            });
    }

    function getVaultState() external view returns (VaultStateView memory) {
        return
            VaultStateView({
                owner: owner,
                pendingOwner: pendingOwner,
                operator: operator,
                paused: paused,
                orderEpoch: orderEpoch,
                minOracleCr: minOracleCr,
                maxOracleCr: maxOracleCr,
                maxOracleStaleSec: maxOracleStaleSec,
                ownerMaxBuyPrice: ownerMaxBuyPrice,
                minBuyDiscountBps: minBuyDiscountBps,
                maxOrderDuration: maxOrderDuration,
                allowSellOrders: allowSellOrders,
                ownerMinSellPrice: ownerMinSellPrice,
                minSellCrRatioBps: minSellCrRatioBps
            });
    }

    // ---- 内部实现 ----

    function _inspectOrder(
        bytes32 orderDigest,
        GPv2OrderData memory order,
        uint256 epoch,
        bytes memory operatorSig
    ) private view returns (bool, uint8) {
        if (block.chainid != MAINNET_CHAIN_ID) return (false, REASON_WRONG_CHAIN);
        if (paused) return (false, REASON_PAUSED);
        if (invalidatedDigests[orderDigest]) return (false, REASON_INVALIDATED_ORDER);

        address op = operator;
        if (op == address(0)) return (false, REASON_OPERATOR_UNSET);
        if (epoch != orderEpoch) return (false, REASON_EPOCH_MISMATCH);
        if (computeCowOrderDigest(order) != orderDigest) return (false, REASON_DIGEST_MISMATCH);

        uint8 sigReason = _verifyOperatorSig(orderDigest, epoch, op, operatorSig);
        if (sigReason != REASON_OK) return (false, sigReason);

        (uint8 fieldReason, bool isBuy) = _validateOrderFields(order);
        if (fieldReason != REASON_OK) return (false, fieldReason);

        (uint8 oracleReason, uint256 cr) = _readAndValidateCr();
        if (oracleReason != REASON_OK) return (false, oracleReason);

        uint8 priceReason = _checkOrderPrice(order, isBuy, cr);
        if (priceReason != REASON_OK) return (false, priceReason);

        return (true, REASON_OK);
    }

    function _verifyOperatorSig(
        bytes32 orderDigest,
        uint256 epoch,
        address expectedSigner,
        bytes memory operatorSig
    ) private view returns (uint8) {
        if (operatorSig.length != 65) return REASON_BAD_SIGNATURE;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(operatorSig, 0x20))
            s := mload(add(operatorSig, 0x40))
            v := byte(0, mload(add(operatorSig, 0x60)))
        }
        if (v != 27 && v != 28) return REASON_BAD_SIGNATURE;
        if (r == bytes32(0) || s == bytes32(0) || uint256(s) > SECP256K1N_HALF) {
            return REASON_BAD_SIGNATURE;
        }
        address recovered = ecrecover(computeVaultAuthDigest(orderDigest, epoch), v, r, s);
        if (recovered == address(0)) return REASON_BAD_SIGNATURE;
        if (recovered != expectedSigner) return REASON_WRONG_SIGNER;
        return REASON_OK;
    }

    function _validateOrderFields(GPv2OrderData memory order) private view returns (uint8 reason, bool isBuy) {
        if (order.receiver != address(this)) return (REASON_BAD_RECEIVER, false);
        isBuy = order.sellToken == USDC && order.buyToken == APX_USD;
        bool isSell = order.sellToken == APX_USD && order.buyToken == USDC;
        if (!isBuy && !isSell) return (REASON_BAD_TOKENS, false);
        if (order.feeAmount != 0 || order.kind != KIND_SELL) return (REASON_BAD_FEE_OR_KIND, false);
        if (
            order.partiallyFillable ||
            order.sellTokenBalance != BALANCE_ERC20 ||
            order.buyTokenBalance != BALANCE_ERC20
        ) return (REASON_BAD_PARTIAL_OR_BALANCE, false);

        uint256 validTo = uint256(order.validTo);
        if (validTo <= block.timestamp || validTo > block.timestamp + uint256(maxOrderDuration)) {
            return (REASON_BAD_VALID_TO, false);
        }

        if (
            order.sellAmount == 0 ||
            order.buyAmount == 0 ||
            order.sellAmount > type(uint128).max ||
            order.buyAmount > type(uint128).max
        ) return (REASON_AMOUNT_BOUNDS, false);

        if (isSell && !allowSellOrders) return (REASON_SELL_DISABLED, false);
        return (REASON_OK, isBuy);
    }

    function _readAndValidateCr() private view returns (uint8 reason, uint256 cr) {
        if (CR_ORACLE.code.length == 0) return (REASON_ORACLE_INVALID, 0);
        (bool ok, bytes memory ret) = CR_ORACLE.staticcall(abi.encodeWithSelector(0xfeaf968c));
        if (!ok || ret.length < 160) return (REASON_ORACLE_INVALID, 0);
        (uint80 roundId, int256 answer, , uint256 updatedAt, uint80 answeredInRound) =
            abi.decode(ret, (uint80, int256, uint256, uint256, uint80));
        if (
            roundId == 0 ||
            answeredInRound < roundId ||
            answer <= 0 ||
            updatedAt == 0 ||
            updatedAt > block.timestamp
        ) return (REASON_ORACLE_INVALID, 0);

        if (block.timestamp - updatedAt > maxOracleStaleSec) return (REASON_ORACLE_STALE, 0);

        cr = uint256(answer);
        if (cr < minOracleCr || cr > maxOracleCr) return (REASON_ORACLE_BOUNDS, 0);
        return (REASON_OK, cr);
    }

    function _checkOrderPrice(
        GPv2OrderData memory order,
        bool isBuy,
        uint256 cr
    ) private view returns (uint8) {
        if (isBuy) {
            // 向下取整对买单安全上限最严格
            uint256 oracleBuyCap = (cr * (BPS_DENOMINATOR - uint256(minBuyDiscountBps))) / BPS_DENOMINATOR;
            uint256 effectiveMaxBuy = oracleBuyCap < ownerMaxBuyPrice ? oracleBuyCap : ownerMaxBuyPrice;
            if (effectiveMaxBuy == 0 || order.sellAmount * CROSS_MUL_SCALE > order.buyAmount * effectiveMaxBuy) {
                return REASON_PRICE_OUT_OF_BOUNDS;
            }
        } else {
            // 向上取整对卖单安全下限最严格
            uint256 oracleSellFloor = minSellCrRatioBps == 0
                ? 0
                : (cr * uint256(minSellCrRatioBps) + BPS_DENOMINATOR - 1) / BPS_DENOMINATOR;
            uint256 effectiveMinSell = oracleSellFloor > ownerMinSellPrice ? oracleSellFloor : ownerMinSellPrice;
            if (effectiveMinSell == 0 || order.buyAmount * CROSS_MUL_SCALE < order.sellAmount * effectiveMinSell) {
                return REASON_PRICE_OUT_OF_BOUNDS;
            }
        }
        return REASON_OK;
    }

    function _setGuardConfig(GuardConfig memory cfg) private {
        if (
            cfg.minOracleCr < MIN_ORACLE_PRICE_BOUND ||
            cfg.maxOracleCr > MAX_ORACLE_PRICE_BOUND ||
            cfg.minOracleCr > cfg.maxOracleCr
        ) revert InvalidGuardConfig();
        if (cfg.maxOracleStaleSec < MIN_STALENESS_SEC || cfg.maxOracleStaleSec > MAX_STALENESS_SEC) {
            revert InvalidGuardConfig();
        }
        if (cfg.ownerMaxBuyPrice < MIN_ORACLE_PRICE_BOUND || cfg.ownerMaxBuyPrice > MAX_ORACLE_PRICE_BOUND) {
            revert InvalidGuardConfig();
        }
        if (cfg.minBuyDiscountBps > MAX_BUY_DISCOUNT_BPS) revert InvalidGuardConfig();
        if (cfg.maxOrderDuration < MIN_ORDER_DURATION_SEC || cfg.maxOrderDuration > MAX_ORDER_DURATION_SEC) {
            revert InvalidGuardConfig();
        }
        if (cfg.ownerMinSellPrice < MIN_ORACLE_PRICE_BOUND || cfg.ownerMinSellPrice > MAX_SELL_PRICE_BOUND) {
            revert InvalidGuardConfig();
        }
        if (cfg.minSellCrRatioBps > MAX_SELL_CR_RATIO_BPS) revert InvalidGuardConfig();
        if (cfg.allowSellOrders) {
            // 开启卖单时强制跨边隔离：任一合法 CR 下均保证 effectiveMaxBuy < effectiveMinSell，防高买低卖对敲洗空
            if (cfg.ownerMinSellPrice <= cfg.ownerMaxBuyPrice) revert InvalidGuardConfig();
            if (
                cfg.minSellCrRatioBps > 0 &&
                uint256(cfg.minSellCrRatioBps) <= BPS_DENOMINATOR - uint256(cfg.minBuyDiscountBps)
            ) revert InvalidGuardConfig();
        }

        minOracleCr = cfg.minOracleCr;
        maxOracleCr = cfg.maxOracleCr;
        maxOracleStaleSec = cfg.maxOracleStaleSec;
        ownerMaxBuyPrice = cfg.ownerMaxBuyPrice;
        minBuyDiscountBps = cfg.minBuyDiscountBps;
        maxOrderDuration = cfg.maxOrderDuration;
        allowSellOrders = cfg.allowSellOrders;
        ownerMinSellPrice = cfg.ownerMinSellPrice;
        minSellCrRatioBps = cfg.minSellCrRatioBps;

        emit GuardConfigUpdated(
            cfg.minOracleCr,
            cfg.maxOracleCr,
            cfg.maxOracleStaleSec,
            cfg.ownerMaxBuyPrice,
            cfg.minBuyDiscountBps,
            cfg.maxOrderDuration,
            cfg.allowSellOrders,
            cfg.ownerMinSellPrice,
            cfg.minSellCrRatioBps
        );
    }

    function _invalidateCowOrder(bytes calldata orderUid) private {
        if (orderUid.length != 56) revert InvalidOrderUid();
        bytes32 orderDigest = bytes32(orderUid[:32]);
        address orderOwner = address(bytes20(orderUid[32:52]));
        if (orderOwner != address(this)) revert InvalidOrderUid();

        invalidatedDigests[orderDigest] = true;
        uint256 filled = IGPv2Settlement(SETTLEMENT).filledAmount(orderUid);
        if (filled == 0) {
            IGPv2Settlement(SETTLEMENT).invalidateOrder(orderUid);
            emit CowOrderInvalidated(orderUid, orderDigest, msg.sender);
        } else if (filled == type(uint256).max) {
            emit CowOrderAlreadyInvalidated(orderUid, orderDigest, msg.sender);
        } else {
            emit CowOrderAlreadyFilled(orderUid, orderDigest, filled, msg.sender);
        }
    }

    function _boundedApproveRelayer(address token, uint256 expectedAllowance, uint256 amount) private {
        if (token != USDC && token != APX_USD) revert UnsupportedToken();
        uint256 cap = token == USDC ? MAX_USDC_APPROVAL : MAX_APX_APPROVAL;
        if (amount > cap) revert ApprovalCapExceeded(amount, cap);
        if (token.code.length == 0) revert TokenCallFailed();

        if (amount != 0) {
            uint256 current = IERC20Minimal(token).allowance(address(this), VAULT_RELAYER);
            if (current != expectedAllowance) revert AllowanceChanged(expectedAllowance, current);
            if (current != 0) _callApprove(token, VAULT_RELAYER, 0);
        }
        _callApprove(token, VAULT_RELAYER, amount);
        if (IERC20Minimal(token).allowance(address(this), VAULT_RELAYER) != amount) revert TokenCallFailed();

        emit RelayerApprovalUpdated(token, amount);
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
}

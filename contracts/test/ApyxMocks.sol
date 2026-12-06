// SPDX-License-Identifier: UNLICENSED
// 专用于 test/apyx-vault-contract.test.ts 的 EVM 测试替身（不进入生产包）：
// - MockApyxERC20：支持标准 bool 返回、无返回值（silent）、USDT 式非零覆盖须先归零、黑名单/暂停开关、以及重入回调测试。
// - MockChainlinkCrOracle：模拟 Chainlink AggregatorV3 Capped CR，支持设置轮次/时间戳/异常/回滚/截断返回。
// - MockVaultRelayer & MockGPv2Settlement：完整还原主网 GPv2Settlement 域哈希、OrderDigest、OrderUid、
//   staticcall 调用 IERC1271.isValidSignature、filledAmount 与 invalidateOrder 语义。
// - MockReentrancyAttacker：验证 withdrawToken / withdrawETH / approveRelayer / invalidateCowOrders 抗重入。
pragma solidity 0.8.30;

interface IERC1271Vault {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

interface IVaultTargets {
    function withdrawToken(address token, address to, uint256 amount) external;
    function withdrawETH(address to, uint256 amount) external;
    function approveRelayer(address token, uint256 expectedAllowance, uint256 amount) external;
}

contract MockApyxERC20 {
    uint8 public decimals;
    bool public silent;
    bool public requireZeroReset;
    bool public paused;
    address public reenterTarget;
    bytes public reenterData;
    bool public reenterAttempted;
    bool public reenterSucceeded;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public blacklisted;

    function configure(uint8 decimals_, bool silent_, bool requireZeroReset_) external {
        decimals = decimals_;
        silent = silent_;
        requireZeroReset = requireZeroReset_;
    }

    function setPaused(bool paused_) external {
        paused = paused_;
    }

    function setBlacklisted(address account, bool flag) external {
        blacklisted[account] = flag;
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

    function approve(address spender, uint256 amount) external returns (bool) {
        require(!paused, "paused");
        require(!blacklisted[msg.sender] && !blacklisted[spender], "blacklisted");
        if (requireZeroReset && amount != 0 && allowance[msg.sender][spender] != 0) {
            revert("must reset allowance to zero");
        }
        _maybeReenter();
        allowance[msg.sender][spender] = amount;
        if (silent) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(!paused, "paused");
        require(!blacklisted[msg.sender] && !blacklisted[to], "blacklisted");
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
        require(!paused, "paused");
        require(!blacklisted[from] && !blacklisted[to], "blacklisted");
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

contract MockChainlinkCrOracle {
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

contract MockVaultRelayer {
    address public settlement;

    function init(address settlement_) external {
        require(settlement == address(0), "already init");
        settlement = settlement_;
    }

    function transferFrom(address token, address from, address to, uint256 amount) external {
        require(msg.sender == settlement, "GPv2: not settlement");
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x23b872dd, from, to, amount));
        require(ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool)))), "GPv2: transferFrom failed");
    }
}

contract MockGPv2Settlement {
    struct OrderData {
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

    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant ORDER_TYPEHASH =
        keccak256(
            "Order(address sellToken,address buyToken,address receiver,uint256 sellAmount,uint256 buyAmount,uint32 validTo,bytes32 appData,uint256 feeAmount,string kind,bool partiallyFillable,string sellTokenBalance,string buyTokenBalance)"
        );
    bytes4 private constant ERC1271_MAGIC = 0x1626ba7e;

    bytes32 public domainSeparator;
    address public vaultRelayer;
    mapping(bytes => uint256) public filledAmount;
    mapping(bytes => bool) public preSignature;

    event OrderInvalidated(address indexed owner, bytes orderUid);
    event PreSignature(address indexed owner, bytes orderUid, bool signed);
    event Trade(
        address indexed owner,
        address sellToken,
        address buyToken,
        uint256 sellAmount,
        uint256 buyAmount,
        uint256 feeAmount,
        bytes orderUid
    );

    function init(address vaultRelayer_) external {
        require(vaultRelayer == address(0), "already init");
        vaultRelayer = vaultRelayer_;
        domainSeparator = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256("Gnosis Protocol"),
                keccak256("v2"),
                block.chainid,
                address(this)
            )
        );
    }

    function computeOrderDigest(OrderData memory order) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                ORDER_TYPEHASH,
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
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    function packOrderUid(bytes32 orderDigest, address owner, uint32 validTo) public pure returns (bytes memory) {
        return abi.encodePacked(orderDigest, owner, validTo);
    }

    function invalidateOrder(bytes calldata orderUid) external {
        require(orderUid.length == 56, "GPv2: invalid uid");
        address owner = address(bytes20(orderUid[32:52]));
        require(owner == msg.sender, "GPv2: not owner");
        filledAmount[orderUid] = type(uint256).max;
        emit OrderInvalidated(owner, orderUid);
    }

    function setPreSignature(bytes calldata orderUid, bool signed) external {
        require(orderUid.length == 56, "GPv2: invalid uid");
        address owner = address(bytes20(orderUid[32:52]));
        require(owner == msg.sender, "GPv2: not owner");
        preSignature[orderUid] = signed;
        emit PreSignature(owner, orderUid, signed);
    }

    /// 模拟 CoW Driver/Settlement 通过 ERC-1271 结算金库订单（严格使用 staticcall 验签）。
    function settleEip1271Order(
        OrderData calldata order,
        address owner,
        bytes calldata signature,
        uint256 buyAmountDelivered
    ) external returns (bytes memory orderUid) {
        require(block.timestamp <= order.validTo, "GPv2: order expired");
        bytes32 orderDigest = computeOrderDigest(order);
        orderUid = packOrderUid(orderDigest, owner, order.validTo);
        require(filledAmount[orderUid] == 0, "GPv2: order filled");
        require(buyAmountDelivered >= order.buyAmount, "GPv2: limit price");

        (bool ok, bytes memory ret) = owner.staticcall(
            abi.encodeWithSelector(IERC1271Vault.isValidSignature.selector, orderDigest, signature)
        );
        require(ok && ret.length == 32 && abi.decode(ret, (bytes4)) == ERC1271_MAGIC, "GPv2: invalid eip1271 signature");

        filledAmount[orderUid] = order.sellAmount;
        _deliverAndEmit(order, owner, buyAmountDelivered, orderUid);
    }

    function _deliverAndEmit(
        OrderData calldata order,
        address owner,
        uint256 buyAmountDelivered,
        bytes memory orderUid
    ) private {
        MockVaultRelayer(vaultRelayer).transferFrom(order.sellToken, owner, address(this), order.sellAmount);

        (bool sendOk, bytes memory sendRet) = order.buyToken.call(
            abi.encodeWithSelector(0xa9059cbb, order.receiver, buyAmountDelivered)
        );
        require(
            sendOk && (sendRet.length == 0 || (sendRet.length >= 32 && abi.decode(sendRet, (bool)))),
            "GPv2: transfer failed"
        );

        emit Trade(
            owner,
            order.sellToken,
            order.buyToken,
            order.sellAmount,
            buyAmountDelivered,
            order.feeAmount,
            orderUid
        );
    }
}

contract MockEthReentrancyAttacker {
    address public immutable vault;
    bool public attempted;
    bool public reenterSucceeded;

    constructor(address vault_) {
        vault = vault_;
    }

    receive() external payable {
        if (!attempted) {
            attempted = true;
            (bool ok, ) = vault.call(
                abi.encodeWithSelector(IVaultTargets.withdrawETH.selector, address(this), 1 wei)
            );
            reenterSucceeded = ok;
        }
    }
}

contract MockMulticall3 {
    struct Call3 {
        address target;
        bool allowFailure;
        bytes callData;
    }

    struct Result {
        bool success;
        bytes returnData;
    }

    function getBlockNumber() external view returns (uint256) {
        return block.number;
    }

    function getCurrentBlockTimestamp() external view returns (uint256) {
        return block.timestamp;
    }

    function getEthBalance(address addr) external view returns (uint256) {
        return addr.balance;
    }

    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory returnData) {
        uint256 length = calls.length;
        returnData = new Result[](length);
        for (uint256 i = 0; i < length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call(calls[i].callData);
            if (!calls[i].allowFailure) {
                require(ok, "Multicall3: call failed");
            }
            returnData[i] = Result(ok, ret);
        }
    }
}

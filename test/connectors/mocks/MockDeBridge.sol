// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDlnSource} from "../../../contracts/connectors/interfaces/IDlnSource.sol";
import {IDlnDestination} from "../../../contracts/connectors/interfaces/IDlnDestination.sol";

/**
 * @notice Test doubles for the deBridge contracts the TRON connector talks to.
 * @dev They reproduce the behaviour of the live contracts that the connector
 *      depends on, as read from the verified sources (DlnSource 1.8.0,
 *      DlnDestination 1.7.1, DlnExternalCallAdapter 1.2.0, DeBridgeGate and
 *      CallProxy) and checked on Base and TRON mainnet:
 *
 *      - the order id commits to every field of the order, with the external
 *        call entering as its hash;
 *      - the maker and the nonce of an order come from `tx.origin`;
 *      - the protocol fee is taken out of the give amount, and a cancel refunds
 *        the give amount, that fee and the fixed native fee with plain
 *        transfers and no callback;
 *      - fulfilment checks the order id but not that the order exists anywhere;
 *      - an external call must start with the envelope version byte, is run by
 *        a shared executor that approves the target and calls it, and reverts
 *        the fulfilment when the envelope requires success; it runs only when
 *        the taker names a reward beneficiary, and an envelope that forbids
 *        delayed execution cannot be fulfilled any other way;
 *      - besides the order authority, deBridge governance can cancel an
 *        unfilled order, and only in favour of the beneficiary the order names;
 *      - a message is executed by the call proxy, which exposes the source
 *        chain and sender only for the duration of the call and reverts the
 *        claim when the target reverts.
 *
 *      test/forking/TronEntryBaseFork.t.sol runs the same flows against the
 *      live contracts.
 */
library DlnOrderCodec {
    /// @dev Same packing as deBridge `DlnOrderLib.getOrderId`.
    function orderId(IDlnDestination.Order memory order) internal pure returns (bytes32) {
        bytes memory encoded = abi.encodePacked(
            order.makerOrderNonce,
            uint8(order.makerSrc.length),
            order.makerSrc,
            order.giveChainId,
            uint8(order.giveTokenAddress.length),
            order.giveTokenAddress,
            order.giveAmount,
            order.takeChainId
        );
        encoded = abi.encodePacked(
            encoded,
            uint8(order.takeTokenAddress.length),
            order.takeTokenAddress,
            order.takeAmount,
            uint8(order.receiverDst.length),
            order.receiverDst
        );
        encoded = abi.encodePacked(
            encoded,
            uint8(order.givePatchAuthoritySrc.length),
            order.givePatchAuthoritySrc,
            uint8(order.orderAuthorityAddressDst.length),
            order.orderAuthorityAddressDst
        );
        encoded = abi.encodePacked(
            encoded,
            uint8(order.allowedTakerDst.length),
            order.allowedTakerDst,
            uint8(order.allowedCancelBeneficiarySrc.length),
            order.allowedCancelBeneficiarySrc,
            order.externalCall.length > 0
        );
        if (order.externalCall.length > 0) {
            encoded = abi.encodePacked(encoded, keccak256(order.externalCall));
        }
        return keccak256(encoded);
    }

    function toAddress(bytes memory value) internal pure returns (address result) {
        require(value.length == 20, "bad address length");
        assembly ("memory-safe") {
            result := shr(96, mload(add(value, 0x20)))
        }
    }
}

/// @notice USDT as deployed on TRON: `transfer` returns false although it
///         succeeded; `transferFrom` and `approve` return true. Verified
///         against TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t.
contract TronUsdtMock is ERC20 {
    address internal constant FEE_SINK = address(0xFEE);

    /// @dev The token has a transfer fee switch that its issuer has never
    ///      turned on. The fee is taken out of what the recipient gets.
    uint256 public feeBps;

    constructor() ERC20("Tether USD", "USDT") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setFeeBps(uint256 bps) external {
        feeBps = bps;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        _move(msg.sender, to, value);
        return false;
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        _spendAllowance(from, msg.sender, value);
        _move(from, to, value);
        return true;
    }

    function _move(address from, address to, uint256 value) private {
        uint256 fee = (value * feeBps) / 10_000;
        _transfer(from, to, value - fee);
        if (fee != 0) _transfer(from, FEE_SINK, fee);
    }
}

contract MockCallProxy {
    error CallProxyBadRole();
    error ExternalCallFailed();

    address public immutable gate;
    uint256 public submissionChainIdFrom;
    bytes public submissionNativeSender;

    constructor() {
        gate = msg.sender;
    }

    /// @dev Message execution with REVERT_IF_EXTERNAL_FAIL and PROXY_WITH_SENDER.
    function execute(
        address target,
        bytes calldata data,
        bytes calldata nativeSender,
        uint256 chainIdFrom
    ) external {
        if (msg.sender != gate) revert CallProxyBadRole();
        submissionChainIdFrom = chainIdFrom;
        submissionNativeSender = nativeSender;
        bool ok;
        if (target.code.length != 0) {
            (ok, ) = target.call(data);
        }
        submissionChainIdFrom = 0;
        submissionNativeSender = "";
        if (!ok) revert ExternalCallFailed();
    }

    /// @dev Message execution without PROXY_WITH_SENDER: the sender is not exposed.
    function executeWithoutSender(address target, bytes calldata data) external {
        if (msg.sender != gate) revert CallProxyBadRole();
        (bool ok, ) = target.call(data);
        if (!ok) revert ExternalCallFailed();
    }
}

contract MockDeBridgeGate {
    struct Message {
        uint256 dstChainId;
        bytes target;
        bytes data;
        address sender;
        uint256 executionFee;
    }

    error WrongAutoArgument();
    error WrongChainTo();
    error TransferAmountNotCoverFees();

    uint256 public immutable chainId;
    MockCallProxy public callProxy;
    uint256 public globalFixedNativeFee;
    mapping(uint256 => bool) public supportedChain;
    /// @dev A chain's own fee replaces the global one when it is not zero.
    mapping(uint256 => uint256) public chainFixedFee;
    Message[] internal _messages;

    constructor(uint256 chainId_, uint256 fixedFee, uint256 peerChainId) {
        chainId = chainId_;
        globalFixedNativeFee = fixedFee;
        supportedChain[peerChainId] = true;
        callProxy = new MockCallProxy();
    }

    function getChainToConfig(uint256 chain) external view returns (uint256, bool, uint16) {
        return (chainFixedFee[chain], supportedChain[chain], 0);
    }

    function setFixedFee(uint256 fee) external {
        globalFixedNativeFee = fee;
    }

    function setChainFixedFee(uint256 chain, uint256 fee) external {
        chainFixedFee[chain] = fee;
    }

    function replaceCallProxy() external {
        callProxy = new MockCallProxy();
    }

    function sendMessage(
        uint256 dstChainId,
        bytes memory target,
        bytes memory data
    ) external payable returns (bytes32 submissionId) {
        if (target.length == 0 || data.length == 0) revert WrongAutoArgument();
        if (!supportedChain[dstChainId]) revert WrongChainTo();
        uint256 fee = chainFixedFee[dstChainId];
        if (fee == 0) fee = globalFixedNativeFee;
        if (msg.value < fee) revert TransferAmountNotCoverFees();
        _messages.push(
            Message({
                dstChainId: dstChainId,
                target: target,
                data: data,
                sender: msg.sender,
                executionFee: msg.value - fee
            })
        );
        submissionId = keccak256(abi.encode(chainId, _messages.length));
    }

    function messageCount() external view returns (uint256) {
        return _messages.length;
    }

    function getMessage(uint256 index) external view returns (Message memory) {
        return _messages[index];
    }

    /// @dev What the destination gate does when a validator-signed message is
    ///      claimed. `nativeSender` and `chainIdFrom` are whatever the caller
    ///      passes, so tests can also deliver forged origins.
    function deliver(
        uint256 chainIdFrom,
        bytes calldata nativeSender,
        address target,
        bytes calldata data
    ) external {
        callProxy.execute(target, data, nativeSender, chainIdFrom);
    }

    function deliverWithoutSender(address target, bytes calldata data) external {
        callProxy.executeWithoutSender(target, data);
    }
}

contract MockDlnSource {
    using SafeERC20 for IERC20;

    struct GiveOrderState {
        uint8 status;
        uint160 giveTokenAddress;
        uint88 nativeFixFee;
        uint48 takeChainId;
        uint208 percentFee;
        uint256 giveAmount;
        address affiliateBeneficiary;
        uint256 affiliateAmount;
    }

    error WrongFixedFee(uint256 received, uint256 actual);
    error NotSupportedDstChain();
    error WrongAddressLength();
    error IncorrectOrderStatus();
    error MismatchedTransferAmount();
    error EthTransferFailed();

    uint8 internal constant STATUS_CREATED = 1;
    uint8 internal constant STATUS_CLAIMED_UNLOCK = 2;
    uint8 internal constant STATUS_CLAIMED_CANCEL = 3;

    uint256 public immutable chainId;
    /// @dev The live TokenLib ignores the return value of TRON USDT only.
    bool public immutable ignoreTransferReturn;
    uint88 public globalFixedNativeFee;
    uint16 public globalTransferFeeBps = 4;
    mapping(uint256 => bool) public supportedChain;
    mapping(address => uint256) public masterNonce;
    mapping(bytes32 => GiveOrderState) public giveOrders;
    mapping(bytes32 => IDlnDestination.Order) internal _orders;
    bytes32[] public orderIds;
    uint256 public pullShortfall;

    event CreatedOrder(bytes32 indexed orderId, IDlnDestination.Order order);

    constructor(uint256 chainId_, uint88 fixedFee, uint256 peerChainId, bool ignoreTransferReturn_) {
        chainId = chainId_;
        globalFixedNativeFee = fixedFee;
        supportedChain[peerChainId] = true;
        ignoreTransferReturn = ignoreTransferReturn_;
    }

    function setFixedFee(uint88 fee) external {
        globalFixedNativeFee = fee;
    }

    /// @dev Not a behaviour of the live contract, which insists on receiving
    ///      the full give amount. It stands for a future DlnSource that takes
    ///      less than it was approved for, to exercise the callers' own check.
    function setPullShortfall(uint256 shortfall) external {
        pullShortfall = shortfall;
    }

    function orderCount() external view returns (uint256) {
        return orderIds.length;
    }

    function getOrder(bytes32 orderId) external view returns (IDlnDestination.Order memory) {
        return _orders[orderId];
    }

    function createOrder(
        IDlnSource.OrderCreation calldata creation,
        bytes calldata,
        uint32,
        bytes calldata
    ) external payable returns (bytes32 orderId) {
        if (!supportedChain[creation.takeChainId]) revert NotSupportedDstChain();
        if (
            creation.takeTokenAddress.length != 20 ||
            creation.receiverDst.length != 20 ||
            creation.orderAuthorityAddressDst.length != 20 ||
            (creation.allowedTakerDst.length > 0 && creation.allowedTakerDst.length != 20) ||
            (creation.allowedCancelBeneficiarySrc.length > 0 &&
                creation.allowedCancelBeneficiarySrc.length != 20)
        ) revert WrongAddressLength();
        if (msg.value != globalFixedNativeFee) revert WrongFixedFee(msg.value, globalFixedNativeFee);

        IDlnDestination.Order memory order;
        // solhint-disable-next-line avoid-tx-origin
        order.makerOrderNonce = uint64(masterNonce[tx.origin]++);
        // solhint-disable-next-line avoid-tx-origin
        order.makerSrc = abi.encodePacked(tx.origin);
        order.giveChainId = chainId;
        order.giveTokenAddress = abi.encodePacked(creation.giveTokenAddress);
        order.takeTokenAddress = creation.takeTokenAddress;
        order.takeAmount = creation.takeAmount;
        order.takeChainId = creation.takeChainId;
        order.receiverDst = creation.receiverDst;
        order.givePatchAuthoritySrc = abi.encodePacked(creation.givePatchAuthoritySrc);
        order.orderAuthorityAddressDst = creation.orderAuthorityAddressDst;
        order.allowedTakerDst = creation.allowedTakerDst;
        order.externalCall = creation.externalCall;
        order.allowedCancelBeneficiarySrc = creation.allowedCancelBeneficiarySrc;

        IERC20 token = IERC20(creation.giveTokenAddress);
        uint256 balanceBefore = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), creation.giveAmount - pullShortfall);
        if (token.balanceOf(address(this)) - balanceBefore != creation.giveAmount - pullShortfall) {
            revert MismatchedTransferAmount();
        }

        uint256 percentFee = (uint256(globalTransferFeeBps) * creation.giveAmount) / 10_000;
        order.giveAmount = creation.giveAmount - percentFee;

        orderId = DlnOrderCodec.orderId(order);
        GiveOrderState storage state = giveOrders[orderId];
        if (state.status != 0) revert IncorrectOrderStatus();
        state.status = STATUS_CREATED;
        state.giveTokenAddress = uint160(creation.giveTokenAddress);
        state.nativeFixFee = globalFixedNativeFee;
        state.takeChainId = uint48(creation.takeChainId);
        state.percentFee = uint208(percentFee);
        state.giveAmount = order.giveAmount;

        _orders[orderId] = order;
        orderIds.push(orderId);
        emit CreatedOrder(orderId, order);
    }

    /// @dev What `claimCancel` does once the cancel message from the take
    ///      chain is executed. Returns false, as the live contract does by
    ///      emitting an event, when the order is not in the created state.
    function mockClaimCancel(bytes32 orderId, address beneficiary) external returns (bool) {
        GiveOrderState storage state = giveOrders[orderId];
        if (state.status != STATUS_CREATED) return false;
        state.status = STATUS_CLAIMED_CANCEL;
        _send(address(state.giveTokenAddress), beneficiary, state.giveAmount + state.percentFee);
        (bool ok, ) = beneficiary.call{value: state.nativeFixFee}("");
        if (!ok) revert EthTransferFailed();
        return true;
    }

    /// @dev What `claimUnlock` does for the taker that fulfilled the order.
    function mockClaimUnlock(bytes32 orderId, address beneficiary) external returns (bool) {
        GiveOrderState storage state = giveOrders[orderId];
        if (state.status != STATUS_CREATED) return false;
        state.status = STATUS_CLAIMED_UNLOCK;
        _send(address(state.giveTokenAddress), beneficiary, state.giveAmount);
        return true;
    }

    function _send(address token, address to, uint256 amount) private {
        if (ignoreTransferReturn) {
            (bool ok, ) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
            require(ok, "transfer reverted");
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }
}

/// @notice The shared executor every hook is run by. Its address is all a hook
///         target sees as `msg.sender`.
contract MockExternalCallExecutor {
    using SafeERC20 for IERC20;

    struct ExternalCallPayload {
        address to;
        uint32 txGas;
        bytes callData;
    }

    error AdapterBadRole();
    error NotEnoughTxGas();

    address public immutable adapter;
    bool public immutable ignoreTransferReturn;

    constructor(bool ignoreTransferReturn_) {
        adapter = msg.sender;
        ignoreTransferReturn = ignoreTransferReturn_;
    }

    function onERC20Received(
        bytes32,
        address token,
        uint256 transferredAmount,
        address fallbackAddress,
        bytes memory payload
    ) external returns (bool callSucceeded, bytes memory callResult) {
        if (msg.sender != adapter) revert AdapterBadRole();
        uint256 preBalance = IERC20(token).balanceOf(address(this)) - transferredAmount;
        ExternalCallPayload memory data = abi.decode(payload, (ExternalCallPayload));

        if (_isProhibited(data.callData) || data.to == address(0)) {
            _send(token, fallbackAddress, transferredAmount);
            return (false, "Prohibited selector");
        }
        if (transferredAmount != 0) IERC20(token).forceApprove(data.to, transferredAmount);

        if (data.to.code.length != 0) {
            if (data.txGas > 0) {
                if (gasleft() < (uint256(data.txGas) * 64) / 63) revert NotEnoughTxGas();
                (callSucceeded, callResult) = data.to.call{gas: data.txGas}(data.callData);
            } else {
                (callSucceeded, callResult) = data.to.call(data.callData);
            }
        }

        uint256 amountLeft = IERC20(token).balanceOf(address(this)) - preBalance;
        if (amountLeft != 0) {
            _send(token, fallbackAddress, amountLeft);
            IERC20(token).forceApprove(data.to, 0);
        }
    }

    function _isProhibited(bytes memory callData) private pure returns (bool) {
        if (callData.length < 4) return false;
        bytes4 selector;
        assembly ("memory-safe") {
            selector := mload(add(callData, 0x20))
        }
        return
            selector == IERC20.approve.selector ||
            selector == IERC20.transferFrom.selector ||
            selector == IERC20.transfer.selector ||
            selector == bytes4(keccak256("increaseAllowance(address,uint256)"));
    }

    function _send(address token, address to, uint256 amount) private {
        if (ignoreTransferReturn) {
            (bool ok, ) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
            require(ok, "transfer reverted");
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }
}

contract MockExternalCallAdapter {
    using SafeERC20 for IERC20;

    struct ExternalCallEnvelopV1 {
        address fallbackAddress;
        address executorAddress;
        uint160 executionFee;
        bool allowDelayedExecution;
        bool requireSuccessfullExecution;
        bytes payload;
    }

    error DlnBadRole();
    error UnknownEnvelopeVersion(uint8 version);
    error DisabledDelayedExecution();
    error DelayedExecutionNotModelled();
    error FailedExecuteExternalCall(bytes32 orderId, address executor, bytes callResult);

    address public immutable dlnDestination;
    MockExternalCallExecutor public immutable defaultExecutor;
    bool public immutable ignoreTransferReturn;

    constructor(bool ignoreTransferReturn_) {
        dlnDestination = msg.sender;
        ignoreTransferReturn = ignoreTransferReturn_;
        defaultExecutor = new MockExternalCallExecutor(ignoreTransferReturn_);
    }

    /// @dev With no reward beneficiary the live adapter only registers the
    ///      call for a later `executeCall`, and refuses to when the envelope
    ///      forbids delayed execution. With one it executes at once.
    function receiveCall(
        bytes32 orderId,
        address token,
        uint256 amount,
        bytes memory externalCall,
        address rewardBeneficiary
    ) external {
        if (msg.sender != dlnDestination) revert DlnBadRole();
        uint8 version = uint8(externalCall[0]);
        if (version != 1) revert UnknownEnvelopeVersion(version);

        bytes memory envelopeData = new bytes(externalCall.length - 1);
        for (uint256 i = 1; i < externalCall.length; ++i) {
            envelopeData[i - 1] = externalCall[i];
        }
        ExternalCallEnvelopV1 memory envelope = abi.decode(envelopeData, (ExternalCallEnvelopV1));
        if (rewardBeneficiary == address(0)) {
            if (!envelope.allowDelayedExecution) revert DisabledDelayedExecution();
            revert DelayedExecutionNotModelled();
        }
        require(envelope.executionFee == 0, "execution fee not modelled");

        address executor = envelope.executorAddress == address(0)
            ? address(defaultExecutor)
            : envelope.executorAddress;
        if (ignoreTransferReturn) {
            (bool sent, ) = token.call(abi.encodeCall(IERC20.transfer, (executor, amount)));
            require(sent, "transfer reverted");
        } else {
            IERC20(token).safeTransfer(executor, amount);
        }
        (bool ok, bytes memory result) = MockExternalCallExecutor(executor).onERC20Received(
            orderId,
            token,
            amount,
            envelope.fallbackAddress,
            envelope.payload
        );
        if (envelope.requireSuccessfullExecution && !ok) {
            revert FailedExecuteExternalCall(orderId, executor, result);
        }
    }
}

contract MockDlnDestination {
    using SafeERC20 for IERC20;

    struct PendingCancel {
        bytes32 orderId;
        address beneficiary;
        uint256 giveChainId;
    }

    error WrongChain();
    error MismatchedOrderId();
    error IncorrectOrderStatus();
    error Unauthorized();
    error InsufficientTakerAmount();
    error AllowOnlyForBeneficiary(bytes expectedBeneficiary);
    error AttemptToCancelWithoutBeneficiary();
    error TransferAmountNotCoverFees();

    address public delegatedCanceller;

    uint8 internal constant STATUS_FULFILLED = 1;
    uint8 internal constant STATUS_SENT_CANCEL = 3;

    uint256 public immutable chainId;
    uint256 public immutable gateFixedFee;
    MockExternalCallAdapter public immutable externalCallAdapter;
    mapping(bytes32 => uint8) public takeStatus;
    PendingCancel[] internal _cancels;

    constructor(uint256 chainId_, uint256 gateFixedFee_, bool ignoreTransferReturn) {
        chainId = chainId_;
        gateFixedFee = gateFixedFee_;
        externalCallAdapter = new MockExternalCallAdapter(ignoreTransferReturn);
    }

    function getOrderId(IDlnDestination.Order memory order) public pure returns (bytes32) {
        return DlnOrderCodec.orderId(order);
    }

    function cancelCount() external view returns (uint256) {
        return _cancels.length;
    }

    function getCancel(uint256 index) external view returns (PendingCancel memory) {
        return _cancels[index];
    }

    /// @dev The entry point without a reward beneficiary: a plain order is
    ///      delivered, a hooked one is only registered for later execution.
    function fulfillOrder(
        IDlnDestination.Order memory order,
        uint256 fulfillAmount,
        bytes32 orderId,
        bytes calldata,
        address unlockAuthority
    ) external payable {
        _fulfillOrder(order, fulfillAmount, orderId, unlockAuthority, address(0));
    }

    /// @dev The entry point takers use for hooked orders: the hook runs in the
    ///      same transaction.
    function fulfillOrder(
        IDlnDestination.Order memory order,
        uint256 fulfillAmount,
        bytes32 orderId,
        bytes calldata,
        address unlockAuthority,
        address externalCallRewardBeneficiary
    ) external payable {
        _fulfillOrder(order, fulfillAmount, orderId, unlockAuthority, externalCallRewardBeneficiary);
    }

    function _fulfillOrder(
        IDlnDestination.Order memory order,
        uint256 fulfillAmount,
        bytes32 orderId,
        address unlockAuthority,
        address rewardBeneficiary
    ) private {
        if (order.takeChainId != chainId) revert WrongChain();
        if (getOrderId(order) != orderId) revert MismatchedOrderId();
        if (takeStatus[orderId] != 0) revert IncorrectOrderStatus();
        if (
            order.allowedTakerDst.length > 0 &&
            DlnOrderCodec.toAddress(order.allowedTakerDst) != unlockAuthority
        ) revert Unauthorized();
        if (fulfillAmount < order.takeAmount) revert InsufficientTakerAmount();

        address token = DlnOrderCodec.toAddress(order.takeTokenAddress);
        address tokenReceiver = order.externalCall.length > 0
            ? address(externalCallAdapter)
            : DlnOrderCodec.toAddress(order.receiverDst);
        IERC20(token).safeTransferFrom(msg.sender, tokenReceiver, fulfillAmount);

        takeStatus[orderId] = STATUS_FULFILLED;
        if (order.externalCall.length > 0) {
            externalCallAdapter.receiveCall(
                orderId,
                token,
                fulfillAmount,
                order.externalCall,
                rewardBeneficiary
            );
        }
    }

    /// @dev deBridge governance can cancel any unfilled order that names a
    ///      cancel beneficiary, and only in favour of that beneficiary.
    function setDelegatedCanceller(address account) external {
        delegatedCanceller = account;
    }

    function sendEvmOrderCancel(
        IDlnDestination.Order memory order,
        address cancelBeneficiary,
        uint256
    ) external payable {
        if (order.takeChainId != chainId) revert WrongChain();
        if (msg.sender != DlnOrderCodec.toAddress(order.orderAuthorityAddressDst)) {
            if (msg.sender != delegatedCanceller) revert Unauthorized();
            if (order.allowedCancelBeneficiarySrc.length == 0) revert AttemptToCancelWithoutBeneficiary();
        }
        if (
            order.allowedCancelBeneficiarySrc.length > 0 &&
            DlnOrderCodec.toAddress(order.allowedCancelBeneficiarySrc) != cancelBeneficiary
        ) revert AllowOnlyForBeneficiary(order.allowedCancelBeneficiarySrc);

        bytes32 orderId = getOrderId(order);
        if (takeStatus[orderId] != 0) revert IncorrectOrderStatus();
        takeStatus[orderId] = STATUS_SENT_CANCEL;
        if (msg.value < gateFixedFee) revert TransferAmountNotCoverFees();
        _cancels.push(
            PendingCancel({orderId: orderId, beneficiary: cancelBeneficiary, giveChainId: order.giveChainId})
        );
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IEpochVault} from "../tick/interfaces/IEpochVault.sol";
import {DeBridgePeer} from "./base/DeBridgePeer.sol";
import {IConnectorVault} from "./interfaces/IConnectorVault.sol";
import {IDlnSource} from "./interfaces/IDlnSource.sol";
import {IDlnDestination} from "./interfaces/IDlnDestination.sol";
import {ConnectorCodec, ITronDepositHook} from "./libraries/ConnectorCodec.sol";
import {ExactTransfer} from "./libraries/ExactTransfer.sol";

/**
 * @title EvmTronConnector
 * @notice The EVM side of the TRON entry. It is an ordinary depositor in the
 *         cross-chain `EpochVault`: it queues the money TRON users send, holds
 *         the vault shares that back their mirror token, redeems those shares
 *         when they leave and sends the proceeds back to TRON.
 * @dev The vault is asynchronous, so both directions are queues:
 *
 *      deposit  TRON order filled -> `onDeposit` queues it in the vault ->
 *               the epoch clears -> `finalizeDeposits` tells the gateway how
 *               many shares to mint.
 *      redeem   gateway message -> shares queued in the vault -> the epoch
 *               clears and is funded -> `settlePayout` creates the DLN order
 *               that pays USDT on TRON.
 *
 *      Trust boundaries:
 *
 *      - `onDeposit` is reached through a DLN fulfilment, which authenticates
 *        nothing (see `DeBridgePeer`). It therefore treats every call as a
 *        fresh deposit of the tokens that actually arrived, for the receiver
 *        the caller named, under an id this contract assigns. A forged call
 *        can only give its own money to someone.
 *      - Shares leave the backing only on an authenticated gateway message.
 *        The mirror supply on TRON can never exceed `allocatedShares`, because
 *        an acknowledgement is counted here before it is minted there and a
 *        redemption is burned there before it is counted here.
 *      - The owner can pause new deposits, set the deposit limits, name the
 *        keeper and recover foreign tokens. It cannot touch the vault asset,
 *        the shares, the native coin or any payout, and it cannot stop anyone
 *        from leaving.
 *
 *      Every state has an exit that needs no permission: an unfilled deposit
 *      order is cancelled after its deadline, a deposit stuck in an uncleared
 *      epoch is refunded, a payout is settled by anyone once the keeper's
 *      window has passed, and a payout DLN will not deliver can be redirected
 *      by its controller to an address on this chain.
 */
contract EvmTronConnector is DeBridgePeer, Ownable2Step, Pausable, ReentrancyGuard, ITronDepositHook {
    using SafeERC20 for IERC20;
    using ExactTransfer for IERC20;
    using Math for uint256;

    uint256 internal constant WAD = 1e18;

    /// @notice Payout ids of refunded deposits are `REFUND_PAYOUT_FLAG | depositId`,
    ///         so they never collide with redemption ids, which the gateway counts
    ///         from one.
    uint256 public constant REFUND_PAYOUT_FLAG = 1 << 255;

    /// @notice `minAssetsOut` of a payout whose controller has not chosen a
    ///         minimum yet. Such a payout cannot be bridged.
    uint256 public constant UNSET_MIN_ASSETS = type(uint256).max;

    uint64 public constant MAX_KEEPER_WINDOW = 7 days;
    uint64 public constant MIN_STUCK_DEPOSIT_DELAY = 1 days;
    uint64 public constant MAX_STUCK_DEPOSIT_DELAY = 30 days;

    enum DepositState {
        None,
        Queued,
        Finalized,
        Cancelled
    }

    enum PayoutState {
        None,
        // Redemption received; the vault has not accepted the request yet.
        Received,
        // Redemption queued in the vault.
        Requested,
        // The asset is here, waiting to be sent.
        Ready,
        // A DLN order holds the asset. It ends either delivered on TRON or
        // cancelled, which `reopenPayout` turns back into `Ready`.
        Bridging,
        // Paid on this chain, or nothing to pay.
        Paid
    }

    struct DepositRecord {
        address receiver;
        DepositState state;
        uint256 assets;
        uint256 vaultRequestId;
        uint256 shares;
        bytes32 ref;
    }

    struct Payout {
        address controller;
        uint64 updateSeq;
        PayoutState state;
        bool toBase;
        address receiver;
        uint64 readyAt;
        uint256 shares;
        uint256 assets;
        uint256 minAssetsOut;
        uint256 vaultRequestId;
        bytes32 orderId;
        address feePayer;
        uint256 orderFee;
    }

    error InvalidAsset();
    error InvalidConfig();
    error InvalidState();
    error InvalidBatch();
    error InvalidMessage();
    error AmountOutOfRange(uint256 amount, uint256 min);
    error DepositCapExceeded(uint256 exposure, uint256 cap);
    error DeadlineExpired();
    error DeadlineNotReached();
    error InvalidBeneficiary();
    error NotStuck();
    error UnknownPayout();
    error NotController();
    error KeeperWindowActive(uint256 opensAt);
    error MinimumNotSet();
    error BelowMinimum(uint256 takeAmount, uint256 minAssetsOut);
    error TakeAmountNotMinimum(uint256 takeAmount, uint256 minAssetsOut);
    error WrongFee(uint256 sent, uint256 required);
    error OrderNotFunded();
    error OrderNotCancelled();
    error Insolvent();
    error NothingOwed();
    error NativeTransferFailed();
    error BackingTokenRescueForbidden();

    IConnectorVault public immutable vault;
    IERC20 public immutable asset;

    /// @notice USDT on the peer chain, the token a payout order asks takers to
    ///         deliver there.
    address public immutable peerAsset;

    uint32 public immutable referralCode;

    /// @notice How long after a payout becomes ready only the keeper may
    ///         bridge it. Afterwards anyone may, at exactly the controller's
    ///         minimum.
    uint64 public immutable keeperWindow;

    /// @notice How long a deposit must sit in a closed, uncleared epoch before
    ///         anyone may cancel it and refund the depositor.
    uint64 public immutable stuckDepositDelay;

    address public keeper;
    uint256 public minDepositAssets;

    /// @notice Ceiling on what TRON users hold through this connector:
    ///         assets waiting in the deposit queue plus shares already
    ///         backing the mirror, the shares counted one for one.
    uint256 public depositCap;

    uint256 public depositCount;

    /// @notice Assets of deposits waiting in the vault queue.
    uint256 public pendingDepositAssets;

    /// @notice Vault shares backing the mirror token supply on TRON.
    uint256 public allocatedShares;

    /// @notice Shares of redemptions the vault has not accepted yet.
    uint256 public queuedRedeemShares;

    /// @notice Assets held here for payouts that are ready to be sent.
    uint256 public pendingPayoutAssets;

    /// @notice Native coin this contract holds for the accounts that paid the
    ///         fee of an order that was later cancelled.
    uint256 public nativeOwedTotal;
    mapping(address account => uint256) public nativeOwed;

    mapping(uint256 depositId => DepositRecord) internal _deposits;
    mapping(uint256 payoutId => Payout) internal _payouts;

    event DepositQueued(
        uint256 indexed depositId,
        bytes32 indexed ref,
        address indexed receiver,
        uint256 assets,
        uint256 vaultRequestId
    );
    event DepositFinalized(uint256 indexed depositId, address indexed receiver, uint256 shares);
    event DepositAckSent(bytes32 indexed messageId, uint256 deposits, uint256 shares);
    event DepositCancelled(
        uint256 indexed depositId,
        uint256 indexed payoutId,
        address indexed receiver,
        uint256 assets
    );
    event DepositOrderCancelRequested(bytes32 indexed orderId, bytes32 indexed ref, address caller);
    event RedeemReceived(
        uint256 indexed payoutId,
        address indexed controller,
        address indexed receiver,
        uint256 shares,
        uint256 minAssetsOut
    );
    event RedeemQueued(uint256 indexed payoutId, uint256 vaultRequestId);
    event RedeemQueueFailed(uint256 indexed payoutId);
    event PayoutReady(uint256 indexed payoutId, uint256 assets);
    event PayoutUpdated(
        uint256 indexed payoutId,
        uint64 seq,
        bool toBase,
        address receiver,
        uint256 minAssetsOut
    );
    event PayoutOrderCreated(
        uint256 indexed payoutId,
        bytes32 indexed orderId,
        address indexed receiver,
        uint256 assets,
        uint256 takeAmount,
        address caller
    );
    event PayoutReopened(uint256 indexed payoutId, bytes32 indexed orderId);
    event PayoutPaidOnBase(uint256 indexed payoutId, address indexed receiver, uint256 assets);
    event KeeperSet(address indexed keeper);
    event DepositLimitsSet(uint256 minAssets, uint256 cap);

    /**
     * @param vault_ The EpochVault to deposit into. It is a parameter with no
     *        default so that a deployment can never point at a vault by accident.
     * @param peerAsset_ USDT on the peer chain (20-byte address).
     * @dev Deposits stay closed until the owner sets the deposit limits, and
     *      nothing works at all until `setPeer` binds the gateway.
     */
    constructor(
        address owner_,
        address vault_,
        address peerAsset_,
        address gate_,
        address dlnSource_,
        address dlnDestination_,
        uint256 peerChainId_,
        uint32 referralCode_,
        address keeper_,
        uint64 keeperWindow_,
        uint64 stuckDepositDelay_
    ) DeBridgePeer(gate_, dlnSource_, dlnDestination_, peerChainId_) Ownable(owner_) {
        if (vault_ == address(0) || peerAsset_ == address(0)) revert AddressZero();
        if (
            keeperWindow_ > MAX_KEEPER_WINDOW ||
            stuckDepositDelay_ < MIN_STUCK_DEPOSIT_DELAY ||
            stuckDepositDelay_ > MAX_STUCK_DEPOSIT_DELAY
        ) revert InvalidConfig();

        IConnectorVault vaultContract = IConnectorVault(vault_);
        address assetAddress = vaultContract.asset();
        if (assetAddress == address(0)) revert InvalidAsset();
        uint8 assetDecimals = IERC20Metadata(assetAddress).decimals();
        if (assetDecimals != 6 || assetDecimals != vaultContract.decimals()) revert InvalidAsset();

        vault = vaultContract;
        asset = IERC20(assetAddress);
        peerAsset = peerAsset_;
        referralCode = referralCode_;
        keeperWindow = keeperWindow_;
        stuckDepositDelay = stuckDepositDelay_;
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /// @dev The native coin arrives here when DLN refunds the fixed fee of a
    ///      cancelled payout order. Without this the refund itself would revert.
    receive() external payable {}

    /*//////////////////////////////////////////////////////////////
                                 DEPOSIT
    //////////////////////////////////////////////////////////////*/

    /**
     * @notice Queues the caller's approved vault asset in the vault for
     *         `receiver`, a TRON address. Called by the deBridge hook executor
     *         when a deposit order is fulfilled.
     * @dev Not restricted to the executor: the call proves nothing about its
     *      origin either way, and the only thing it can do is deposit the
     *      caller's own money. The amount is the caller's allowance, which the
     *      executor sets to what the taker delivered. Any failure here reverts
     *      the fulfilment, so the order stays open and is cancelled after
     *      `deadline`; the money never rests in this contract.
     * @param ref Opaque reference of the depositor, echoed in the
     *        acknowledgement. It identifies nothing here.
     */
    function onDeposit(
        bytes32 ref,
        address receiver,
        uint64 deadline
    ) external nonReentrant whenNotPaused returns (uint256 depositId) {
        _requirePeer();
        if (receiver == address(0)) revert AddressZero();
        if (block.timestamp > deadline) revert DeadlineExpired();

        uint256 assets = asset.allowance(msg.sender, address(this));
        if (assets == 0 || assets < minDepositAssets) revert AmountOutOfRange(assets, minDepositAssets);
        uint256 exposure = pendingDepositAssets + allocatedShares + assets;
        if (exposure > depositCap) revert DepositCapExceeded(exposure, depositCap);

        depositId = ++depositCount;
        pendingDepositAssets += assets;

        asset.pullExact(msg.sender, assets);
        asset.forceApprove(address(vault), assets);
        uint256 requestId = vault.requestDeposit(assets, address(this));

        _deposits[depositId] = DepositRecord({
            receiver: receiver,
            state: DepositState.Queued,
            assets: assets,
            vaultRequestId: requestId,
            shares: 0,
            ref: ref
        });
        emit DepositQueued(depositId, ref, receiver, assets, requestId);
    }

    /**
     * @notice Collects the shares of cleared deposits and tells the gateway to
     *         mint them. Callable by anyone.
     * @dev One message carries the whole batch. `msg.value` must cover
     *      `messageFee()`; anything above it is the reward for whoever claims
     *      the message on TRON. Reverts if any deposit in the batch has not
     *      cleared yet.
     */
    function finalizeDeposits(
        uint256[] calldata depositIds
    ) external payable nonReentrant returns (bytes32 messageId) {
        uint256 length = depositIds.length;
        if (length == 0 || length > ConnectorCodec.MAX_ACK_BATCH) revert InvalidBatch();

        ConnectorCodec.DepositAck[] memory acks = new ConnectorCodec.DepositAck[](length);
        uint256 totalShares;
        uint256 totalAssets;
        for (uint256 i; i < length; ++i) {
            uint256 depositId = depositIds[i];
            DepositRecord storage record = _deposits[depositId];
            if (record.state != DepositState.Queued) revert InvalidState();

            uint256 shares = _collectDepositShares(record.vaultRequestId);
            record.state = DepositState.Finalized;
            record.shares = shares;
            totalShares += shares;
            totalAssets += record.assets;
            acks[i] = ConnectorCodec.DepositAck({
                ref: record.ref,
                receiver: record.receiver,
                shares: shares
            });
            emit DepositFinalized(depositId, record.receiver, shares);
        }

        pendingDepositAssets -= totalAssets;
        allocatedShares += totalShares;
        _requireSharesBacked();

        messageId = _sendToPeer(ConnectorCodec.encodeDepositAcks(acks), msg.value);
        emit DepositAckSent(messageId, length, totalShares);
    }

    /**
     * @notice Cancels a deposit order that was not filled before its deadline,
     *         so DLN refunds the depositor on TRON. Callable by anyone, after
     *         the deadline only.
     * @dev A deposit order names this contract as its order authority, which
     *      is the only party DLN lets cancel it, and this is the only way the
     *      contract uses that authority. The deadline is not a field of a DLN
     *      order; it lives in the hook, and the order id commits to the hook's
     *      hash, so reading it from the order proves it. Since `onDeposit`
     *      refuses a fill after the deadline and this refuses a cancel before
     *      it, the two never race.
     *
     *      The refund goes to the cancel beneficiary the order itself names,
     *      or, for an order that names none, to its maker. DLN rejects an
     *      order that was already filled, names another authority, or would
     *      refund anyone but its own beneficiary. `msg.value` pays the gate
     *      fee plus `executionFee`.
     */
    function cancelDepositOrder(
        IDlnDestination.Order calldata order,
        uint256 executionFee
    ) external payable nonReentrant {
        (bytes32 ref, , uint64 deadline) = ConnectorCodec.decodeDepositHook(
            order.externalCall,
            address(this)
        );
        if (block.timestamp <= deadline) revert DeadlineNotReached();

        bytes calldata beneficiary = order.allowedCancelBeneficiarySrc.length != 0
            ? order.allowedCancelBeneficiarySrc
            : order.makerSrc;
        if (beneficiary.length != 20) revert InvalidBeneficiary();

        emit DepositOrderCancelRequested(dlnDestination.getOrderId(order), ref, msg.sender);
        dlnDestination.sendEvmOrderCancel{value: msg.value}(
            order,
            address(bytes20(beneficiary)),
            executionFee
        );
    }

    /**
     * @notice Withdraws a deposit from an epoch that closed and has not been
     *         cleared for `stuckDepositDelay`, and turns it into a payout owed
     *         to the depositor. Callable by anyone.
     * @dev The vault lets a request owner cancel a deposit until its epoch is
     *      cleared; this is the same exit for a TRON depositor, who cannot
     *      call the vault. The payout starts without a minimum, so it cannot
     *      be bridged until its receiver chooses one with `updatePayout` on
     *      the gateway.
     */
    function cancelStuckDeposit(uint256 depositId) external nonReentrant returns (uint256 payoutId) {
        DepositRecord storage record = _deposits[depositId];
        if (record.state != DepositState.Queued) revert InvalidState();

        IEpochVault.Request memory request = vault.getRequest(record.vaultRequestId);
        if (request.status != IEpochVault.RequestStatus.Requested) revert InvalidState();
        IEpochVault.Epoch memory epoch = vault.getEpoch(request.epoch);
        if (
            epoch.closedAt == 0 ||
            epoch.depositsCleared ||
            block.timestamp < uint256(epoch.closedAt) + stuckDepositDelay
        ) revert NotStuck();

        uint256 assets = record.assets;
        address receiver = record.receiver;
        record.state = DepositState.Cancelled;
        pendingDepositAssets -= assets;

        payoutId = REFUND_PAYOUT_FLAG | depositId;
        Payout storage payout = _payouts[payoutId];
        payout.controller = receiver;
        payout.receiver = receiver;
        payout.state = PayoutState.Ready;
        payout.readyAt = uint64(block.timestamp);
        payout.assets = assets;
        payout.minAssetsOut = UNSET_MIN_ASSETS;
        pendingPayoutAssets += assets;

        uint256 balanceBefore = asset.balanceOf(address(this));
        vault.cancel(record.vaultRequestId);
        if (asset.balanceOf(address(this)) - balanceBefore != assets) revert Insolvent();

        emit DepositCancelled(depositId, payoutId, receiver, assets);
        emit PayoutReady(payoutId, assets);
    }

    /*//////////////////////////////////////////////////////////////
                           PEER MESSAGES
    //////////////////////////////////////////////////////////////*/

    /// @notice Handles a redemption or a payout update from the gateway.
    function receiveMessage(bytes calldata payload) external nonReentrant onlyPeerMessage {
        uint8 kind = ConnectorCodec.messageType(payload);
        if (kind == ConnectorCodec.TYPE_REDEEM) {
            _onRedeem(ConnectorCodec.decodeRedeem(payload));
        } else if (kind == ConnectorCodec.TYPE_PAYOUT_UPDATE) {
            _onPayoutUpdate(ConnectorCodec.decodePayoutUpdate(payload));
        } else {
            revert InvalidMessage();
        }
    }

    /// @notice Queues in the vault a redemption the vault refused when its
    ///         message arrived, for example while redemptions were paused.
    function retryRedeem(uint256 payoutId) external nonReentrant {
        Payout storage payout = _payouts[payoutId];
        if (payout.state != PayoutState.Received) revert InvalidState();
        uint256 shares = payout.shares;
        payout.state = PayoutState.Requested;
        queuedRedeemShares -= shares;
        uint256 requestId = vault.requestRedeem(shares, address(this), address(this));
        payout.vaultRequestId = requestId;
        emit RedeemQueued(payoutId, requestId);
    }

    /*//////////////////////////////////////////////////////////////
                                 PAYOUT
    //////////////////////////////////////////////////////////////*/

    /// @notice Collects the proceeds of a redemption the vault has funded.
    ///         Callable by anyone.
    function claimPayout(uint256 payoutId) external nonReentrant {
        _claimPayout(payoutId, _payouts[payoutId]);
    }

    /**
     * @notice Sends a ready payout to its receiver.
     * @dev A payout redirected to this chain is a plain transfer and takes no
     *      parameters and no fee. Otherwise this creates a DLN order that
     *      gives the payout's assets and asks takers for `takeAmount` USDT on
     *      TRON, delivered straight to the receiver:
     *
     *      - the keeper may ask for any amount not below the controller's
     *        minimum, so it can pass on a better quote;
     *      - anyone else may act once the keeper's window has passed, and only
     *        at exactly the minimum. They cannot make the terms worse than the
     *        controller accepted, and cannot park the money in an order priced
     *        so high that no taker fills it.
     *
     *      `msg.value` must be exactly `orderFee()`; it comes back to the
     *      caller through `withdrawNative` if the order is cancelled.
     */
    function settlePayout(
        uint256 payoutId,
        uint256 takeAmount
    ) external payable nonReentrant returns (bytes32 orderId) {
        Payout storage payout = _payouts[payoutId];
        if (payout.state == PayoutState.Requested) _claimPayout(payoutId, payout);
        if (payout.state != PayoutState.Ready) revert InvalidState();

        uint256 assets = payout.assets;
        address receiver = payout.receiver;
        pendingPayoutAssets -= assets;

        if (payout.toBase) {
            if (msg.value != 0) revert WrongFee(msg.value, 0);
            payout.state = PayoutState.Paid;
            asset.pushExact(receiver, assets);
            emit PayoutPaidOnBase(payoutId, receiver, assets);
            return bytes32(0);
        }

        uint256 minAssetsOut = payout.minAssetsOut;
        if (minAssetsOut == UNSET_MIN_ASSETS) revert MinimumNotSet();
        if (msg.sender == keeper) {
            if (takeAmount < minAssetsOut) revert BelowMinimum(takeAmount, minAssetsOut);
        } else {
            uint256 opensAt = uint256(payout.readyAt) + keeperWindow;
            if (block.timestamp < opensAt) revert KeeperWindowActive(opensAt);
            if (takeAmount != minAssetsOut) revert TakeAmountNotMinimum(takeAmount, minAssetsOut);
        }
        uint256 fee = dlnSource.globalFixedNativeFee();
        if (msg.value != fee) revert WrongFee(msg.value, fee);

        payout.state = PayoutState.Bridging;
        payout.feePayer = msg.sender;
        payout.orderFee = fee;

        uint256 balanceBefore = asset.balanceOf(address(this));
        asset.forceApprove(address(dlnSource), assets);
        orderId = dlnSource.createOrder{value: fee}(
            IDlnSource.OrderCreation({
                giveTokenAddress: address(asset),
                giveAmount: assets,
                takeTokenAddress: abi.encodePacked(peerAsset),
                takeAmount: takeAmount,
                takeChainId: peerChainId,
                receiverDst: abi.encodePacked(receiver),
                givePatchAuthoritySrc: address(this),
                orderAuthorityAddressDst: abi.encodePacked(_requirePeer()),
                allowedTakerDst: bytes(""),
                externalCall: bytes(""),
                allowedCancelBeneficiarySrc: abi.encodePacked(address(this))
            }),
            bytes(""),
            referralCode,
            bytes("")
        );
        if (balanceBefore - asset.balanceOf(address(this)) != assets) revert OrderNotFunded();
        payout.orderId = orderId;

        emit PayoutOrderCreated(payoutId, orderId, receiver, assets, takeAmount, msg.sender);
    }

    /**
     * @notice Makes a payout ready again after its DLN order was cancelled.
     *         Callable by anyone.
     * @dev The proof is DlnSource's own state: `ClaimedCancel` means it has
     *      already sent the full give amount and the fixed fee back here. The
     *      fee is credited to whoever paid it.
     */
    function reopenPayout(uint256 payoutId) external nonReentrant {
        Payout storage payout = _payouts[payoutId];
        if (payout.state != PayoutState.Bridging) revert InvalidState();
        bytes32 orderId = payout.orderId;
        if (!_isOrderCancelled(orderId)) revert OrderNotCancelled();

        address feePayer = payout.feePayer;
        uint256 fee = payout.orderFee;
        payout.state = PayoutState.Ready;
        payout.orderId = bytes32(0);
        payout.feePayer = address(0);
        payout.orderFee = 0;
        pendingPayoutAssets += payout.assets;
        nativeOwed[feePayer] += fee;
        nativeOwedTotal += fee;
        _requireAssetsBacked();

        emit PayoutReopened(payoutId, orderId);
    }

    /// @notice Collects the native coin owed to the caller for the fees of
    ///         orders that were cancelled.
    function withdrawNative(address payable to) external nonReentrant {
        if (to == address(0)) revert AddressZero();
        uint256 amount = nativeOwed[msg.sender];
        if (amount == 0) revert NothingOwed();
        nativeOwed[msg.sender] = 0;
        nativeOwedTotal -= amount;
        // The caller decides where its own money goes.
        // slither-disable-next-line arbitrary-send-eth,low-level-calls
        (bool success, ) = to.call{value: amount}("");
        if (!success) revert NativeTransferFailed();
    }

    /*//////////////////////////////////////////////////////////////
                                  VIEWS
    //////////////////////////////////////////////////////////////*/

    function getDeposit(uint256 depositId) external view returns (DepositRecord memory) {
        return _deposits[depositId];
    }

    function getPayout(uint256 payoutId) external view returns (Payout memory) {
        return _payouts[payoutId];
    }

    /// @notice The hook a deposit order carries, as the gateway builds it.
    function depositHook(
        uint32 hookGas,
        bytes32 ref,
        address receiver,
        uint64 deadline
    ) external view returns (bytes memory) {
        return ConnectorCodec.depositHook(address(this), hookGas, ref, receiver, deadline);
    }

    /// @notice Reads the deposit a hook carries; reverts unless the hook calls
    ///         `onDeposit` on this contract. `cancelDepositOrder` accepts
    ///         exactly the orders whose `externalCall` passes this.
    function decodeDepositHook(
        bytes calldata externalCall
    ) external view returns (bytes32 ref, address receiver, uint64 deadline) {
        return ConnectorCodec.decodeDepositHook(externalCall, address(this));
    }

    /*//////////////////////////////////////////////////////////////
                                  ADMIN
    //////////////////////////////////////////////////////////////*/

    /// @notice Binds the gateway. Works once and cannot be undone.
    function setPeer(address gateway) external onlyOwner {
        _setPeer(gateway);
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    function setDepositLimits(uint256 minAssets, uint256 cap) external onlyOwner {
        if (minAssets == 0) revert InvalidConfig();
        minDepositAssets = minAssets;
        depositCap = cap;
        emit DepositLimitsSet(minAssets, cap);
    }

    /// @notice Stops new deposits. Everything that lets users leave keeps working.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Recovers a token sent here by mistake. The vault asset and the
    ///         vault share are excluded: what is held of them belongs to users.
    function rescueToken(address token, address receiver, uint256 amount) external onlyOwner {
        if (token == address(asset) || token == address(vault)) {
            revert BackingTokenRescueForbidden();
        }
        if (receiver == address(0)) revert AddressZero();
        IERC20(token).safeTransfer(receiver, amount);
    }

    /*//////////////////////////////////////////////////////////////
                                INTERNAL
    //////////////////////////////////////////////////////////////*/

    function _onRedeem(ConnectorCodec.Redeem memory message) private {
        uint256 payoutId = message.redeemId;
        if (
            payoutId == 0 ||
            payoutId & REFUND_PAYOUT_FLAG != 0 ||
            message.shares == 0 ||
            message.owner == address(0) ||
            message.receiver == address(0) ||
            message.minAssetsOut == 0
        ) revert InvalidMessage();
        Payout storage payout = _payouts[payoutId];
        if (payout.state != PayoutState.None) revert InvalidState();

        // The shares were burned on TRON before this message was sent, so they
        // are always covered; an underflow here means the two sides disagree.
        allocatedShares -= message.shares;
        queuedRedeemShares += message.shares;
        payout.controller = message.owner;
        payout.receiver = message.receiver;
        payout.shares = message.shares;
        payout.minAssetsOut = message.minAssetsOut;
        payout.state = PayoutState.Received;
        emit RedeemReceived(
            payoutId,
            message.owner,
            message.receiver,
            message.shares,
            message.minAssetsOut
        );

        // A vault that will not take the request right now must not make the
        // message undeliverable: the redemption stays recorded for `retryRedeem`.
        try vault.requestRedeem(message.shares, address(this), address(this)) returns (
            uint256 requestId
        ) {
            payout.state = PayoutState.Requested;
            payout.vaultRequestId = requestId;
            queuedRedeemShares -= message.shares;
            emit RedeemQueued(payoutId, requestId);
        } catch {
            emit RedeemQueueFailed(payoutId);
        }
    }

    function _onPayoutUpdate(ConnectorCodec.PayoutUpdate memory message) private {
        Payout storage payout = _payouts[message.payoutId];
        // Messages are not ordered. Reverting keeps an update that overtook
        // its redemption claimable for later instead of dropping it.
        if (payout.state == PayoutState.None) revert UnknownPayout();
        if (message.sender != payout.controller) revert NotController();
        if (message.receiver == address(0)) revert InvalidMessage();
        if (!message.toBase && message.minAssetsOut == 0) revert InvalidMessage();
        // An older update that arrives late is consumed without effect.
        if (message.seq <= payout.updateSeq) return;

        payout.updateSeq = message.seq;
        payout.toBase = message.toBase;
        payout.receiver = message.receiver;
        payout.minAssetsOut = message.toBase ? UNSET_MIN_ASSETS : message.minAssetsOut;
        emit PayoutUpdated(
            message.payoutId,
            message.seq,
            message.toBase,
            message.receiver,
            message.minAssetsOut
        );
    }

    function _claimPayout(uint256 payoutId, Payout storage payout) private {
        if (payout.state != PayoutState.Requested) revert InvalidState();
        uint256 requestId = payout.vaultRequestId;

        uint256 assets;
        IEpochVault.Request memory request = vault.getRequest(requestId);
        if (request.status == IEpochVault.RequestStatus.Requested) {
            assets = vault.claim(requestId);
        } else if (request.status == IEpochVault.RequestStatus.Claimed) {
            // Anyone can claim for us, and then the amount is not returned to
            // this contract. This is the vault's own claim arithmetic.
            assets = uint256(request.amount).mulDiv(vault.getEpoch(request.epoch).priceRedeem, WAD);
        } else {
            revert InvalidState();
        }

        payout.assets = assets;
        payout.readyAt = uint64(block.timestamp);
        if (assets == 0) {
            payout.state = PayoutState.Paid;
        } else {
            payout.state = PayoutState.Ready;
            pendingPayoutAssets += assets;
            _requireAssetsBacked();
        }
        emit PayoutReady(payoutId, assets);
    }

    function _collectDepositShares(uint256 requestId) private returns (uint256 shares) {
        IEpochVault.Request memory request = vault.getRequest(requestId);
        if (request.status == IEpochVault.RequestStatus.Requested) {
            shares = vault.claim(requestId);
        } else if (request.status == IEpochVault.RequestStatus.Claimed) {
            // Anyone can claim for us, and then the amount is not returned to
            // this contract. This is the vault's own claim arithmetic.
            shares = uint256(request.amount).mulDiv(WAD, vault.getEpoch(request.epoch).rateOffer);
        } else {
            revert InvalidState();
        }
    }

    /// @dev The shares this contract answers for must be in its balance. A
    ///      mismatch means the vault's arithmetic no longer matches the one
    ///      mirrored above, and minting on TRON must stop.
    function _requireSharesBacked() private view {
        if (vault.balanceOf(address(this)) < allocatedShares + queuedRedeemShares) revert Insolvent();
    }

    function _requireAssetsBacked() private view {
        if (asset.balanceOf(address(this)) < pendingPayoutAssets) revert Insolvent();
    }
}

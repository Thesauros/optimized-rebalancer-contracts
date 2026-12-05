// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {DeBridgePeer} from "./base/DeBridgePeer.sol";
import {IDlnSource} from "./interfaces/IDlnSource.sol";
import {IDlnDestination} from "./interfaces/IDlnDestination.sol";
import {ConnectorCodec} from "./libraries/ConnectorCodec.sol";
import {ExactTransfer} from "./libraries/ExactTransfer.sol";
import {TronTUSDT} from "./TronTUSDT.sol";

/**
 * @title TronGateway
 * @notice The TRON side of the Thesauros entry. TRON is an entry network
 *         only: no capital is deployed here. A user sends USDT to the vault on
 *         the EVM chain with a deBridge DLN order and receives `shareToken`, a
 *         TRC20 mirror of the vault shares the connector holds for them. To
 *         leave, the user burns the mirror here; the connector redeems the
 *         shares and sends USDT back to TRON.
 * @dev A deposit does not pass through this contract. The user creates the
 *      DLN order on DlnSource directly, with the hook that delivers the money
 *      to the connector; `depositOrder` builds that order. Routing the money
 *      through the gateway would add a second USDT transfer and a storage
 *      record to every deposit, which on TRON roughly doubles its energy
 *      cost, and would make the gateway a custodian of refunds. This way an
 *      unfilled order is refunded by DLN straight to the user.
 *
 *      What this contract does, and what it trusts:
 *
 *      - It mints only on an authenticated message from the paired connector
 *        (see `DeBridgePeer`), never because tokens arrived somewhere.
 *      - It burns only the caller's own tokens, and tells the connector about
 *        it in the same transaction.
 *      - It holds no money: not USDT, not TRX, not the mirror.
 *      - The owner can bind the connector once, name the keeper, set the
 *        redemption minimum within a fixed bound and recover tokens sent here
 *        by mistake. It cannot mint, cannot re-pair the gateway and cannot
 *        stop anyone from leaving: nothing here is pausable.
 *      - The keeper can cancel a payout order nobody filled, so that it can be
 *        repriced. A cancel only ever returns the money to the connector.
 */
contract TronGateway is DeBridgePeer, Ownable2Step {
    using ExactTransfer for IERC20;

    /// @notice Bounds `depositOrder` puts on how long an order may stay open.
    ///         The lower bound leaves takers time to fill; the upper bound
    ///         caps how long an unfilled deposit waits before it can be
    ///         cancelled.
    uint64 public constant MIN_DEPOSIT_TTL = 10 minutes;
    uint64 public constant MAX_DEPOSIT_TTL = 7 days;

    uint32 public constant MIN_HOOK_GAS = 300_000;
    uint32 public constant MAX_HOOK_GAS = 5_000_000;
    uint32 internal constant DEFAULT_HOOK_GAS = 1_000_000;

    /// @notice Decimals of the mirror token. They equal the decimals of the
    ///         vault share, which the connector checks on its side.
    uint8 public constant SHARE_DECIMALS = 6;

    /// @notice The owner cannot raise the redemption minimum above this, so
    ///         the minimum can never be used to keep holders from leaving.
    uint256 public constant MAX_MIN_REDEEM_SHARES = 10 * 10 ** SHARE_DECIMALS;

    error InvalidAmount();
    error InvalidDeadline();
    error InvalidLimits();
    error InvalidHookGas();
    error AmountBelowMinimum(uint256 amount, uint256 min);
    error NotOrderReceiverOrKeeper();

    TronTUSDT public immutable shareToken;

    /// @notice USDT on TRON, the token a deposit order gives.
    address public immutable usdt;

    /// @notice The vault asset on the peer chain, the token a deposit order
    ///         asks takers to deliver there.
    address public immutable peerAsset;

    /// @notice Gas the deposit hook is given on the peer chain. Takers must
    ///         supply at least this much, so it is a ceiling on the hook, not
    ///         its cost.
    uint32 public depositHookGas;

    /// @notice May cancel unfilled payout orders, besides their payees.
    address public keeper;

    uint256 public minRedeemShares;
    uint256 public redeemCount;
    uint64 public payoutUpdateSeq;

    event DepositFinalized(bytes32 indexed ref, address indexed receiver, uint256 shares);
    event RedeemRequested(
        uint256 indexed redeemId,
        address indexed owner,
        address indexed receiver,
        uint256 shares,
        uint256 minAssetsOut,
        bytes32 messageId
    );
    event PayoutUpdateRequested(
        uint256 indexed payoutId,
        address indexed sender,
        uint64 seq,
        bool toBase,
        address receiver,
        uint256 minAssetsOut,
        bytes32 messageId
    );
    event PayoutOrderCancelRequested(bytes32 indexed orderId, address indexed caller);
    event KeeperSet(address indexed keeper);
    event MinRedeemSharesSet(uint256 minShares);
    event DepositHookGasSet(uint32 hookGas);

    /**
     * @param owner_ Admin of the keeper and the redemption minimum.
     * @param usdt_ TRON USDT.
     * @param peerAsset_ The vault asset on the peer chain (20-byte address).
     * @param peerChainId_ deBridge id of the peer chain.
     * @dev Nothing works until `setPeer` binds the connector.
     */
    constructor(
        address owner_,
        address usdt_,
        address peerAsset_,
        address gate_,
        address dlnSource_,
        address dlnDestination_,
        uint256 peerChainId_,
        address keeper_,
        string memory shareName_,
        string memory shareSymbol_
    ) DeBridgePeer(gate_, dlnSource_, dlnDestination_, peerChainId_) Ownable(owner_) {
        if (usdt_ == address(0) || peerAsset_ == address(0)) revert AddressZero();

        usdt = usdt_;
        peerAsset = peerAsset_;
        depositHookGas = DEFAULT_HOOK_GAS;
        minRedeemShares = 10 ** SHARE_DECIMALS;
        keeper = keeper_;
        shareToken = new TronTUSDT(shareName_, shareSymbol_, SHARE_DECIMALS);
        emit KeeperSet(keeper_);
    }

    /*//////////////////////////////////////////////////////////////
                                 DEPOSIT
    //////////////////////////////////////////////////////////////*/

    /**
     * @notice Builds the DLN order that deposits `assets` USDT for `receiver`.
     *         To deposit, approve DlnSource for `assets` and call
     *         `dlnSource.createOrder(order, "", referralCode, "")` with
     *         `orderFee()` as the call value.
     * @dev Nothing is recorded here. The order delivers the vault asset into
     *      the connector's hook, which queues it in the vault for `receiver`;
     *      when the deposit clears, the mirror is minted to `receiver` and
     *      `DepositFinalized(ref, ...)` is emitted. If no taker fills the
     *      order by `deadline`, anyone can cancel it on the peer chain and DLN
     *      refunds the USDT and the order fee to `refundTo`.
     * @param minBaseAssets The least the taker must deliver on the peer chain.
     *        The order is not filled below it; set it from a current quote.
     * @param deadline Last moment the order may be filled.
     * @param receiver TRON account that receives the mirror.
     * @param refundTo TRON account refunded if the order is cancelled. It may
     *        also add to the order's give amount on DlnSource.
     * @param ref Any reference of the caller's choosing, echoed in the events
     *        that follow. It is not authenticated and nothing depends on it.
     */
    function depositOrder(
        uint256 assets,
        uint256 minBaseAssets,
        uint64 deadline,
        address receiver,
        address refundTo,
        bytes32 ref
    ) external view returns (IDlnSource.OrderCreation memory order) {
        address connector = _requirePeer();
        if (receiver == address(0) || refundTo == address(0)) revert AddressZero();
        if (assets == 0 || minBaseAssets == 0) revert InvalidAmount();
        if (
            deadline < block.timestamp + MIN_DEPOSIT_TTL ||
            deadline > block.timestamp + MAX_DEPOSIT_TTL
        ) revert InvalidDeadline();

        order = IDlnSource.OrderCreation({
            giveTokenAddress: usdt,
            giveAmount: assets,
            takeTokenAddress: abi.encodePacked(peerAsset),
            takeAmount: minBaseAssets,
            takeChainId: peerChainId,
            receiverDst: abi.encodePacked(connector),
            givePatchAuthoritySrc: refundTo,
            orderAuthorityAddressDst: abi.encodePacked(connector),
            allowedTakerDst: bytes(""),
            externalCall: ConnectorCodec.depositHook(
                connector,
                depositHookGas,
                ref,
                receiver,
                deadline
            ),
            allowedCancelBeneficiarySrc: abi.encodePacked(refundTo)
        });
    }

    /*//////////////////////////////////////////////////////////////
                                 REDEEM
    //////////////////////////////////////////////////////////////*/

    /**
     * @notice Burns `shares` of the caller and asks the connector to redeem
     *         them and pay `receiver` in USDT on TRON.
     * @param minAssetsOut The least USDT the caller accepts for the whole
     *        redemption. Nobody can create the payout order below it; it can
     *        be changed later with `updatePayout`.
     * @dev Final once sent: the vault prices the redemption at its epoch
     *      clearing and offers no way back. `msg.value` must cover
     *      `messageFee()`; anything above it is the reward for whoever claims
     *      the message on the peer chain.
     */
    function requestRedeem(
        uint256 shares,
        uint256 minAssetsOut,
        address receiver
    ) external payable returns (uint256 redeemId) {
        if (receiver == address(0)) revert AddressZero();
        if (shares == 0 || shares < minRedeemShares) {
            revert AmountBelowMinimum(shares, minRedeemShares);
        }
        if (minAssetsOut == 0) revert InvalidAmount();

        redeemId = ++redeemCount;
        shareToken.burnFrom(msg.sender, shares);

        bytes32 messageId = _sendToPeer(
            ConnectorCodec.encodeRedeem(
                ConnectorCodec.Redeem({
                    redeemId: redeemId,
                    owner: msg.sender,
                    receiver: receiver,
                    shares: shares,
                    minAssetsOut: minAssetsOut
                })
            ),
            msg.value
        );
        emit RedeemRequested(redeemId, msg.sender, receiver, shares, minAssetsOut, messageId);
    }

    /**
     * @notice Changes how a payout the caller controls is delivered: a new
     *         receiver and minimum on TRON, or, with `toBase`, a plain
     *         transfer of the vault asset to `receiver` on the peer chain.
     * @dev The connector applies the request only if the caller controls the
     *      payout: the account that requested the redemption, or the receiver
     *      of a refunded deposit. A request for someone else's payout is
     *      rejected there and changes nothing. `toBase` is the way out when no
     *      taker will deliver to TRON at all.
     */
    function updatePayout(
        uint256 payoutId,
        bool toBase,
        address receiver,
        uint256 minAssetsOut
    ) external payable returns (uint64 seq) {
        if (receiver == address(0)) revert AddressZero();
        if (!toBase && minAssetsOut == 0) revert InvalidAmount();

        seq = ++payoutUpdateSeq;
        bytes32 messageId = _sendToPeer(
            ConnectorCodec.encodePayoutUpdate(
                ConnectorCodec.PayoutUpdate({
                    payoutId: payoutId,
                    sender: msg.sender,
                    seq: seq,
                    toBase: toBase,
                    receiver: receiver,
                    minAssetsOut: minAssetsOut
                })
            ),
            msg.value
        );
        emit PayoutUpdateRequested(
            payoutId,
            msg.sender,
            seq,
            toBase,
            receiver,
            minAssetsOut,
            messageId
        );
    }

    /**
     * @notice Cancels a payout order that no taker filled, so the connector
     *         gets the money back and a new order can be created. Callable by
     *         the account the order pays, and by the keeper.
     * @dev The gateway is the order authority of every payout order. DLN
     *      refuses the call for an order that names another authority, has
     *      already been filled, or would refund anyone but the connector, so a
     *      cancel can delay a payout and can never redirect it. `msg.value`
     *      pays the gate fee plus `executionFee`.
     */
    function cancelPayoutOrder(
        IDlnDestination.Order calldata order,
        uint256 executionFee
    ) external payable {
        address connector = _requirePeer();
        if (
            msg.sender != keeper &&
            (order.receiverDst.length != 20 || address(bytes20(order.receiverDst)) != msg.sender)
        ) revert NotOrderReceiverOrKeeper();
        emit PayoutOrderCancelRequested(dlnDestination.getOrderId(order), msg.sender);
        dlnDestination.sendEvmOrderCancel{value: msg.value}(order, connector, executionFee);
    }

    /*//////////////////////////////////////////////////////////////
                           PEER MESSAGES
    //////////////////////////////////////////////////////////////*/

    /// @notice Mints the shares of deposits the connector has finalized.
    function receiveMessage(bytes calldata payload) external onlyPeerMessage {
        ConnectorCodec.DepositAck[] memory acks = ConnectorCodec.decodeDepositAcks(payload);
        uint256 length = acks.length;
        for (uint256 i; i < length; ++i) {
            ConnectorCodec.DepositAck memory ack = acks[i];
            emit DepositFinalized(ack.ref, ack.receiver, ack.shares);
            if (ack.shares != 0) shareToken.mint(ack.receiver, ack.shares);
        }
    }

    /*//////////////////////////////////////////////////////////////
                                  ADMIN
    //////////////////////////////////////////////////////////////*/

    /// @notice Binds the connector. Works once and cannot be undone.
    function setPeer(address connector) external onlyOwner {
        _setPeer(connector);
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    function setMinRedeemShares(uint256 minShares) external onlyOwner {
        if (minShares == 0 || minShares > MAX_MIN_REDEEM_SHARES) revert InvalidLimits();
        minRedeemShares = minShares;
        emit MinRedeemSharesSet(minShares);
    }

    /// @dev Changes what `depositOrder` builds from now on. An order that
    ///      already exists keeps the value it was created with.
    function setDepositHookGas(uint32 hookGas) external onlyOwner {
        if (hookGas < MIN_HOOK_GAS || hookGas > MAX_HOOK_GAS) revert InvalidHookGas();
        depositHookGas = hookGas;
        emit DepositHookGasSet(hookGas);
    }

    /// @notice Recovers a token sent here by mistake. The gateway holds
    ///         nothing of its users, so every token in it is one.
    function rescueToken(address token, address receiver, uint256 amount) external onlyOwner {
        if (receiver == address(0)) revert AddressZero();
        IERC20(token).pushExact(receiver, amount);
    }
}
